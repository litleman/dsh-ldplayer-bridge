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

**两个字段含义不同，别混用**：

- `autoMode` 是**当前有效授权**：它决定 `openGate` 放不放行，"现在是不是 auto"只问它。
- `userConfirmedAt` 是**最近一次用户手势的历史记录**：切回 `manual` 不清空（保留"上一次是谁在什么时候勾过"），
  也不构成当前授权；再次勾选 `auto` 才产生新的一条（`at` 变、`generation` 对齐当时的状态）。
  历史记录不能单独作为放行依据——`openGate` 读的是 `autoMode`。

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

### 5.1 四态分类：`scripts/gate-live-open.mjs`

服务端没有 `operationId` 幂等键，客户端**无法证明**某次 `open` 是哪个实例执行的。这个脚本不掩盖这一点，只把一次 `open` 的结果分成四类，各自固定退出码，且**全程只发一次请求**：

| 退出码 | result | 含义 | 判定依据 |
|---|---|---|---|
| `0` | `executed-attributable` | 服务端接受了本次 open | `gate.mjs` 退出 0 且回执 `ok:true` + `code:'opened'` |
| `3` | `not-executed` | 没执行 | 本地预检拒绝（`sent:false`）或服务端明确 `ok:false`（`sent:true`） |
| `4` | `enabled-unattributed` | 已开，但不是本次打开的 | 服务端回 `409 already-on` |
| `5` | `unknown` | 结果未知，**不要重试** | 超时、子进程被信号杀、响应截断、回执不完整 |

```bash
node scripts/gate-live-open.mjs open --url http://127.0.0.1:57194 --session <id> --journal-count 12 --timeout 20000
```

- 「未知」永远不会被解释成「没执行」：超时说明请求可能已达服务端，重试会二次改状态。
- 判断顺序是先 `--dry-run` 预检（同 `gate.mjs` 条件表），预检不过就直接 `exit 3`，一个请求都不发。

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
- **journal 在插件进程内存里**：`sessions = new Map()`（`index.js:169`），`journalAppend` 只 push 进数组
  （`index.js:1854-1883`），插件重载或 DSH 进程重启即丢。它不是持久审计；`logs/` 与 notes 是另一条线索，
  **不是**它的等价副本。
- **journal 条数 ≠ 执行成功**：每条形如 `status:'authorized'`，只说明"本批有被记录的非只读工具调用意图"，
  不说明写入成功，更不说明结果正确；`openGate` 拿它判 `no-execution-evidence`，判的是"发生过"，不是"做对了"。
- **`purpose:'advisory-autoclosed'` 不产生授权**：它只是"开关已被 GO 自动关掉、但执行阶段仍按规定记账"的事实条目，
  既不恢复开关关闭期间的拦截能力（v12 起门禁只记录不拦截），也不能当作后续放行的依据。
- **`journalCount` 是会话累计值，不是本次交付的操作数**：每个非只读工具调用都会 +1，**验证命令自己也会 +1**
  （一次 `pwsh` 跑测试就记一条）。所以 `open --journal-count N` 里的 N 必须在**同一次调用内**读取后立刻使用，
  否则你读到 11、发请求时已经是 12，服务端会以 `journal-mismatch` 拒绝。拿它跟"我改了几个文件"对账是错的。

## 7.1 自动重开（2026-12-06 修复「勾了自动重开却没生效」）

**故障**：用户在胶囊上勾了「执行后自动重开」，但下一轮送审时开关仍是关的，评审在本地就被拒发，
返回「开关已关闭：评审没有发出」，链路根本没碰顾问。原因不是模式没记住，而是**送审入口从不自己重开**——
`auto` 模式过去只是"允许"重开，真正重开要靠调用方（助手）记得先手动 open 一次，漏了就表现为"没生效"。

**现在的行为**：`review()` 在发现开关关着时，先尝试一次**自动重开**（`gate.js` 的 `autoReopen`），条件与 `openGate` 完全一致：

| 条件 | 不满足时 |
| --- | --- |
| 模式是 `auto` | `manual-mode`：保持关闭，提示由人重开 |
| 回执是 GO 自动关（`by: go-autoclose`） | `no-receipt` / `not-auto-closed`：保持关闭 |
| 关闭后状态代次未变 | `state-changed`：保持关闭 |
| 本批确实有被记录的改动（journal ≥ 1） | `no-execution-evidence`：保持关闭 |
| 由插件自己取当前 journal 条数，不需要调用方传 | — |

重开成功后写日志 `advisor:gate-auto-reopened`、记 `lastReopen.auto=true`，然后**继续本次送审**（plan 与 review 都走这条路）。
这条修复把「执行 → 送审」之间的手工步骤去掉了；auto 的开机仍然是用户在胶囊上勾选（`/gate/mode`，助手无权代选）。

**顺带修掉的死锁**：`advisor_gate` 自己原先也在执行阶段记账，于是每次 open 都把 journal 加一，再拿调用方读到的旧数字比对，
`journal-mismatch` 永远成立——手动重开结构性不可能成功。现在控制面工具（`advisor_gate`）不再记账。

## 8. 实测记录（v15.1，2026-12-04）

环境：DSH GUI `http://127.0.0.1:57776`，会话 `session-b9bc949d-dd55-4b2f-82e3-30157820c5d0`；
观测方式是对运行中的插件发真实 HTTP 请求并读回 `/state`（未改任何代码）。时间戳为毫秒 epoch。

| # | 动作（真实回执） | `autoMode` | `userConfirmedAt` |
| --- | --- | --- | --- |
| 1 | 用户在胶囊上勾「执行后自动重开」后 `GET /state` | `auto` | `at=1796366393306, mode=auto, viaGui=true, source=capsule, generation=0` |
| 2 | `POST /gate/mode {mode:manual, confirm:"user"}` → 200 | `manual` | 保持 `at=1796366393306`（历史不清空） |
| 3 | 助手走工具路由 `POST /gate {action:mode, mode:auto, user_confirmed:true}` → **409** | `manual`（未变） | 未变（拒绝时不写假证据） |
| 4 | 胶囊再勾 auto：`POST /gate/mode {mode:auto, confirm:"user"}` → 200 | `auto` | 更新为 `at=1796366509467, generation=1` |
| 5 | 脚本入口 `gate.mjs mode --mode auto` → `{"ok":false,"code":"precondition",…}` **exit 3** | 不变 | 不变 |

由此可以得到的结论（只限本次实测与当前实现，不当作形式化安全证明）：

- 用户手势会写入确认记录，助手工具路由（409）与脚本入口（exit 3）都拿不到这条记录；
- 同一条记录在"手势切换"时变、在"助手尝试"时不变，前后对照成立；
- 切回 `manual` 不洗历史；`auto` 再次勾选才产生新记录，且 `generation` 与当时状态对齐。

没有记录的事（不要从这张表推断）：多标签页并发点击、伪造 `Origin` 的本地进程、以及 `/toggle` 这条不校验条件的人工出口。
