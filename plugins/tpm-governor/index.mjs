/**
 * tpm-governor — 让每 60 秒的请求输入量停在上游 TPM 限额之下。
 *
 * WHY: 上游（pi-ai 路由 / MaaS 网关）按「60 秒内累计 prompt tokens」限流，超了直接 429
 * `token_rate_limit`，整轮失败。DSH 自带的 `dsh-llm-retry` 只会被动退避重试：本机实测
 * 重试间隔中位 2.3s，等于在同一个限流窗口里反复撞墙，5 次预算烧完还是失败。
 *
 * 被动重试治不了「主动超发」。这个插件把限流变成**事前闸门**：
 * 每一步真正发请求前，用「最近 60s 已发出的 prompt tokens + 本步预计大小」预判；
 * 若会超限，就先等到最早那笔滑出窗口再放行（有 maxWaitMs 上限，绝不无限挂住）。
 *
 * 为什么用 `agent/pre-step`：它是宿主在组装请求、发出 provider 调用之前唯一保证会跑的钩子，
 * 在这里 await 一段延迟 = 请求晚发，但绝不改动会话内容，也不影响 step 语义。
 *
 * 预算口径：输入侧 = `inputTokens + cacheReadTokens + cacheWriteTokens`（与 session-hygiene 一致）。
 * 命中缓存的 token 同样计入上游限流（网关按 prompt 长度计费/计量）。
 */

/**
 * Defaults; every key is overridable from the profile patch config.
 *
 * 设计前提：**不同 provider / 模型的限流策略不同，本插件不假设任何具体数值。**
 * `limitTokens` 默认 `null` —— 没有显式配置时，插件在学到真实限额之前完全不干预。
 * 这一点是刻意的：开源默认值必须零副作用，不能把某一台上游网关的私有额度写成普适真理。
 */
const DEFAULTS = Object.freeze({
	enabled: true,
	/**
	 * 该路由的限额（tokens / windowMs）。`null` = 未知，进入「学习模式」：
	 * 只在收到真实 `RATE_LIMIT` 后才逐步收敛出可用阈值；收到成功响应则放宽。
	 * 显式给数值可跳过学习，直接按该值判定。
	 */
	limitTokens: null,
	/** 限流窗口长度；仅在 `limitTokens` 显式给出时才有意义。 */
	windowMs: 60_000,
	/** 进入学习模式后，首次可用阈值的保守起手值（tokens）。 */
	seedTokens: 200_000,
	/** 预判时给「本步实际大小可能略超上次」留的放大系数。 */
	growthFactor: 1.1,
	/**
	 * 容忍多少比例的 429 换取更短的等待。
	 * 0 = 尽量不 429（可能长时间等待）；越大 = 越愿意让上游拒绝、由重试兜底。
	 * 「绝对安全」不是目标 —— 让会话可用才是。
	 */
	tolerance: 0.05,
	/** 单次最多阻塞多久；超过就不再等（宁可让上游 429，也不让会话僵死）。 */
	maxWaitMs: 20_000,
	/** 低于这个等待量就不等了（避免为几十毫秒反复 yield）。 */
	minWaitMs: 250,
	/** 无历史用量时按这个值预判本步（首步通常是固定开销）。 */
	fallbackTokens: 40_000,
	/**
	 * 可选：从限流错误文案里抽取 `{limitTokens, windowMs}` 的解析钩子。
	 * 默认 `null` —— 不解析任何厂商私有文案。需要时自己传函数。
	 */
	parseRateLimitMessage: null,
	/** 是否把每次放行/等待写进日志。 */
	verbose: true,
	debugFile: '',
})

const CONFIG_KEYS = new Set(Object.keys(DEFAULTS))

/** 窗口总量超过 `limitTokens × 该倍数` 即判定记账失控，清空而不是等待。 */
const RUNAWAY_FACTOR = 4

const isTokenCount = (value) => Number.isFinite(value) && value >= 0

/** Expand a leading `~` so the patch can use `~/.dsh/...` on any machine. */
function expandHome(path) {
	if (typeof path !== 'string' || !path.startsWith('~')) return path
	return `${process.env.HOME ?? ''}${path.slice(1)}`
}

/**
 * Validate + default a raw config object.
 *
 * @param raw - loader-provided config.
 * @returns resolved config, frozen.
 * @throws when a key is unknown or a value is out of range.
 */
