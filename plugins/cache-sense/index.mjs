/**
 * cache-sense — 探测上游模型是否支持前缀缓存（prompt-cache / KV 复用），
 * 并把结论持久化，供 agents-rules 等插件决定「system 前缀是否值得每轮重发」。
 *
 * 探测原理（被动读字段，零成本）：
 *   DSH 的 `assistant/message` 事件带 `usage`；命中前缀缓存时
 *   `usage.cacheReadTokens > 0`（DeepSeek `prompt_cache_hit_tokens` /
 *   OpenAI 兼容 `cached_tokens`）。未命中时 provider 省略该字段，
 *   因此「字段缺失 且 `inputTokens` 有实质内容」计一次 miss。
 *   连续 N 次实质 miss → `unsupported`（无前缀缓存，每轮全量重算）。
 *
 * 状态机：unknown → supported（命中一次即锁）| unsupported（连续 N 次实质 miss）。
 *   - supported   ：前缀命中，system 前缀（rules/skills）每轮重发基本免费。
 *   - unsupported ：无前缀缓存，system 前缀每轮真重算，宜砍。
 *   - unknown     ：还没采样够 / 字段永远缺失，维持现状（不做激进改动）。
 * 状态跨会话持久化（模型缓存能力是稳定的；会话首轮就需要结论）。
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

export const name = 'cache-sense'

const DEFAULTS = Object.freeze({
  /** 结论持久化文件（跨会话复用）。 */
  stateFile: '~/.dsh/cache-sense.json',
  /** 连续多少次「实质 miss」才判 unsupported（避免首轮无前缀就误判）。 */
  samplesToDecide: 3,
  /** 低于此 token 数的请求不算「实质输入」（首轮/心跳不误计 miss）。 */
  minInputTokens: 512,
  /** 可选调试日志。 */
  debugFile: '',
})

const STATUS = Object.freeze({ UNKNOWN: 'unknown', SUPPORTED: 'supported', UNSUPPORTED: 'unsupported' })

function homeDir() {
  return process.env.HOME || process.env.USERPROFILE || ''
}

function expandHome(path) {
  if (typeof path !== 'string' || path.length === 0) return ''
  if (path === '~') return homeDir()
  if (path.startsWith('~/')) return `${homeDir()}${path.slice(1)}`
  return path
}

const CONFIG_KEYS = new Set(Object.keys(DEFAULTS))

export function resolveConfig(config = {}) {
  return {
    stateFile: expandHome(config.stateFile ?? DEFAULTS.stateFile),
    samplesToDecide: Number.isFinite(config.samplesToDecide) && config.samplesToDecide > 0
      ? config.samplesToDecide : DEFAULTS.samplesToDecide,
    minInputTokens: Number.isFinite(config.minInputTokens) && config.minInputTokens >= 0
      ? config.minInputTokens : DEFAULTS.minInputTokens,
    debugFile: expandHome(config.debugFile ?? DEFAULTS.debugFile),
  }
}

/** 空采样状态（内存累计器 + 落盘快照共用同一形状）。 */
export function emptyAcc() {
  return { hitSeen: false, missStreak: 0 }
}

/** 把单个事件折进采样状态。 */
export function fold(acc, event, minInputTokens) {
  if (event === null || typeof event !== 'object') return
  if (event.type !== 'assistant/message') return
  const usage = event.data?.usage
  if (!usage) return
  const input = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
  const cacheRead = Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : 0
  if (cacheRead > 0) {
    // 命中一次即锁定 supported，miss 计数清零。
    acc.hitSeen = true
    acc.missStreak = 0
    return
  }
  // 字段缺失也代表「本次未命中」（provider 省略 0 值）。
  if (input >= minInputTokens) acc.missStreak += 1
}

/** 由累计器推结论。 */
export function decide(acc, samplesToDecide) {
  if (acc.hitSeen) return STATUS.SUPPORTED
  if (acc.missStreak >= samplesToDecide) return STATUS.UNSUPPORTED
  return STATUS.UNKNOWN
}

function readState(file) {
  if (!file) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return {
      status: raw?.status === STATUS.SUPPORTED || raw?.status === STATUS.UNSUPPORTED ? raw.status : STATUS.UNKNOWN,
      hitSeen: raw?.hitSeen === true,
    }
  } catch {
    return null
  }
}

function writeState(file, state) {
  if (!file) return
  try {
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`)
  } catch {
    // 状态写入失败不阻断主流程：探测结论可下轮重算。
  }
}

/** 从 session 增量读取新事件并折进累计器；返回是否有新采样。 */
export function foldNew(session, acc, minInputTokens) {
  if (!session) return false
  const events = typeof session.snapshotEvents === 'function'
    ? session.snapshotEvents()
    : (Array.isArray(session.events) ? session.events : null)
  if (!Array.isArray(events)) return false
  const start = Number.isFinite(acc.seq) ? acc.seq : 0
  for (let index = start; index < events.length; index += 1) {
    fold(acc, events[index], minInputTokens)
  }
  acc.seq = events.length
  return events.length > start
}

export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config)
  let state = readState(resolved.stateFile)
  // hitSeen 跨会话持久（模型缓存能力稳定）；missStreak/seq 会话内累计、换会话重置
  // （新会话首轮本就不命中前缀，跨会话累计会把「单轮会话用户」误判成 unsupported）。
  const acc = {
    hitSeen: state?.hitSeen === true,
    missStreak: 0,
    seq: 0,
    lastSession: null,
  }
  if (!state) {
    state = { status: decide(acc, resolved.samplesToDecide), hitSeen: acc.hitSeen, since: Date.now() }
  }

  const debug = (text) => {
    if (!resolved.debugFile) return
    try {
      appendFileSync(resolved.debugFile, `${text}\n`)
    } catch {
      // 调试日志失败静默。
    }
  }

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (signal?.aborted) return decision
    const session = agent?.session
    if (!session) return decision
    if (session !== acc.lastSession) {
      acc.lastSession = session
      acc.missStreak = 0
      acc.seq = 0
    }
    const changed = foldNew(session, acc, resolved.minInputTokens)
    if (!changed) return decision
    const status = decide(acc, resolved.samplesToDecide)
    if (status === state.status) return decision
    state = { status, hitSeen: acc.hitSeen, since: Date.now() }
    writeState(resolved.stateFile, state)
    debug(`${name}: ${state.status} (hit=${acc.hitSeen} missStreak=${acc.missStreak})`)
    return decision
  })
}

export const __internals = { DEFAULTS, CONFIG_KEYS, resolveConfig, emptyAcc, fold, decide, foldNew }
