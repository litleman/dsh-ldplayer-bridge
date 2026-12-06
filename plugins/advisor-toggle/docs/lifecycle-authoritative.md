# 生命周期权威说明（现态）

> **本文件是 advisor-toggle 阶段 / 拒绝 / 开关 / 许可 / journal / 交付语义的唯一权威说明。本文件与其它文档（README.md、docs/ 下任何 .md、任何「设计契约」）冲突时，以本文件为准；本文件与代码冲突时，以代码为准。**
>
> 依据快照：2026-12-06 21:05 读到的 `index.js`（最后修改 21:01:19）、`rules.js`（20:57:45）、`gate.js`（16:15:05）、`config.js`、`test/`。代码正在被并行改动，行号可能漂移；每个条目同时写出函数/常量/字段名，行号对不上时请按名字定位。凡本文与代码不一致，一律**以代码为准**。

---

## 1. 阶段集合

### 1.1 真实的 `phase` 取值只有四个

| 阶段 | 何时进入 | 依据 |
| --- | --- | --- |
| `idle` | 会话状态初值 | `index.js:225`（`stateOf()` 里 `phase: 'idle'`，函数起于 `index.js:171`） |
| `executing` | `advisor_plan` 拿到 GO、签发 permit 后 | `index.js:1570`（`state.phase = 'executing'`，同处清 `paused` `index.js:1571`、清 journal `index.js:1572`） |
| `revising` | `advisor_review` 回 HOLD / NO-GO，**且本会话已有 grant** | `index.js:1628-1629` |
| `delivering` | `advisor_review` 回 GO（同时作废 grant） | `index.js:1607`（grant 置空 `index.js:1603`） |

`paused` **不是** phase 的取值，而是独立布尔 `state.paused`（初值 `index.js:227`），在判定里优先于 phase：`rules.js:307` `if (state.paused) return deny('paused', …)`。代码里的置位点：续期被顾问否决时 `state.phase = 'paused'`（`index.js:876`）；plan 的 HOLD / NO-GO **不会**置 `paused`（`index.js:1622-1641` 里没有 paused 赋值）。注意 `index.js:871` 的 `state.phase = 'executing'` 是**续期 GO** 回到执行阶段，不是暂停。

**`planning` / `executing-invalid` 不是生命周期阶段**：它们只出现在 `/isolation` 审计探针的状态表里（`index.js:968` `AUDIT_STATES`、`index.js:1119` 探针构造器），真实会话永远不会进入。`routes.js:143` 的 `?state=` 参数同理，是探针入参，不是阶段。

### 1.2 哪些阶段会被门禁检查

- 受检阶段只有 **`executing` 和 `revising`**：`rules.js:309` `if (state.phase !== 'executing' && state.phase !== 'revising') return deny('phase-not-executing')`。开关打开时**每个非交付阶段都要判**（不再按 idle/paused 豁免，见 `index.js:2195-2198` 的注释与实现）。
- `delivering` 走另一条独立分支（交付白名单，见第 7 节），在 `!enabled` 判定**之前**，所以 GO 自动关开关之后交付纪律不会跟着失效（`index.js:2150-2167`）。
- `idle` 不是"免检"，而是"检查后必然不通过"：没有 permit 时写操作得到 `plan-mismatch`，阶段本身得到 `phase-not-executing`。

### 1.3 P0（2026-12-06）之后：HOLD 不再擅自改阶段

`index.js:1622-1641` 的实际行为：

- `phase === 'review' && state.grant` → `state.phase = 'revising'`（`index.js:1628-1629`），并把 `grant.purpose = 'repair'`（`index.js:1637-1640`）。
- `phase === 'review' && !state.grant` → **保持原阶段不动**，只置 `state.revisingHint = true`（`index.js:1630-1636`）。`revisingHint` 只写不读、不参与任何判定，也不在 `stateView` 里暴露（`STATE_VIEW_FIELDS` 见 `index.js:1761-1765`）；它的唯一用途是提示"改法应回到 `advisor_plan`"。

即：**刚做完 P0、评审 HOLD 时，只有已有许可才进 revising；没有许可时阶段保持原样并置 revisingHint。**

### 1.4 送审冻结（P1/R7）：评审在飞时写被冻结，阶段不变