export function resolveConfig(raw = {}) {
	for (const key of Object.keys(raw)) {
		if (!CONFIG_KEYS.has(key)) throw new Error(`tpm-governor: unknown config key "${key}"`)
	}
	const resolved = {
		enabled: raw.enabled ?? DEFAULTS.enabled,
		limitTokens: raw.limitTokens ?? DEFAULTS.limitTokens,
		windowMs: raw.windowMs ?? DEFAULTS.windowMs,
		seedTokens: raw.seedTokens ?? DEFAULTS.seedTokens,
		growthFactor: raw.growthFactor ?? DEFAULTS.growthFactor,
		tolerance: raw.tolerance ?? DEFAULTS.tolerance,
		maxWaitMs: raw.maxWaitMs ?? DEFAULTS.maxWaitMs,
		minWaitMs: raw.minWaitMs ?? DEFAULTS.minWaitMs,
		fallbackTokens: raw.fallbackTokens ?? DEFAULTS.fallbackTokens,
		parseRateLimitMessage: raw.parseRateLimitMessage ?? DEFAULTS.parseRateLimitMessage,
		verbose: raw.verbose ?? DEFAULTS.verbose,
		debugFile: expandHome(raw.debugFile ?? DEFAULTS.debugFile),
	}
	if (typeof resolved.enabled !== 'boolean') throw new Error('tpm-governor: enabled must be a boolean')
	// limitTokens 可以是 null（学习模式），给了就必须是正数。
	if (resolved.limitTokens !== null && (!isTokenCount(resolved.limitTokens) || resolved.limitTokens <= 0)) {
		throw new Error('tpm-governor: limitTokens must be a positive number or null')
	}
	if (!isTokenCount(resolved.windowMs) || resolved.windowMs <= 0) throw new Error('tpm-governor: windowMs must be a positive number')
	if (!isTokenCount(resolved.seedTokens) || resolved.seedTokens <= 0) throw new Error('tpm-governor: seedTokens must be a positive number')
	if (!isTokenCount(resolved.maxWaitMs)) throw new Error('tpm-governor: maxWaitMs must be a non-negative number')
	if (!isTokenCount(resolved.minWaitMs)) throw new Error('tpm-governor: minWaitMs must be a non-negative number')
	if (!isTokenCount(resolved.fallbackTokens)) throw new Error('tpm-governor: fallbackTokens must be a non-negative number')
	if (typeof resolved.tolerance !== 'number' || !Number.isFinite(resolved.tolerance) || resolved.tolerance < 0 || resolved.tolerance > 1) {
		throw new Error('tpm-governor: tolerance must be a number in [0, 1]')
	}
	if (resolved.parseRateLimitMessage !== null && typeof resolved.parseRateLimitMessage !== 'function') {
		throw new Error('tpm-governor: parseRateLimitMessage must be a function or null')
	}
	if (typeof resolved.growthFactor !== 'number' || !Number.isFinite(resolved.growthFactor) || resolved.growthFactor < 1) {
		throw new Error('tpm-governor: growthFactor must be a number >= 1')
	}
	if (typeof resolved.verbose !== 'boolean') throw new Error('tpm-governor: verbose must be a boolean')
	if (typeof resolved.debugFile !== 'string') throw new Error('tpm-governor: debugFile must be a string')
	return Object.freeze(resolved)
}

/**
 * A fixed-length sliding window of `{time, tokens}` entries.
 *
 * @param config - resolved config (`windowMs` is the only field used).
 * @returns `{record, total, plan}` — `plan` is the pure delay decision.
 */
