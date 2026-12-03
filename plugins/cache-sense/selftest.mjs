/**
 * cache-sense 自测（`node selftest.mjs`）——不需要 DSH。
 *
 * 覆盖：事件折叠（只认 assistant/message、命中锁、实质 miss 计数、轻量请求不计数）、
 * 结论判定（supported / unsupported / unknown）、配置默认值。
 */

import { strict as assert } from 'node:assert'

const { name, resolveConfig, emptyAcc, fold, decide } = await import('./index.mjs')

let failures = 0
const ok = (condition, label, detail = '') => {
	if (condition) console.log(`  ✓ ${label}`)
	else {
		failures += 1
		console.log(`  ✗ ${label}${detail === '' ? '' : ` — ${detail}`}`)
	}
}
const eq = (actual, expected, label) => ok(actual === expected, label, `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)

const msg = (usage) => ({ type: 'assistant/message', data: { usage } })

// 命中一次即锁 supported
{
	const acc = emptyAcc()
	fold(acc, msg({ inputTokens: 0, cacheReadTokens: 8192 }), 512)
	eq(acc.hitSeen, true, 'hitSeen on cacheReadTokens>0')
	eq(decide(acc, 3), 'supported', 'decide → supported')
}

// 字段缺失 + 实质输入 → miss 计数
{
	const acc = emptyAcc()
	fold(acc, msg({ inputTokens: 8000 }), 512)
	eq(acc.missStreak, 1, 'missStreak +1 on substantive input without cache field')
}

// 轻量输入（< min）不计数
{
	const acc = emptyAcc()
	fold(acc, msg({ inputTokens: 100 }), 512)
	eq(acc.missStreak, 0, 'light request not counted as miss')
}

// 连续 N 次实质 miss → unsupported
{
	const acc = emptyAcc()
	for (let i = 0; i < 3; i += 1) fold(acc, msg({ inputTokens: 8000 }), 512)
	eq(decide(acc, 3), 'unsupported', 'decide → unsupported after 3 substantive misses')
}

// 不足 N 次 → unknown
{
	const acc = emptyAcc()
	fold(acc, msg({ inputTokens: 8000 }), 512)
	fold(acc, msg({ inputTokens: 8000 }), 512)
	eq(decide(acc, 3), 'unknown', 'decide → unknown before threshold')
}

// 命中后 miss 清零，不会误判 unsupported
{
	const acc = emptyAcc()
	fold(acc, msg({ inputTokens: 8000 }), 512)
	fold(acc, msg({ inputTokens: 8000 }), 512)
	fold(acc, msg({ inputTokens: 0, cacheReadTokens: 8192 }), 512)
	fold(acc, msg({ inputTokens: 8000 }), 512)
	eq(acc.missStreak, 1, 'missStreak reset on hit')
	eq(decide(acc, 3), 'supported', 'still supported after later misses')
}

// 非 assistant/message 事件被忽略
{
	const acc = emptyAcc()
	fold(acc, { type: 'user/message', data: { usage: { cacheReadTokens: 9999 } } }, 512)
	eq(acc.hitSeen, false, 'ignores non-assistant events')
}

// resolveConfig 默认值
{
	const c = resolveConfig({})
	eq(c.samplesToDecide, 3, 'default samplesToDecide')
	eq(c.minInputTokens, 512, 'default minInputTokens')
	ok(c.stateFile.startsWith(process.env.HOME || ''), 'stateFile expands ~', c.stateFile)
}

console.log(`\n${name}: ${failures === 0 ? 'PASS' : `${failures} FAILURE(S)`}`)
process.exit(failures === 0 ? 0 : 1)