- `review()` 在会话队列内设 `state.grantFrozen = { at, planId, id }`（`index.js:780-782`），`finally` 里无条件解冻（`index.js:802-803`）。
- 门禁据此拒绝写：`rules.js:314-317` → `deny('permit-frozen', { why: 'review-in-flight' })`；超过 10 分钟仍未解冻视为陈旧，不再拦（`rules.js:316`）。
- 只影响施工档；只读、记账、诊断/测试不受影响（`rules.js:243` 的 `phase-not-executing` 文案与 `rules.js:251` 的 `permit-frozen` 文案都写明这一点）。

---

## 2. 动作分四档

分档只有一份表：`classifyTool(name)` `index.js:1695-1701` 返回 `read` / `record` / `exec` / `write`（未知工具按 `write` 失败关闭）；规则层直接用这一份（`rules.js:290-296`），不再维护第二份名单。

| 档 | 判定依据 | 免许可 | 写 journal | 占额度 |
| --- | --- | --- | --- | --- |
| 只读 `read` | `READ_ONLY` 精确名单 `index.js:1722-1745` | 是（一直如此） | 否 | 否 |
| 记账 `record` | `RECORD_TOOLS = new Set(['memory','dtodo','todo_write'])` `index.js:1689` | 是 | 否 | 否 |
| 诊断与测试 `exec`(free) | `SHELL_TOOLS` 且 `classifyFreeShell(cmd).free === true`（`rules.js:299-303`；分档函数 `rules.js:190-235`） | 是（P0 新增） | 否（`index.js:2263`） | 否 |
| 施工 `write` / `exec`(非 free) | 走路径与 shell 形态授权 | 否 | 是（`index.js:2264-2269`） | 是 |

代码里的对应位置：

- 前置短路：`index.js:2144` `if (isReadOnly(name) || RECORD_TOOLS.has(name)) return next()`（`isReadOnly` `index.js:1755-1757`）。
- 免许可判定的顺序在阶段/许可之前：`rules.js:295-296`（read/record）与 `rules.js:297-303`（free shell，注释写明"必须排在阶段/许可判定之前，诊断被当作施工拦正是 12-06 死锁的直接原因"）。
- journal 只在非免许可档写：`index.js:2263` `if (decision.why !== 'read-only-shell' && decision.why !== 'free-shell')`。
- 审计画像用 `isFreeActionTool(name, params)` `index.js:1707-1717`（同一工具要看参数：`pwsh 'git status'` 是免许可、`git commit` 不是）。

**一处必须照代码写的不对称**：开关关闭时，`executing` / `revising` 阶段里"凡非只读、非记账工具"都记一条 journal（`purpose: 'advisory-autoclosed'`，`index.js:2176-2189`），**不区分免许可档**；而开关打开时同一命令不记（`index.js:2263`）。也就是说关着开关时 `git status` 也会写 journal，开着时不会。这是以代码为准的现态，不是笔误；`advisor_gate` 在关态下被排除在记账之外（`index.js:2176` 的 `!GATE_STATE_TOOLS.has(name)`，2026-12-06 修的控制面死锁）。

`classifyFreeShell` 放行的命令形态（`rules.js:190-235`，危险构造黑名单 `rules.js:64`）：`git` 只读子命令（status/diff/log/show/rev-parse/ls-files/grep/check-ignore/merge-base）、`node --test|--check`、`npm|pnpm test|run`、`npx`、`python|py -m`、`tsc`、`eslint`。`node --test` 的绝对路径目标必须落在工作区内。调试/测试档只按命令形态与参数判定，**不做隔离**。

---

## 3. 拒绝原因词清单与 remedy

`DENY_TEXT` 在 `rules.js:238-252`，`REMEDY` 在 `rules.js:256-269`，构造器 `deny(reason, extra)` 在 `rules.js:271-280`，返回 `{ allow: false, reason, why, message, remedy, ...extra }`。**deny 现在带结构化 `remedy`**（P0）。