export function createWindow(config) {
	const entries = []
	const windowMs = config.windowMs

	/** Drop entries that fell out of the window. Mutates; called by every reader. */
	const trim = (now) => {
		const cutoff = now - windowMs
		let drop = 0
		while (drop < entries.length && entries[drop].time <= cutoff) drop += 1
		if (drop > 0) entries.splice(0, drop)
	}

	return {
		/** Add one issued request's token count. */
		record(now, tokens) {
			if (!isTokenCount(tokens) || tokens === 0) return
			entries.push({ time: now, tokens })
		},
		/** Tokens still inside the window at `now`. */
		total(now) {
			trim(now)
			let sum = 0
			for (const entry of entries) sum += entry.tokens
			return sum
		},
		/** Drop everything. Used by the runaway guard only. */
		reset() {
			entries.length = 0
		},
		/** Current entry count (for logs/tests). */
		size(now) {
			trim(now)
			return entries.length
		},
		/**
		 * Decide how long to wait before issuing a request of `nextTokens`.
		 *
		 * @param now - current epoch millis.
		 * @param nextTokens - predicted size of the request about to be sent.
		 * @returns wait in millis, `0` when the request may go now.
		 */
		plan(now, nextTokens, effectiveLimit) {
			const projected = effectiveLimit ?? config.limitTokens ?? config.seedTokens
			const growth = Math.max(nextTokens, 0) * config.growthFactor
			let wait = 0
			// 逐笔滑出窗口，直到「剩余 + 本步」落回限额内；最多等 maxWaitMs。
			const simulated = entries.map((entry) => ({ time: entry.time, tokens: entry.tokens }))
			let sum = simulated.reduce((acc, entry) => acc + entry.tokens, 0)
			let cursor = 0
			while (sum + growth > projected) {
				if (cursor >= simulated.length) {
					// 窗口已空仍超限：本步自己就超过限额，等待无意义。
					return 0
				}
				const oldest = simulated[cursor]
				const releaseAt = oldest.time + windowMs
				wait = Math.max(wait, releaseAt - now)
				sum -= oldest.tokens
				cursor += 1
			}
			if (wait < config.minWaitMs) return 0
			return Math.min(wait, config.maxWaitMs)
		},
	}
}

/**
 * Prompt tokens of one `assistant/message` usage payload, or `null` when absent.
 *
 * @param usage - the usage payload of an assistant message (`data.usage`).
 */
