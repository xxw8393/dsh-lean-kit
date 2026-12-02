/**
 * tpm-governor 自测（`node selftest.mjs`）——不需要 DSH、不联网。
 *
 * 覆盖：配置校验、滑动窗口（累计 / 过期 / 逐笔滑出 / 本步自身超限）、
 * 用量提取（三种 token 字段 / 缺失 / 全零）、事件增量消费（不重复计同一条 seq）、
 * 钩子注册与 next() 语义、aborted 时不等待、异常软降级。
 */

import { strict as assert } from 'node:assert'

const { DEFAULTS, resolveConfig, createWindow, promptTokensOf, sessionEvents, consumeEvents } = await import('./index.mjs')

let failures = 0
const ok = (condition, label, detail = '') => {
	if (condition) console.log(`  ✓ ${label}`)
	else {
		failures += 1
		console.log(`  ✗ ${label}${detail === '' ? '' : ` — ${detail}`}`)
	}
}
const eq = (actual, expected, label) => ok(actual === expected, label, `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)

const throws = (fn, label) => {
	try {
		fn()
		ok(false, label, '没有抛错')
	} catch {
		ok(true, label)
	}
}

const T0 = 1_800_000_000_000

console.log('tpm-governor / 配置')
{
	const resolved = resolveConfig({ debugFile: '' })
	eq(resolved.limitTokens, null, '默认不设限额（开源默认零副作用）')
	eq(resolved.tolerance, 0.05, '默认容忍 5% 的 429 换取更短等待')
	eq(resolved.parseRateLimitMessage, null, '默认不解析任何厂商私有文案')
	eq(resolved.windowMs, 60_000, '默认窗口 60s')
	eq(resolved.enabled, true, '默认启用')
	throws(() => resolveConfig({ nope: 1 }), '未知键抛错')
	throws(() => resolveConfig({ limitTokens: 0 }), 'limitTokens 必须为正')
	eq(resolveConfig({ limitTokens: null }).limitTokens, null, 'limitTokens 可为 null（学习模式）')
	throws(() => resolveConfig({ tolerance: 1.5 }), 'tolerance 必须在 [0,1]')
	throws(() => resolveConfig({ parseRateLimitMessage: 'x' }), 'parseRateLimitMessage 必须是函数或 null')
	throws(() => resolveConfig({ windowMs: -1 }), 'windowMs 必须为正')
	throws(() => resolveConfig({ maxWaitMs: -1 }), 'maxWaitMs 不得为负')
	throws(() => resolveConfig({ growthFactor: 0.5 }), 'growthFactor 必须 >= 1')
	throws(() => resolveConfig({ enabled: 'yes' }), 'enabled 必须是布尔')
	eq(resolveConfig({ debugFile: '~/x.log' }).debugFile.startsWith(process.env.HOME ?? '/'), true, 'debugFile 展开 ~')
}

console.log('tpm-governor / 滑动窗口')
{
	const win = createWindow(resolveConfig({ limitTokens: 1000, windowMs: 60_000, minWaitMs: 0, maxWaitMs: 60_000, debugFile: '' }))
	eq(win.total(T0), 0, '空窗口为 0')
	win.record(T0, 400)
	win.record(T0 + 100, 400)
	eq(win.total(T0 + 200), 800, '窗口内累计 800')
	eq(win.total(T0 + 60_001), 400, '60s 后最早一笔滑出')
	eq(win.total(T0 + 60_200), 0, '两笔都滑出后归零')
	eq(win.size(T0 + 60_200), 0, 'size 同步清理')
}
{
	const win = createWindow(resolveConfig({ limitTokens: 1000, windowMs: 60_000, minWaitMs: 0, maxWaitMs: 60_000, growthFactor: 1, debugFile: '' }))
	win.record(T0, 950)
	eq(win.plan(T0 + 1000, 100), 59_000, '超限一笔：等到它滑出窗口才放行')
	eq(win.plan(T0 + 59_900, 100), 100, '临近滑出时只需补等剩余时间')
}
{
	const win = createWindow(resolveConfig({ limitTokens: 1000, windowMs: 60_000, minWaitMs: 0, maxWaitMs: 60_000, growthFactor: 1, debugFile: '' }))
	win.record(T0, 400)
	win.record(T0 + 40_000, 400)
	eq(win.plan(T0 + 41_000, 300), 19_000, '只需滑出一笔：等到最早那笔过期')
}
{
	const win = createWindow(resolveConfig({ limitTokens: 1000, windowMs: 60_000, minWaitMs: 0, maxWaitMs: 60_000, growthFactor: 1, debugFile: '' }))
	win.record(T0, 600)
	win.record(T0 + 20_000, 600)
	eq(win.plan(T0 + 21_000, 500), 59_000, '要滑出两笔时取较晚的那笔')
}
{
	const win = createWindow(resolveConfig({ limitTokens: 1000, windowMs: 60_000, minWaitMs: 0, maxWaitMs: 60_000, growthFactor: 1, debugFile: '' }))
	win.record(T0, 300)
	eq(win.plan(T0, 100), 0, '未超限不等待')
	eq(win.plan(T0, 5000), 0, '本步自身就超限时不等（等也没用）')
}
{
	const win = createWindow(resolveConfig({ limitTokens: 1000, windowMs: 60_000, minWaitMs: 500, maxWaitMs: 60_000, growthFactor: 1, debugFile: '' }))
	win.record(T0, 999)
	eq(win.plan(T0 + 59_800, 10), 0, '等待量低于 minWaitMs 时直接放行')
}
{
	const win = createWindow(resolveConfig({ limitTokens: 1000, windowMs: 60_000, minWaitMs: 0, maxWaitMs: 5_000, growthFactor: 1, debugFile: '' }))
	win.record(T0, 900)
	eq(win.plan(T0, 200), 5_000, '等待被 maxWaitMs 截断')
}
{
	// 同一笔历史 + 同一步，growthFactor 1 放行、2 判超限。
	const base = { limitTokens: 1000, windowMs: 60_000, minWaitMs: 0, maxWaitMs: 60_000, debugFile: '' }
	const flat = createWindow(resolveConfig({ ...base, growthFactor: 1 }))
	const grown = createWindow(resolveConfig({ ...base, growthFactor: 2 }))
	flat.record(T0, 500)
	grown.record(T0, 500)
	eq(flat.plan(T0, 300), 0, 'growthFactor 1：800 未超 1000，放行')
	eq(grown.plan(T0, 300), 60_000, 'growthFactor 2：按 600 预估判超限 → 等待')
}

console.log('tpm-governor / 用量提取')
{
	eq(promptTokensOf({ inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 5 }), 125, '三种 token 相加')
	eq(promptTokensOf({ inputTokens: 100 }), 100, '缺 cache 字段按 0')
	eq(promptTokensOf({ inputTokens: 0, cacheReadTokens: 0 }), null, '全零视为无用量')
	eq(promptTokensOf(undefined), null, 'undefined 安全')
	eq(promptTokensOf(null), null, 'null 安全')
}

console.log('tpm-governor / 首次挂载不回灌历史（关键回归）')
{
	// 第一版把整段历史按 now 入窗，窗口涨到 197M，闸门无休止等待。
	const win = createWindow(resolveConfig({ limitTokens: 5_000_000, windowMs: 60_000, minWaitMs: 0, debugFile: '' }))
	const state = { seq: 0, last: 0 }
	const history = Array.from({ length: 500 }, (_, i) => ({
		type: 'assistant/message',
		seq: i + 1,
		data: { usage: { inputTokens: 280_000, cacheReadTokens: 0 } },
	}))
	eq(consumeEvents(state, history, win, T0), 0, '挂载时一条都不计入')
	eq(win.total(T0), 0, '窗口保持为空（历史不算 60s 内用量）')
	eq(state.last, 280_000, '但记下最近一次大小，用于预判')
	eq(state.seq, 500, '段位推进到末尾')
	eq(win.plan(T0, state.last), 0, '首步不等待')
}
{
	const win = createWindow(resolveConfig({ limitTokens: 5_000_000, windowMs: 60_000, debugFile: '' }))
	const state = { seq: 0, last: 0 }
	eq(consumeEvents(state, undefined, win, T0), 0, '无事件时不炸')
	const map = new Map([[1, { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 42 } } }]])
	consumeEvents(state, map, win, T0)  // 先挂载（计基线）
	const map2 = new Map([
		[1, { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 42 } } }],
		[2, { type: 'assistant/message', seq: 2, data: { usage: { inputTokens: 58 } } }],
	])
	eq(consumeEvents(state, map2, win, T0 + 1000), 1, 'Map 形状的 snapshotEvents 也支持增量')
	eq(win.total(T0 + 1000), 58, '只计新增那一条')
}

console.log('tpm-governor / 事件消费')
{
	const win = createWindow(resolveConfig({ limitTokens: 5_000_000, windowMs: 60_000, minWaitMs: 0, debugFile: '' }))
	const state = { seq: 0, last: 0 }
	const base = [
		{ type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 1000, cacheReadTokens: 500 } } },
		{ type: 'tool/result', seq: 2, data: {} },
	]
	consumeEvents(state, base, win, T0)  // 挂载基线
	const events = [
		...base,
		{ type: 'assistant/message', seq: 3, data: { usage: { inputTokens: 200 } } },
	]
	eq(consumeEvents(state, events, win, T0 + 1000), 1, '只消费新增的那一条')
	eq(win.total(T0 + 1000), 200, '累计正确（不含基线）')
	eq(state.last, 200, 'state.last 记住最近一次大小')
	eq(consumeEvents(state, events, win, T0 + 2000), 0, '同一批事件不重复计')
	eq(win.total(T0 + 2000), 200, '总量不变')
}

console.log('tpm-governor / 用量形状兜底')
{
	const win = createWindow(resolveConfig({ limitTokens: 5_000_000, windowMs: 60_000, debugFile: '' }))
	const state = { seq: 0, last: 0 }
	const legacy = [{ type: 'assistant/message', seq: 1, data: { message: { usage: { inputTokens: 7 } } } }]
	consumeEvents(state, legacy, win, T0)  // 基线
	const more = [...legacy, { type: 'assistant/message', seq: 2, data: { message: { usage: { inputTokens: 7 } } } }]
	eq(consumeEvents(state, more, win, T0 + 1000), 1, '用量挂在 message.usage 时也能读到')
	eq(win.total(T0 + 1000), 7, '兜底路径的用量计入窗口')
}

console.log('tpm-governor / 学习模式（开源核心行为）')
{
	const { createLearner, routeKeyOf, resolveConfig: rc } = await import('./index.mjs')

	// 1) 没有配置、没有证据 → 不该干预
	const l1 = createLearner(rc({ debugFile: '' }))
	eq(l1.hasEvidence('a/b'), false, '初始无证据')
	eq(l1.limitFor('a/b'), 200_000, '学习起手值来自 seedTokens')
	eq(l1.isExplicit('a/b'), false, '非显式配置')

	// 2) 真被限流后才收紧
	l1.observeRateLimit('a/b', 400_000)
	eq(l1.hasEvidence('a/b'), true, '收到 RATE_LIMIT 后才有证据')
	eq(Math.round(l1.limitFor('a/b')), 200_000, '重试限额不超过起手值（取更保守者）')

	// 3) 不同路由互不干扰 —— 这是「不同模型限流不同」的核心保证
	eq(l1.hasEvidence('c/d'), false, '另一路由不受影响')
	const before = l1.limitFor('c/d')
	l1.observeRateLimit('c/d', 50_000)
	eq(Math.round(l1.limitFor('c/d')), 45_000, '按证据收紧到窗口量的 90%')
	eq(Math.round(l1.limitFor('a/b')), 200_000, 'a/b 不被 c/d 影响')

	// 4) 连续成功缓慢放宽，但有上限
	const l2 = createLearner(rc({ debugFile: '' }))
	l2.observeRateLimit('x/y', 1000)
	const low = l2.limitFor('x/y')
	for (let i = 0; i < 5; i += 1) l2.observeSuccess('x/y')
	ok(l2.limitFor('x/y') > low, '连续成功会放宽')
	for (let i = 0; i < 400; i += 1) l2.observeSuccess('x/y')
	ok(l2.limitFor('x/y') <= 200_000 * 4, '放宽有上限（seed×4），不会无界膨胀')

	// 5) 显式配置跳过学习
	const l3 = createLearner(rc({ limitTokens: 123_456, debugFile: '' }))
	eq(l3.limitFor('any'), 123_456, '显式限额直接生效')
	eq(l3.isExplicit('any'), true, '标记为显式')

	// 6) routeKey 分桶
	eq(routeKeyOf({}, { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }), 'p/m', '按 provider/model 分桶')
	eq(routeKeyOf({ model: 'solo' }, {}), 'solo', '退回 agent.model')
	eq(routeKeyOf({}, {}), '*', '都取不到时用共享桶')
	eq(routeKeyOf({}, { requestHeader: () => { throw new Error('x') } }), '*', 'requestHeader 抛错也不崩')
}

console.log('tpm-governor / 学习模式：无证据不阻断（关键回归）')
{
	const handlers = new Map()
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		on(name, handler) {
			handlers.set(name, handler)
		},
		get: () => undefined,
	}
	const { apply } = await import('./index.mjs')
	apply(ctx, { debugFile: '' })  // 全默认：学习模式

	// 造一个「窗口早已超 seed」的场面。若插件还硬编码干预，就会久等。
	const big = Array.from({ length: 30 }, (_, i) => ({
		type: 'assistant/message',
		seq: i + 1,
		data: { usage: { inputTokens: 280_000 } },
	}))
	const started = Date.now()
	const decision = await handlers.get('agent/pre-step')(
		{ agent: { session: { snapshotEvents: () => big.concat([{ type: 'assistant/message', seq: 99, data: { usage: { inputTokens: 280_000 } } }]) } }, signal: {} },
		async () => ({ kind: 'continue' }),
	)
	ok(Date.now() - started < 300, '无证据时完全不等（开源默认零副作用）')
	eq(decision?.kind, 'continue', '照常放行')
}

console.log('tpm-governor / 学习模式：429 后开始干预')
{
	const handlers = new Map()
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		on(name, handler) {
			handlers.set(name, handler)
		},
		get: () => undefined,
	}
	const { apply } = await import('./index.mjs')
	apply(ctx, { debugFile: '' })

	const agent = { session: { snapshotEvents: () => [] } }
	const session = agent.session
	// 模拟收到真实 429
	await handlers.get('agent/request-error')(
		{ agent, failure: { code: 'RATE_LIMIT', message: 'rate limited' }, signal: {} },
		async () => ({ kind: 'retry' }),
	)
	// 学习后 hasEvidence 为真，后续会参与判定（此处只验证不抛错、不卡死）
	const t0 = Date.now()
	const d = await handlers.get('agent/pre-step')({ agent, signal: {} }, async () => ({ kind: 'continue' }))
	ok(Date.now() - t0 < 500, '学习后也不长时间阻塞')
	eq(d?.kind, 'continue', '仍放行')

	// 非 RATE_LIMIT 错误不能当作证据
	const handlers2 = new Map()
	const ctx2 = {
		logger: { info: () => {}, warn: () => {} },
		on(name, h) { handlers2.set(name, h) },
		get: () => undefined,
	}
	apply(ctx2, { debugFile: '' })
	await handlers2.get('agent/request-error')(
		{ agent: { session: { snapshotEvents: () => [] } }, failure: { code: 'TRANSPORT' }, signal: {} },
		async () => ({ kind: 'retry' }),
	)
	ok(true, '非限流错误不抛错')
}

console.log('tpm-governor / 失控保护')
{
	// 记账口径出问题时（如历史被当实时用量），窗口会远超限额；此时必须清空而不是久等。
	const handlers = []
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		on(name, handler) {
			handlers.push(handler)
		},
		get: () => undefined,
	}
	const { apply } = await import('./index.mjs')
	apply(ctx, { limitTokens: 1000, minWaitMs: 0, maxWaitMs: 60_000, verbose: false, debugFile: '' })

	// 第一次调用：挂载基线（不阻塞）。
	const history = Array.from({ length: 50 }, (_, i) => ({
		type: 'assistant/message',
		seq: i + 1,
		data: { usage: { inputTokens: 900 } },
	}))
	const started = Date.now()
	const first = await handlers[0](
		{ agent: { session: { snapshotEvents: () => history.slice(0, 20) } }, signal: {} },
		async () => ({ kind: 'continue' }),
	)
	ok(Date.now() - started < 100, '挂载基线不阻塞')
	eq(first?.kind, 'continue', '基线阶段照常放行')

	// 再塞入大量新增事件，制造「窗口远超限额」的局面。
	const many = [...history.slice(0, 20)]
	for (let i = 0; i < 200; i += 1) many.push({ type: 'assistant/message', seq: 1000 + i, data: { usage: { inputTokens: 900 } } })
	const started2 = Date.now()
	await handlers[0](
		{ agent: { session: { snapshotEvents: () => many } }, signal: {} },
		async () => ({ kind: 'continue' }),
	)
	ok(Date.now() - started2 < 500, '失控窗口不会久等（被清空）')
}

console.log('tpm-governor / sessionEvents')
{
	eq(sessionEvents({ snapshotEvents: () => [1, 2] }).length, 2, '优先 snapshotEvents()')
	eq(sessionEvents({ events: [1] }).length, 1, '旧版退回 events 数组')
	eq(sessionEvents({}), undefined, '都没有时返回 undefined')
	eq(sessionEvents(undefined), undefined, 'undefined 安全')
}

console.log('tpm-governor / 钩子注册')
{
	const handlers = new Map()
	let registered = 0
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		on(name, handler) {
			registered += 1
			handlers.set(name, handler)
		},
		get: () => undefined,
	}
	const { apply } = await import('./index.mjs')
	apply(ctx, { debugFile: '' })
	eq(registered, 2, '注册两个钩子')
	ok(handlers.has('agent/pre-step'), '有 agent/pre-step')
	ok(handlers.has('agent/request-error'), '有 agent/request-error（用于学习真实限流）')
}
{
	const calls = []
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		on(name, handler) {
			calls.push({ name, handler })
		},
		get: () => undefined,
	}
	const { apply } = await import('./index.mjs')
	apply(ctx, { debugFile: '' })
	// 限额极大：不应阻塞，直接 next()。
	const next = async () => ({ kind: 'continue' })
	const decision = await calls[0].handler({ agent: { session: { snapshotEvents: () => [] } }, signal: {} }, next)
	eq(decision?.kind, 'continue', '放行时把 next() 的决策透传')
}
{
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		on() {},
		get: () => undefined,
	}
	const { apply } = await import('./index.mjs')
	let threw = false
	try {
		apply(ctx, { enabled: false, debugFile: '' })
	} catch {
		threw = true
	}
	ok(!threw, 'enabled:false 不抛错')
}
{
	// 钩子内部异常不得挡住这一步。
	const handlers = []
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		on(name, handler) {
			handlers.push(handler)
		},
		get: () => undefined,
	}
	const { apply } = await import('./index.mjs')
	apply(ctx, { debugFile: '' })
	const brokenSession = {
		get snapshotEvents() {
			throw new Error('boom')
		},
	}
	const decision = await handlers[0]({ agent: { session: brokenSession }, signal: {} }, async () => ({ kind: 'continue' }))
	eq(decision?.kind, 'continue', '出错也照样调用 next()（不阻断这一步）')
}
{
	// aborted 的 signal 不该阻塞。
	const handlers = []
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		on(name, handler) {
			handlers.push(handler)
		},
		get: () => undefined,
	}
	const { apply } = await import('./index.mjs')
	apply(ctx, { debugFile: '' })
	const started = Date.now()
	const answered = await handlers[0](
		{ agent: { session: { snapshotEvents: () => [] } }, signal: { aborted: true } },
		async () => ({ kind: 'continue' }),
	)
	ok(Date.now() - started < 100, 'aborted 时不进入等待')
	eq(answered?.kind, 'continue', 'aborted 仍然透传 next()')
}

console.log('')
if (failures > 0) {
	console.log(`${failures} 项失败`)
	process.exit(1)
}
console.log('全部通过')