| reason | 文案要点 | remedy |
| --- | --- | --- |
| `disabled` | 顾问开关没有打开 | （无） |
| `unknown-session` | 识别不出当前会话，无法确认授权 | `ask-user` |
| `paused` | 上一轮评审未通过，改完方案后重新 `advisor_plan` | `plan` |
| `shell-policy` | 命令不符合受限形态策略；形态策略不限制副作用 | `read-only` |
| `phase-not-executing` | 当前阶段没有执行授权；只读取证、记账、只读诊断命令与跑测试现在就能用 | `plan` |
| `plan-mismatch` | 授权不属于当前计划（或计划号缺失），写明免许可档可用、要写就声明 `allowed_paths`/`allow_shell` 或关开关 | `plan` |
| `version-mismatch` | 版本不可信（git 不可用或摘要对不上），不许复用旧授权 | `plan` |
| `grant-expired` | 本批授权已过期或期限字段不可信 | `plan` |
| `quota-exhausted` | 额度/续期次数用完，需 `advisor_renew` 或重新 `advisor_plan` | `renew` |
| `tool-snapshot-mismatch` | 工具集变化，上一批授权作废 | `plan` |
| `path-not-allowed` | 目标路径不在本批 `allowedPaths` 内 | `declare-path` |
| `shell-not-declared` | 命令类工具没声明 `allow_shell=true`；只读诊断与跑测试不在此列 | `declare-exec` |
| `permit-frozen` | 这一轮评审还在进行，许可临时冻结，写入暂缓；等结论回来即可继续 | `wait` |

三条必须照代码写的边界：

1. **`remedy` 到不了宿主**：`tools/pre-execute` 的拒绝回执只有 `reason` 文案——`index.js:2243` `return { kind: 'deny', reason: decision.message || … }`。结构化 `remedy` 目前只在插件内部与测试里可见（测试断言见 `test/free-actions.test.mjs`）。以代码为准。
2. **`path-not-allowed` 与 `shell-not-declared` 的文案仍带「（v12 仅提示，不拦截）」前缀**（`rules.js:249-250`）。这句与现行为不符：除了 `path-not-allowed / why=none-declared` 这一种会降级为记录放行（`index.js:2227-2240`），其余仍然硬拒。以代码为准。
3. **额度/期限"还能续期"时不是 deny**：返回 `{ allow: false, why: 'needs-renewal', message: …剩余续期次数… }`（`rules.js:344-354` 额度、`rules.js:401-412` 闲置超时；无法续期才 `deny('quota-exhausted')`，`rules.js:415`）。这类回执同样经 `index.js:2243` 变成一条 deny 文案。

---

## 4. 开关语义

这里的开关是**会话内开关** `state.enabled`（初值 `false`，`index.js:175`），不是 profile 里插件的启用状态。

| 状态 | 语义 | 依据 |
| --- | --- | --- |
| 关 | **全放**：除交付白名单外不再拦任何工具 | `rules.js:289` `if (!state || !state.enabled) return { allow: true, why: 'off' }`；`index.js:2168-2191` 只（在 executing/revising 记 journal 后）`next()` |
| 开 | 检查：每个非交付阶段都过 `gateDecision` | `index.js:2193` 重算版本 → `index.js:2200` 审计就绪护栏 → `index.js:2206` 会话归属 → `index.js:2221` `gateDecision` → `index.js:2243` 拒绝 / `index.js:2263` 放行记 journal；判定体 `rules.js:288`（`evaluateDecision`） |
| 拿到 GO | 自动关闭 | `gate.js:66-108` `closeAfterGo`，调用点 plan `index.js:1580`、review `index.js:1612`，开关 `DEFAULTS.autoCloseOnGo`（`index.js:64`） |

**"关 = 全放"的理由（用户裁决）**：关闭开关的前提是顾问已经给出明确计划并同意执行，执行期由计划本身约束，不再每一步拦截。**但"全放"不是无纪律**：交付阶段的只读白名单在 `!enabled` 之前判定（`index.js:2150-2167`），关着开关也不能在 `delivering` 阶段写业务文件。

### 4.1 自动关闭的前置条件（`closeAfterGo`，`gate.js:66-108`）

`enabled === true` → `verdict === 'GO'` → 按阶段分支：

- `phase='plan'`：必须有 grant 且 `grant.planId === state.activePlanId`，且 `state.phase === 'executing'`（否则 `no-permit` / `plan-mismatch` / `phase-mismatch`）。
- `phase='review'`：`state.phase === 'delivering'`（否则 `phase-mismatch`）。