export function promptTokensOf(usage) {
	if (usage === null || typeof usage !== 'object') return null
	const input = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
	const cacheRead = Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : 0
	const cacheWrite = Number.isFinite(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0
	if (input + cacheRead + cacheWrite === 0) return null
	return input + cacheRead + cacheWrite
}

/**
 * Session event snapshot: 0.2.1 exposes `snapshotEvents()`, older builds keep `events`.
 *
 * @param session - agent session.
 */
export function sessionEvents(session) {
	if (session === undefined || session === null) return undefined
	if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
	return Array.isArray(session.events) ? session.events : undefined
}

/**
 * Fold new `assistant/message` events into the window.
 *
 * @param state - `{seq, last}` bookkeeping for one agent.
 * @param events - session event list (array or `Map`-like iterable).
 * @param window - from {@link createWindow}.
 * @param now - epoch millis used when an event carries no usable time.
 * @returns number of usage records consumed.
 */
export function consumeEvents(state, events, window, now) {
	if (events === undefined) return 0
	const list = Array.isArray(events) ? events : Array.from(events?.values?.() ?? events)
	const seqOf = (event) => (Number.isFinite(event.seq) ? event.seq : 0)
	const lastSeq = list.reduce((max, event) => Math.max(max, seqOf(event)), 0)

	// 首次挂载：把已有历史全部当成「基线」跳过，只记住 last，**绝不回灌窗口**。
	// 运行时快照不一定带 time，若按 now 入窗，一整段历史会被当成「刚刚发出」，
	// 窗口瞬间涨到几十上百 M，闸门就会无休止地等 —— 这正是第一版的实际故障。
	if (state.seq === 0 && !state.baselined) {
		state.seq = lastSeq
		state.baselined = true
		for (let i = list.length - 1; i >= 0; i -= 1) {
			const event = list[i]
			if (event?.type !== 'assistant/message') continue
			const tokens = promptTokensOf(event.data?.usage) ?? promptTokensOf(event.data?.message?.usage)
			if (tokens !== null) {
				state.last = tokens
				break
			}
		}
		return 0
	}

	let consumed = 0
	for (const event of list) {
		if (event === null || typeof event !== 'object') continue
		const seq = seqOf(event)
		if (seq !== 0 && seq <= state.seq) continue
		if (event.type !== 'assistant/message') {
			if (seq !== 0) state.seq = seq
			continue
		}
		// 宿主把用量挂在 `data.usage`；旧版/其他形状兜底看 `message.usage`。
		const tokens = promptTokensOf(event.data?.usage) ?? promptTokensOf(event.data?.message?.usage)
		if (tokens !== null) {
			// 一律按「我们观察到它」的时刻入窗，保证时间戳单调，
			// 这样 createWindow 的 trim 才对有序数组有效。
			window.record(now, tokens)
			state.last = tokens
			consumed += 1
		}
		if (seq !== 0) state.seq = seq
	}
	return consumed
}

/**
 * Per-route budget learner.
 *
 * 每个 `provider/model` 独立学习，因为不同模型/服务的限流策略本就不同。
 * 原则：**没有观察证据就不干预**。只信两种信号：
 *   - `observeRateLimit(route, inWindow)` —— 真被拒了，当前窗口量即为下限证据；
 *   - `observeSuccess(route)` —— 通过了，说明阈值可以更宽松。
 *
 * @param config - resolved config.
 * @param now - clock injection point (tests).
 */
export function createLearner(config) {
	const routes = new Map()

	const stateOf = (key) => {
		let entry = routes.get(key)
		if (entry === undefined) {
			// 显式配置了限额就直接用；否则从 seed 起手，等真实证据再收敛。
			entry = {
				limit: config.limitTokens ?? config.seedTokens,
				explicit: config.limitTokens !== null,
				hits: 0,
				successes: 0,
			}
			routes.set(key, entry)
		}
		return entry
	}

	return {
		/** 目前用于该路由的阈值；`null` 表示不该干预。 */
		limitFor(key) {
			const entry = stateOf(key)
			return entry.limit > 0 ? entry.limit : null
		},
		/** 是否有过真实限流证据（决定要不要动手）。 */
		hasEvidence(key) {
			return stateOf(key).hits > 0
		},
		/** 显式配置的路由无需证据即可生效。 */
		isExplicit(key) {
			return stateOf(key).explicit
		},
		/** 收到限流：把当前窗口量当作「刚好超了」的证据，向下收。 */
		observeRateLimit(key, inWindow) {
			const entry = stateOf(key)
			entry.hits += 1
			entry.successes = 0
			if (!isTokenCount(inWindow) || inWindow <= 0) return entry.limit
			// 被拒说明「窗口量」这一档不行，新阈值取它的 90%，逐步逼近真实边界。
			const raised = inWindow * 0.9
			entry.limit = Math.max(1, Math.min(entry.limit, raised))
			return entry.limit
		},
		/** 连续成功则缓慢放宽，避免因为一次偶发限流永久压死吞吐。 */
		observeSuccess(key) {
			const entry = stateOf(key)
			entry.successes += 1
			if (entry.explicit) return entry.limit
			// 每 5 次成功放宽 5%，上限为 seed 的 4 倍，防止无界膨胀。
			if (entry.successes % 5 === 0) {
				entry.limit = Math.min(entry.limit * 1.05, config.seedTokens * 4)
			}
			return entry.limit
		},
		/** 诊断用快照。 */
		snapshot() {
			return [...routes].map(([key, entry]) => ({ key, ...entry }))
		},
	}
}

/**
 * Default route key: `provider/model` when available, else a single shared bucket.
 *
 * @param agent - agent handle (may expose `.model`).
 * @param session - session (may expose `requestHeader()`).
 */
export function routeKeyOf(agent, session) {
	try {
		const config = session?.requestHeader?.()?.config
		if (config !== undefined && config.provider !== undefined && config.model !== undefined) {
			return `${config.provider}/${config.model}`
		}
	} catch {
		// 取不到就退回共享桶；绝不让记账抛错。
	}
	const model = agent?.model
	if (typeof model === 'string' && model.length > 0) return model
	return '*'
}

/** Sleep that resolves early when the signal aborts. */
function sleep(ms, signal) {
	return new Promise((resolve) => {
		if (signal?.aborted === true) {
			resolve()
			return
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener?.('abort', onAbort)
			resolve()
		}, ms)
		function onAbort() {
			clearTimeout(timer)
			resolve()
		}
		signal?.addEventListener?.('abort', onAbort, { once: true })
	})
}

