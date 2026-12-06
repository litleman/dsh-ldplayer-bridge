> ⚠️ 历史文档（2026-12-06 前）：描述的阶段/拒绝/重开语义已过时，现态以 docs/lifecycle-authoritative.md 为准。

# v15 授权凭证生命周期（close / open 的原子性与证据链）

> 目的：回答上一轮评审的 P0——CAS 边界、journal 可信性、自动重开的授权生命周期。本文是**设计契约**，实现与测试按此对齐。

## 1. 统一凭证模型（只有一种状态机）

```
issued ──consume──▶ consumed
   │                   │
   ├──expire──▶ expired│
   └──revoke──▶ revoked┘
```

一张凭证（ticket）就是一个对象，所有开关动作都只认它，不再有「nonce + token + receipt 三套各管一摊」：

| 字段 | 含义 |
| --- | --- |
| `id` | 随机 16 字节 hex，一次有效 |
| `kind` | `plan-go` / `review-go` / `reopen` |
| `session` | 会话 id（跨会话一律拒绝） |
| `planId` / `phase` | 该凭证对应的计划与阶段 |
| `generation` / `revision` | 签发时的会话代际与状态版本（CAS 用 revision） |
| `expiresAt` | `plan-go`/`review-go` 15 分钟；`reopen` 24 小时 |
| `state` | issued / consumed / expired / revoked |

**关闭**消费 `plan-go`/`review-go`；**打开**消费 `reopen`。`reopen` 由关闭动作在同一次提交里签发，不允许调用方自带。

## 2. CAS 边界（回答 P0-1）

`commit(state, mutate)` 是唯一写入通道：

1. 深拷贝当前状态为 `before`（含 journal、grant、ticket 表）。
2. `mutate(draft)` 只改 draft；任何校验失败直接抛 `GateError(code)`，不落盘。
3. 校验 `draft.revision === state.revision`，否则 `state-changed`（并发方失败）。
4. `state.revision += 1`，整对象替换内存状态。
5. 立即 `persist(state)`；**持久化失败则回滚到 `before`** 并返回 `persist-failed`（fail-closed：内存不前进，磁盘也没写成功）。
6. 返回 `{ok:true, revision}`。

因此「token 已消费但开关没关」不可能出现：消费与开关位在同一个 draft 里改，且以同一次 revision 提交。
`reviewLocked` 里 plan GO / review GO 的关闭各调用一次 `commit`，不嵌套。

## 3. journal 可信链（回答 P0-2）

- journal 只由插件内部的 `appendJournal(state, entry)` 写入，入口只接受 `{stepId, tool, argsDigest, ok}`，`session`/`seq`/`prevHash`/`hash` 由插件补。
- `hash = sha256(prevHash + seq + stepId + tool + argsDigest + ok)`，`prevHash` 取上一条的 hash，第一条为 `genesis`。
- `openGate` 校验：①条数一致；②逐条 `seq` 连续、`hash` 重算一致、`prevHash` 串得上；③每条 `session` 等于当前会话；④`planId` 等于当前计划；⑤阶段证据：存在至少一条 `ok:true` 的写操作。
- 任一条不满足 → `journal-tampered`（不是 `journal-mismatch`，便于区分「调用方报错数」与「日志被改」）。
- 调用方传的 `journalCount` 降级为「索引提示」：与真实条数不符直接拒绝，但即使相符也仍要过上面的哈希链。

## 4. 自动重开的授权（回答 P0-3）

- 关闭时签发 `reopen` 凭证，`kind:'reopen'`，绑定 `planId + generation + revision`，24 小时过期。
- 打开分两种身份：
  - `actor:'user'`（GUI `/toggle`）：不需要 reopen 凭证，但**必须**带浏览器 nonce（现有 `nonceIssue`），并写入审计。
  - `actor:'assistant'`：必须提供 `reopen.id`，且 `mode==='auto'`、`userConfirmedAt` 存在、未过期、未被消费。
- `review GO` 之后的新一轮计划需要**新的** `plan-go` 凭证；旧凭证在 review GO 时置 `consumed`，不可复用。
- `reviewDue` 只在 reopen 提交成功之后写；写入失败则整个提交回滚（开关不会半开）。
- 读取今日状态失败 / 字段缺失 / 过期 → `state-unavailable`，一律 fail-closed（不打开）。

## 5. 与现有代码的对应

| 位置 | 现状 | 改造 |
| --- | --- | --- |
| `gate.js:64` `closeAfterGo` | 直接改 state | 改为构造 ticket + 调 `commit` |
| `gate.js:134` `openGate` | 信任传入 journalCount | 改哈希链校验 + reopen 凭证 |
| `gate.js:212` `setGateMode` | 已有 userConfirmed | 增加 `userConfirmedAt` 时间戳 |
| `index.js:1560/1592` | 两处 closeAfterGo | 保持调用点，内部换成 commit |
| `index.js:2041` | delivering 白名单先于 `!enabled` | 保持；advisor_gate 单列集合 |

## 6. 测试清单（每条都能击穿一种错误实现）

| 测试 | 击穿的错误实现 |
| --- | --- |
| 并发两个 GO，只有一个成功，另一个 `state-changed` | check-then-write |
| 重复消费同一 ticket → `ticket-consumed` | 无一次性校验 |
| 过期 ticket → `ticket-expired` | 无 TTL |
| 篡改 journal 条数/顺序/hash → `journal-tampered` | 只比条数 |
| 跨会话 ticket → `session-mismatch` | 不绑会话 |
| 自动重开无 reopen 凭证 → `no-reopen-ticket` | 继承 plan GO 授权 |
| 持久化失败 → 状态回滚且 `persist-failed` | 内存前进、磁盘没写 |
| `advisor_gate` 在 delivering 阶段不能写业务文件 | 把开关例外当写权限例外 |