成功后：`enabled=false`、`generation += 1`、`stateVersion += 1`、`reviewDue=false`，并写回执 `gateReceipt{ by: 'go-autoclose', reason: 'plan-go' | 'review-go', phase, planId, at, generation, journalAtClose }`（`gate.js:93-107`）。

### 4.2 重开条件（`openGate`，`gate.js:136-211`）

按顺序全部满足才放行，否则返回 `ok:false + code`，状态一点不动：

1. 当前不是开着的（否则 `already-on`）；
2. 有闭开关回执（`no-receipt`）；
3. `receipt.by === 'go-autoclose'`（人工关闭、故障保护退出的回执不满足，`not-auto-closed`）；
4. `receipt.generation === state.generation`（关闭之后状态又变过就 `state-changed`）；
5. `done === true`（`not-done`）；
6. `journalCount` **必须显式传**且等于当前 `journal.length`（省略即 `journal-missing`，不等即 `journal-mismatch`；v15 审核修正删掉了"省略等于当前条数"的形同虚设）；
7. `journal.length >= 1`（`no-execution-evidence`）；
8. `gateMode(state) === 'auto'`（否则 `manual-mode`）。

成功时：`enabled=true`、`generation += 1`、`stateVersion += 1`、`gateReceipt = null`、写 `lastReopen{by,reason,phase,planId,at}`，并在 `phase` 为 `executing` / `revising` 时置 `reviewDue = true`（`gate.js:190-203`）——提醒助手立刻送审。

### 4.3 `auto` 只能由用户在胶囊上勾选（v15.1）

- `setGateMode(state, 'auto')` 在 `viaGui !== true` 时返回 `needs-user-confirmation`（`gate.js:243-249`）；助手工具、`scripts/gate.mjs`、HTTP 都拿不到 `viaGui`，唯一通道是浏览器胶囊的 `POST /gate/mode`；勾选证据写 `userConfirmedAt{at,mode,viaGui,source,generation}`（`gate.js:252-255`）。
- 切回 `manual` 不需要确认（收紧是安全方向，`gate.js:250-251`）。
- `actor === 'user'` 可以绕过 manual 的后门已在 v15 审核中删除（`gate.js:179-188`）。
- 等待人工打开时默认就是 `manual`（`state.autoMode` 初值 `index.js:200`）。

### 4.4 送审时的自动重开（`autoReopen`，`gate.js:217-231`）

送审入口发现开关还关着时，若模式是 `auto`、回执是 GO 自动关，就直接用**当前** journal 条数调 `openGate` 重开（`journalCount` 由函数内部取，调用方拿不到也不会传旧数字），成功返回 `code:'reopened'`。

---

## 5. 授权（permit / grant）的字段、额度、期限与续期

签发器 `makeGrant({ state, version, planId, round })` `index.js:1317-1357`；签发点 plan GO `index.js:1562`，随后补 `sessionId`（`index.js:1565`）与 `instanceId`（`index.js:1566`）。

### 5.1 字段（全部按代码）

`id`（`randomId(8)`）、`planId`、`version`、`digest`（sha256 64 位）、`toolSnapshotDigest`、`at`、`expiresAt`（`at + grantTtlMs`）、`maxOps`、`used`、`round`、`totalOpsLimit`、`totalUsed`、`renewalCount`、`maxRenewals`、`totalDeadline`（`at + totalWindowMs`）、`idleTimeout`、`lastActivityAt`、`allowedPaths`、`allowShell`；签发后另挂 `sessionId`、`instanceId`。

签发前置（缺一即抛错、不发许可）：`planId` 非空（`index.js:1320`）、`toolSnapshotDigest` 非空（`index.js:1321-1322`）、`state.toolSnapshotTrusted === true`（`index.js:1324`）、`planPaths` 必须是数组（`index.js:1354`）。

### 5.2 数值（`DEFAULTS`，`index.js:41-83`）

| 项 | 值 | 行 |
| --- | --- | --- |
| `grantTtlMs`（单批有效期／闲置超时） | 30 分钟 | `index.js:69` |
| `maxOpsPerGrant`（单批额度） | 300 | `index.js:70` |
| `maxRenewals`（续期次数上限） | 3 | `index.js:73` |
| `totalOpsPerPlan`（累计额度） | 600 | `index.js:74` |
| `totalWindowMs`（累计期限） | 4 小时 | `index.js:75` |
| `autoCloseOnGo` | `true` | `index.js:64` |
| `onAdvisorUnreachable` | `'block'`（`degrade` 为显式选择） | `index.js:52` |
| `requireClientNonce` | `false` | `index.js:78` |

