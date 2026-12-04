# 开关自动控制（v15，用户 m01652）

> 一句话：**拿到 GO 就自动关开关并开始执行；执行完了，默认等你手动重开，auto 模式下由脚本重开并提醒助手送审。**
> 关闭和打开都必须先满足条件——不满足时脚本拒绝启动，不会"先关了再说""先开了再说"。

## 1. 先说清楚是哪个开关

这里的"顾问开关"是**会话内开关** `advisor_state.enabled`（跟会话走，决定这个会话还要不要走顾问评审），
**不是** profile 里 `advisor-toggle` 插件的启用状态（那是 `plugin_manager` 管的东西，本机制不碰）。

开关关着时评审根本不会发出。v15.1 起回执里直接写「开关已关闭：评审没有发出（不是顾问不可用）」并给出下一步，
不再渲染成「顾问没有返回」——那是 2026-12-04 实测踩到的误报（日志 `advisor:plan-skipped reason=disabled`）。
所以 auto 模式的"打开再送审"是硬约束：先亮开关，评审才真的发生。

## 2. 两个模式

| 模式 | 谁重开开关 | 怎么开 |
| --- | --- | --- |
| `manual`（默认） | 人 | 用户自己把开关打开（界面上点，或让助手用 `advisor_gate action=open`？——不行，manual 下助手调用会被拒） |
| `auto` | 脚本 | `node scripts/gate.mjs open --done --journal-count <N>`，之后助手**下一轮**立即调用 `advisor_review` |

切到 `auto` **只能由用户在界面上亲手勾选**：对话框输入框左侧的胶囊组里，第二个小胶囊
「执行后手动重开 / 执行后自动重开」，点一下就是选择 auto，再点一下切回 manual。
它走浏览器专用的 `POST /api/advisor-toggle/gate/mode`（`confirm: "user"`），服务端会把
`userConfirmedAt: { at, mode, viaGui: true, source: "capsule", generation }` 留在状态里。

**助手与脚本都没有这个入口**（v15.1）：`advisor_gate action=mode mode=auto` 和
`node scripts/gate.mjs mode --mode auto` 一律 `needs-user-confirmation`。v15 只要求调用方传
`user_confirmed=true`，而助手自己就能传——那个参数是自证，已经删掉。

## 3. 完整流程

```
advisor_plan
   └─ 顾问回 GO
        ├─ 插件：makeGrant（执行许可）→ phase=executing
        └─ 插件：closeAfterGo()  ← 自动关开关，写回执 {by:go-autoclose, reason:plan-go, generation}
                   │
                   ▼
            按 GO 的方案执行（此刻开关已关，门禁不再放行写操作之外的追问）
                   │
            执行完成
                   │
        ┌──────────┴───────────┐
        │ manual（默认）        │ auto（用户选过）
        │ 停下，等人手动重开     │ scripts/gate.mjs open --done --journal-count N
        └──────────┬───────────┘        │
                   │                    ├─ openGate() 通过 → enabled=true、清回执、reviewDue=true
                   │                    └─ 助手下一轮：advisor_review 送审
                   ▼
             advisor_review
                   └─ 顾问回 GO → 再关一次开关（reason=review-go），这一批活结束
```

## 4. 条件表（不满足就拒绝，代码与判定都在 `gate.js`）

### 关闭（`closeAfterGo`）

| # | 条件 | 不满足时的 code |
| --- | --- | --- |
| 1 | 开关是开的 | `already-off` |
| 2 | 当前结论是 `GO` | `no-go` |
| 3 | plan 阶段：有执行许可且 `grant.planId === activePlanId` | `no-permit` / `plan-mismatch` |
| 4 | plan 阶段 `phase === 'executing'`；review 阶段 `phase === 'delivering'` | `phase-mismatch` |
| 5 | 阶段只能是 plan / review | `bad-phase` |

成功后：`enabled=false`、`generation+1`、`stateVersion+1`、写回执 `gateReceipt{by,reason,generation,journalAtClose}`。

### 打开（`openGate`，只给 auto 模式用）

| # | 条件 | code |
| --- | --- | --- |
| 1 | 开关当前是关的 | `already-on` |
| 2 | 有回执且 `by === 'go-autoclose'`（人工关掉的不会被自动重开） | `no-receipt` / `not-auto-closed` |
| 3 | `receipt.generation === generation`（关闭后状态没被改过） | `state-changed` |
| 4 | 调用方声明 `done=true` | `not-done` |
| 5 | 必须**显式**给出 `journalCount`，且等于当前写入日志条数（证明执行确实发生过；不传一律拒绝，不允许"省略就等于当前值"） | `journal-missing` / `journal-mismatch` |
| 6 | journal 非空 | `no-execution-evidence` |
| 7 | 模式是 `auto`（manual 由人重开；**没有 `actor=user` 后门**，人工重开走 GUI 的 `/toggle`） | `manual-mode` |

