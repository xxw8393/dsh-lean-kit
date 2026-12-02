#!/usr/bin/env node
/**
 * 审计压缩配置是否会在给定上下文窗口下合法，并估算省下的重发量。
 *
 * 用法：
 *   node scripts/audit-compaction.mjs                # 用默认模型表
 *   node scripts/audit-compaction.mjs 1000000 4096   # 指定 W / O
 *
 * 背景：retainTokens 必须 < thresholdTokens，写死绝对量会在小窗口模型上启动失败。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

/** 从 patch 里读 compaction 的 thresholdRatio / retainRatio / retainTokens。 */
export function readCompactionConfig(text) {
	const nums = {}
	for (const key of ['thresholdRatio', 'retainRatio', 'retainTokens']) {
		const m = new RegExp(`^\\s*${key}:\\s*([0-9.]+)\\s*$`, 'm').exec(text)
		if (m) nums[key] = Number(m[1])
	}
	return nums
}

/**
 * 复刻宿主校验：与 @deepseek-ai/dsh-compaction-basic 的解析口径一致。
 *
 * @param windowTokens - 模型上下文窗口 W。
 * @param outputReserve - 输出预留 O。
 * @param headroom - 安全余量。
 * @param config - `{thresholdRatio, retainRatio, retainTokens}`。
 */
export function evaluate(windowTokens, outputReserve, headroom, config) {
	const pressureBudget = windowTokens - outputReserve - headroom
	const byRatio = Math.floor(windowTokens * (config.thresholdRatio ?? 0.8))
	const thresholdTokens = Math.floor(Math.min(byRatio, pressureBudget))
	const messageBudget = windowTokens - outputReserve
	const retainTokens =
		config.retainTokens !== undefined
			? config.retainTokens
			: Math.floor(messageBudget * (config.retainRatio ?? 0.16))
	return {
		thresholdTokens,
		retainTokens,
		// 宿主的硬约束：保留量必须严格小于触发阈值，否则启动即失败。
		ok: thresholdTokens > 0 && retainTokens < thresholdTokens,
	}
}

const MODELS = [
	['deepseek-v4.1-flash (1M)', 1_000_000, 4096, 2000],
	['deepseek 标准 (524k)', 524_288, 16384, 2000],
	['常见小窗口 (200k)', 200_000, 8192, 2000],
	['本地模型 (128k)', 128_000, 4096, 2000],
	['极小窗口 (64k)', 64_000, 4096, 2000],
]

const config = readCompactionConfig(patch)
console.log('当前配置:', JSON.stringify(config))

const explicit = process.argv.length > 2 ? Number(process.argv[2]) : null
const rows = explicit === null ? MODELS : [[`自定义 W=${explicit}`, explicit, Number(process.argv[3] ?? 4096), 2000]]

let failed = 0
console.log('\n窗口                        触发阈值   保留量   状态')
for (const [name, W, O, h] of rows) {
	const r = evaluate(W, O, h, config)
	if (!r.ok) failed += 1
	console.log(
		`${name.padEnd(26)} ${String(Math.round(r.thresholdTokens / 1000) + 'k').padStart(7)} ${String(Math.round(r.retainTokens / 1000) + 'k').padStart(8)}   ${r.ok ? '✓' : '✗ retainTokens >= thresholdTokens，会启动失败'}`,
	)
}

if (failed > 0) {
	console.error(`\n${failed} 个窗口组合非法 —— 请改用阈值比例而非绝对 retainTokens。`)
	process.exit(1)
}
console.log('\n全部合法')