/** Cordis plugin entry point. */
export function apply(ctx, config = {}) {
	const resolved = resolveConfig(config)
	if (!resolved.enabled) {
		ctx.logger?.info?.('tpm-governor: disabled by config')
		return
	}
	ctx.logger?.info?.(
		resolved.limitTokens === null
			? 'tpm-governor: enabled in learning mode (no limit configured — stays passive until a real RATE_LIMIT is observed)'
			: `tpm-governor: enabled (limit ${resolved.limitTokens} tokens / ${resolved.windowMs}ms)`,
	)
	const learner = createLearner(resolved)
	const windows = new Map()
	const states = new WeakMap()
	const debug = (line) => {
		ctx.logger?.info?.(`tpm-governor: ${line}`)
		if (resolved.debugFile === '') return
		void import('node:fs/promises')
			.then((fs) => fs.appendFile(resolved.debugFile, `[${new Date().toISOString()}] ${line}\n`))
			.catch(() => {})
	}

	const windowFor = (key) => {
		let win = windows.get(key)
		if (win === undefined) {
			win = createWindow(resolved)
			windows.set(key, win)
		}
		return win
	}

	ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
		const session = agent?.session
		if (session !== undefined && signal?.aborted !== true) {
			try {
				const key = routeKeyOf(agent, session)
				const win = windowFor(key)
				let state = states.get(agent)
				if (state === undefined) {
					state = { seq: 0, last: 0 }
					states.set(agent, state)
				}
				const now = Date.now()
				consumeEvents(state, sessionEvents(session), win, now)

				// 先确认「该不该管」：没有显式配置、也没有真实限流证据时，绝不干预。
				const passive = resolved.limitTokens === null && !learner.hasEvidence(key)
				if (passive) {
					return next()
				}
				const limit = learner.limitFor(key)
				if (limit === null) return next()

				// 失控保护：窗口总量远超阈值，说明记账口径出了问题（例如历史被当成实时用量）。
				// 这时绝不能等 —— 等下去只会让会话僵死；清空窗口、按本步重来。
				const inFlight = win.total(now)
				if (inFlight > limit * RUNAWAY_FACTOR) {
					debug(`runaway window on ${key} (${inFlight} tokens) — resetting to keep the session moving`)
					win.reset()
				}

				// tolerance：愿意放弃多少保护换取更短的等待。
				const effective = limit * (1 - resolved.tolerance)
				const predicted = state.last > 0 ? state.last : resolved.fallbackTokens
				const wait = win.plan(now, predicted, effective)
				if (wait > 0) {
					if (resolved.verbose) {
						debug(
							`waiting ${Math.round(wait)}ms on ${key}: ${win.total(now)} in window + ${predicted} predicted > ${Math.round(effective)}`,
						)
					}
					await sleep(wait, signal)
				}
			} catch (error) {
				// 治理器只是节流，任何异常都不能挡住这一步。
				debug(`skipped after error: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
		return next()
	})

	// 学习：只有真实的限流错误才作为「阈值证据」，其余错误一概不碰。
	ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
		try {
			if (signal?.aborted !== true && failure?.code === 'RATE_LIMIT') {
				const key = routeKeyOf(agent, agent?.session)
				const win = windowFor(key)
				const inWindow = win.total(Date.now())

				// 可选钩子：默认不解析任何厂商私有文案。
				if (resolved.parseRateLimitMessage !== null) {
					try {
						const parsed = resolved.parseRateLimitMessage(failure.message)
						if (parsed && isTokenCount(parsed.limitTokens) && parsed.limitTokens > 0) {
							debug(`learned limit ${parsed.limitTokens} from message on ${key}`)
						}
					} catch {
						// 解析失败无关紧要，继续走计数学习。
					}
				}

				const tightened = learner.observeRateLimit(key, inWindow)
				debug(`RATE_LIMIT on ${key} (window ${inWindow}) → tightened to ${Math.round(tightened)}`)
			} else if (failure === undefined || failure === null) {
				// 无错误 = 这一步通过了，缓慢放宽。
				learner.observeSuccess(routeKeyOf(agent, agent?.session))
			}
		} catch (error) {
			debug(`learn skipped: ${error instanceof Error ? error.message : String(error)}`)
		}
		return next()
	})
}

/** Test seam; the loader only consumes `name` / `apply`. */
export const __internals = { DEFAULTS, CONFIG_KEYS, resolveConfig, createWindow, promptTokensOf, sessionEvents, consumeEvents }