成功后：`enabled=true`、清回执、写 `lastReopen{by,at}`；若 `phase` 还是 `executing`/`revising`，
返回 `reviewDue=true` 与提示 `next: 立刻调用 advisor_review …`。`reviewDue` 会在下一次
`agent/pre-step` 被**消费一次**（追加一条"立刻送审"提醒后清零），不会一直挂着。

### 切模式（`setGateMode`）

| 条件 | code |
| --- | --- |
| 只接受 `manual` / `auto` | `bad-mode` |
| 切 `auto` 必须是 GUI 手势（`viaGui`，只由 `/gate/mode` 传入） | `needs-user-confirmation` |
| `userConfirmedAt` 只在切到 auto 成功时写入（时间/来源/当时代际），助手调不到 | — |

## 5. 受控脚本 `scripts/gate.mjs`

```bash
# 看状态（不会改任何东西）
node scripts/gate.mjs status --url http://127.0.0.1:57194 --session <sessionId>

# 关闭（插件已经自动关过一次，这里是人工补一次或排查用）
node scripts/gate.mjs close --url ... --session ... --reason "手动先关"

# auto 模式下、执行完成后重开
node scripts/gate.mjs open --url ... --session ... --done --journal-count 12

# 切回 manual（收紧方向，不需要用户手势）
node scripts/gate.mjs mode --url ... --session ... --mode manual
# 切 auto：没有这条命令。auto 只能在 DSH 界面的第二个小胶囊上由用户亲手勾选。
```

- 地址：`--url` 或 `DSH_ADVISOR_URL`，**故意没有默认值**——`18765` 是雷电桥的端口，指错了会"看起来成功"地打到另一个服务上。
  脚本会先 `GET /api/advisor-toggle/state`，要求返回 `instanceId` + `enabled`，否则按"地址不是 advisor-toggle"拒绝。
- 退出码：`0` 成功 / `1` 服务器拒绝（条件不满足）/ `2` 用法或地址错误 / `3` 本地预检拒绝（**请求根本没发出去**）。
- `--dry-run` 只做本地预检不发请求；`--json` 打印原始回执。
- 本地预检与服务器端用**同一张条件表**（服务器是最终裁决者）：脚本拒绝时不会有任何副作用。

## 6. 工具入口：`advisor_gate`

```jsonc
{ "action": "status" }                                  // 看 { enabled, mode, receipt, journalCount, reviewDue }
{ "action": "close", "reason": "…" }                     // 人工关闭（会写 by:manual 的回执）
{ "action": "open", "done": true, "journal_count": 12 }  // auto 模式重开
{ "action": "mode", "mode": "manual" }                   // 只能切回 manual；auto 只有 GUI 能设
```

`advisor_plan` / `advisor_review` 的回执里也带 `gate` 字段（`enabled/mode/receipt/reviewDue/journalCount`），
拿到 GO 时不必再调 `advisor_state` 就能看见"开关已经关了"。

## 7. 边界与已知限制

- **只影响当前会话**：`enabled` 是每会话状态，别的会话的开关不受影响。
- **人工关闭不会被自动重开**：回执 `by` 不是 `go-autoclose` 的一律 `not-auto-closed`，避免"我把开关关了，插件偷偷又给我打开"。
- **auto 模式不替你送审**：脚本只负责打开开关 + 置 `reviewDue`，评审正文必须由助手在下一轮用 `advisor_review` 发起（脚本编不出评审结论）。
- **没有守护进程**：没人轮询、没人定时重开；所有动作都由「GO」「执行完成」「用户点一下」这三个事件触发。
- **关掉 auto 就是关掉自动重开**：`advisor_gate action=mode mode=manual` 不需要确认（回到默认态）。
- **执行期间没有送审提醒**：开关关着时 `agent/pre-step` 的「还没对当前版本做交付验收」提醒不会出现（`enabled` 为假时它整体静默）。
  auto 模式的 `reviewDue` 提示来自 `gate` 回执、脚本输出，以及在开关重开后由 `agent/pre-step` 消费一次。
- **交付阶段的只读纪律与开关解耦**：GO 自动关开关之后 `enabled` 是 false，但 `phase === 'delivering'` 的
  写入白名单照样生效（`pre-execute` 先判交付阶段、再判开关）。否则"自动关开关"会顺手放开交付阶段的写入，
  这是审核时修掉的真实回归。例外：`advisor_gate` 本身不写文件，交付阶段放行（auto 模式要能在这一阶段重开开关）。
- **开关的开关只有两个可信来源**：GUI 的 `/toggle`（真用户手势）与 `advisor_gate`/`gate.mjs`（条件校验）；
  `actor` 字段只用于回执留痕，不参与"算不算人工"的判定。
- **`/toggle` 不做条件校验**：它被设计成人工出口，只做 nonce 校验；这与 `/override` 一样属于"低成本伪造可挡、
  现场身份不可证"的已知边界（见设计文档第 12 节），不要把它当安全边界。
