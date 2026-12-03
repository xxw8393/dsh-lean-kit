# cache-sense — 探测前缀缓存并联动省 token

> 落地日期：2026-12-05 ｜ 仓库：`~/dsh-lean-kit`（见 `git log -1` 定 commit）
> 实现：`plugins/cache-sense/{index.mjs,selftest.mjs,package.json}`
> 挂载：`cordis.patch.yml` 的 `- id: cache-sense`（在 `agents-rules` 之前）

## 为什么做

云端模型按 token 计费，且前缀缓存（prompt-cache / KV 复用）几乎必然命中。本地模型吞吐差、常无前缀缓存：

- **有前缀缓存**：system 前缀（rules 14KB / skills 目录）每会话只 prefill 一次，后续轮 KV 命中，每轮重发基本免费。
- **无前缀缓存**：system 前缀每轮全量 prefill，rules/skills 每轮重发是纯浪费。

所以需要先**感知**上游是否支持前缀缓存，再决定 system 前缀是否值得每轮重发。

## 机制（被动读字段，零成本）

每个 `agent/pre-step` 增量扫描 session 事件，找 `assistant/message` 的 `usage`：

- `usage.cacheReadTokens > 0`（DeepSeek `prompt_cache_hit_tokens` / OpenAI 兼容 `cached_tokens`）→ 命中一次，**锁定 `supported`**。
- 字段缺失且 `usage.inputTokens >= minInputTokens` → 计一次「实质 miss」（provider 在未命中时省略 0 值字段，字段缺失同样代表未命中）。
- **同一会话内**连续 `samplesToDecide` 次实质 miss → `unsupported`（`missStreak` 会话内累计、换会话重置——新会话首轮本就不命中前缀，跨会话累计会把单轮会话用户误判成无缓存）。

状态机：`unknown → supported | unsupported`，结论写入 `~/.dsh/cache-sense.json` **跨会话复用**（模型缓存能力稳定，且会话首轮就需要结论）。

## 联动

`agents-rules` 每步注入前读 `cache-sense.json`：

| cache-sense 状态 | agents-rules 行为 |
|---|---|
| `supported` | 照常注入（前缀免费） |
| `unsupported` | **跳过注入**（省每轮重发 14KB） |
| `unknown`（未采样够/字段永久缺失） | 照常注入（维持现状，不做激进改动） |

## 配置（cordis.patch.yml 里）

| 键 | 默认 | 含义 |
|---|---|---|
| `stateFile` | `~/.dsh/cache-sense.json` | 结论持久化文件 |
| `samplesToDecide` | `3` | 连续多少次实质 miss 才判 `unsupported`（避免首轮无前缀就误判） |
| `minInputTokens` | `512` | 低于此 token 的请求不计 miss（心跳/空转不误伤） |
| `debugFile` | 空 | 可选诊断日志；填 `~/.dsh/cache-sense.log` 后状态翻转会落一行 |

`agents-rules` 侧新增 `autoDisable: true`（默认），显式 `false` 可强制始终注入。

## 验证

```bash
# 1) 离线自测（不需要 DSH）
node plugins/cache-sense/selftest.mjs

# 2) 配置校验（如仓库有此脚本）
bash verify.sh

# 3) 重启 DSH 后：几次请求后结论落盘
cat ~/.dsh/cache-sense.json   # 期待 {"status":"supported",...} 或 "unsupported"
```

## 诚实边界

1. **只联动 agents-rules 注入**。skill 目录长度、compression 阈值是 DSH 内建 preset 配置（`preset-lean` 块），宿主插件运行时改不了，`unsupported` 时这两项仍需手动在 `cordis.patch.yml` 里调。
2. **单次 miss 不能直接判无缓存**——有缓存但本次恰好没命中也表现为 miss，故用「连续 N 次实质 miss」降误判。
3. **字段永久缺失**（provider 不上报 cache 字段）会停在 `unknown`，此时维持现状，不自动禁注入。

## 回滚

1. 删掉 `cordis.patch.yml` 里的 `- id: cache-sense` 整块；
2. 删掉 `agents-rules` config 里的 `autoDisable: true` 行；
3. 删掉 `~/.dsh/cache-sense.json`（可选）。