### 5.3 消费与失效

- 放行时计费：`gateDecision`（`index.js:1910-1938`）只在 `why` 为 `granted` / `granted-drift` 时 `used + 1`、`totalUsed + 1` 并刷新 `lastActivityAt`（`index.js:1927-1929`）；免许可档（`read-only-shell` / `free-shell`）、`record`、`degraded` 都不占额度。
- 拒绝时作废：`version-mismatch` / `grant-expired` / `quota-exhausted` / `tool-snapshot-mismatch` / `plan-mismatch` 会置 `grantExpired` 并作废整张 grant（`index.js:1914-1919`）；唯一例外是 `quota-exhausted` 且 `why === 'needs-renewal'`（保留许可等续期）。授权归属不符在 `index.js:2206-2219`，会话不符直接 `deny`。
- 期限必须是有限正数，且 `totalDeadline >= expiresAt`；否则 `grant-expired`（`rules.js:330-334`）。
- 额度字段必须有限正数；可续期 → `needs-renewal`，不可续期 → `quota-exhausted`（`rules.js:336-354`）。
- 版本漂移仍放行但留痕 `advisor:version-stale`（`index.js:2250-2256`）；工具快照变化 / 版本不可信直接 `deny`（`rules.js:327`）。
- 作废点：review GO（`index.js:1603`）、会话身份缺失（`index.js:1545-1547`）、续期失败（`index.js:871` 一带）。

### 5.4 续期（`renew`，`index.js:811` 起）

- 每次续期向顾问要结论；GO 才顺延：`renewalCount += 1`、`used = 0`、`expiresAt = now + idleTimeout`、`maxOps = min(300, 剩余累计额度)`。
- 累计层**绝不重置**：`totalUsed` 与 `totalDeadline` 不变（`index.js:1340-1346` 的注释即契约）。
- 续期资格用尽（`renewalCount >= maxRenewals`、累计额度 `totalLeft <= 0`、总期限 `deadlineLeft <= 0`）→ **不发消息**：直接作废 grant、记 `state.renewRefused = 'budget'` 并回报（`index.js:828-840`）。顾问回非 GO → `grant = null` + `state.phase = 'paused'`（`index.js:873-877`）。
- 续期 GO → `renewalCount + 1`、`used = 0`、`expiresAt = now + idleTimeout`、`maxOps = min(300, totalLeft)`、`phase = 'executing'`（`index.js:865-872`）。
- `advisor_renew` 的拒绝文案用 `journalAudit(state).count` 报"本批记录了多少条改动"（`index.js:857`，实现 `journalAudit` 在 `index.js:1983`）。

---

## 6. 写入日志（journal）

- **不落盘**：journal 是内存数组 `state.journal`（初值 `index.js:232`），进程重启 / 插件重载即失。全仓没有 journal 落盘代码；落盘的是授权快照 `snapshotGrant`（`index.js:303`）与事件日志。以代码为准。
- **上限 200 条**：`index.js:1978` `if (state.journal.length > 200) state.journal = state.journal.slice(-200)`（超出丢最旧）。
- **计数口径 = 数组长度**：`state.journal.length`，即 `gate.js:28-30` 的 `journalCountOf()`、`stateView.journalCount`，也是 `openGate` 要求调用方显式提供的那个数字。
- **何时清空**：新 plan GO 时 `state.journal = []`（`index.js:1572`）——journal 只描述本计划的改动。
- **写入器**：`journalAppend(state, {toolName, params, versionBefore, versionAfter, purpose})` `index.js:1950-1979`；条目含 `operationId / planId / toolName / targetPaths / params（脱敏，>8000 字符截断并带 paramsSha256、paramsChars、paramsTruncated）/ status / versionBefore / versionAfter(12 位) / purpose / at`，`purpose` 取值 `execute | finalize | advisory | advisory-autoclosed`。
- **定位**：事后取证，不是事前约束；`journalAudit()`（`index.js:1983`）算 `unexplained`（有写入却没有对应记录的路径链）。缺记录按可疑处理。

---

## 7. 交付阶段（`delivering`）允许什么

`delivering` 分支在 `index.js:2150-2167`，白名单是**两处硬编码集合**：

- `DELIVERY_STATE_TOOLS = new Set(['update_goal'])`（`index.js:1752`）
- `GATE_STATE_TOOLS = new Set(['advisor_gate'])`（`index.js:1753`）

其余工具（含 `edit`/`write`/`apply_patch`/`decompress`/`pwsh` 等）必须过 `deliveryTarget(params)`（`index.js:1280-1299`）：

- 目标必须落在 `DELIVERY_ROOTS = ['docs', 'gpt-notes', 'deliverables', 'audit']`（`index.js:1278`）之内；
- 目标必须是**绝对路径**（`index.js:1287` 的 `isAbsolute`），相对路径直接按 `relative-path` 拒绝——注意这与计划声明里用的是**工作区相对路径**口径不同，是最容易被误伤的一条；
- `deliverables` 只允许 `<name>.zip` 两段路径（`index.js:1295`），其它目录根不许多带层级、不许 .zip（`index.js:1296`）；
- 无文件目标的工具一律按 `no-file-target` 拒绝（`index.js:1285`），工作区外/含 `..` 按 `outside` / `bad-segment`（`index.js:1290-1292`），拒绝文案见 `index.js:2158-2161`；
- `delivering` 期不存在写许可（review GO 已把 grant 置空，`index.js:1603`），所以合法写入只由 `deliveryTarget` 单独把关（`index.js:2164-2166`）。

注意 `pwsh` 等命令在交付阶段**一律被拒**（它们没有可判定的文件目标，落到 `no-file-target`）——交付阶段的纪律与开关是否打开无关。

---

## 8. 与其它文档的关系

**本文件与其它文档冲突时以本文件为准；本文件与代码冲突时以代码为准。**

已被本文件取代的历史描述（保留原文只为追溯演化，不要再当现态引用）：

- `docs/v15-ticket-lifecycle.md`：ticket/凭证模型、`commit()` CAS、journal 哈希链、reopen 凭证、`persist-failed` 等**均未实现**，现行实现是 `grant` + `gateReceipt` + 内存 journal + `openGate` 的八条前置。
- `docs/v11.3-soft-gate.md`：`paused` 的进入条件、`revising` 的进入条件、紧急撤销"连续 2 次路径类拒绝 → permit=null + paused"、v12"只提醒不拦截"均已被代码取代。
- `docs/threat-model.md`：其中"permit 携带 `allowedPaths` 是待做项""journal 落盘前崩溃"等描述已过时；威胁模型主体（残余风险、脱敏、nonce）仍然有效。
- `README.md`：「阶段与许可」一节的阶段链与「三态」说法已过时；其"v12（2026-11-24）门禁只做提醒"一节明确描述的是当时行为，保留不改。

---

## 9. P1 之后的订正（2026-12-06 晚，按函数名定位，不依赖行号）

本文件初稿写于 P1 改动进行中，以下三处随后被修正，以函数/常量为准：

1. `DENY_TEXT` 中 `path-not-allowed`、`shell-not-declared`、`paused` 三条文案里的「（v12 仅提示，不拦截）」已删除——它们现在**确实会拦**，旧措辞会让模型以为"被拒了也没关系"。
2. `deny()` 的结构化 `remedy` 现在会随拒绝一起交给宿主：钩子在 `host:tool-blocked` 之后返回 `{kind:'deny', reason, remedy}`。此前只有 `message`，模型看不到"下一步该做什么"。
3. 钩子里 `decision.allow` 之后那段 v12「只记录不拦截」的代码块（不可达）已删除，替换为显式的"判定形状异常 → 失败关闭"分支；`advisory-mode.test.mjs` 里"必须包含 `advisory-not-blocked`"的断言对应的是 `none-declared` 这一条特例，仍然成立。

另外：`classifyTool()`（动作四分类）与 `planPrecheck()`（计划预检）是 P1 新增的公开入口，分别在 `index.js` 与 `__test` 导出；`grantFrozen` 字段只在 `review()` 的 `enqueue` 窗口内存在，退出即置空。
