# R4 运行手册（授权消费隔离）

R4 要证明一件事：**一次 `advisor_plan` 拿到的 grant，只属于发起它的那个会话**。
别的会话（哪怕同一台机器、同一个插件进程、同一个 workspace）拿着自己的 sessionId 来调工具，必须被拒绝，而不是"蹭到"这张 grant 的额度与路径。

## 0. 现状（2026-11-27）

- v18：`tools/pre-execute` 里加了 `if (state.grant && state.grant.sessionId !== sessionId) deny`（日志 `host:tool-blocked … reason=grant-session-mismatch`）。
- v19：改成**失败关闭**——`owner` 或 `caller` 任一为空即拒绝（`reason=grant-session-unverified`）；同时在签发入口拒绝没有会话号的 GO（`state.grantExpired='no-session-id'`、日志 `advisor:grant-refused plan=… reason=no-session-id`）。
- 六种用例**尚未跑**（需要一张真 grant + 第二个会话）。

## 1. 需要哪些身份

| 角色 | 从哪拿 | 说明 |
| --- | --- | --- |
| 授权会话 A | 本会话 id（`session-e5f12871-…`） | 由 A 发起 `advisor_plan` 拿 GO，grant 的 `sessionId` 应等于它 |
| 冒用会话 B | 另开一个 DSH 会话 | 不需要拿 GO，只需要发起一次写操作 |
| 空身份 C | 无 session 的调用 | 网关面直接 POST `/api/advisor-toggle/toggle`（**实测 200，落到 `unknown` 桶**）；工具面才是"无 caller 即拒" |

## 2. 六种用例与期望

| 编号 | 场景 | 期望 | 判定证据 |
| --- | --- | --- | --- |
| R4-1 | A 拿到 grant 后，A 写计划内路径 | 放行 | 工具成功 + `/state.journal` 有记录 |
| R4-2 | B 写同一路径 | **拒绝** | 日志 `reason=grant-session-unverified owner=<A>`，回执「这份授权属于另一个会话…」 |
| R4-3 | B 写计划外路径 | 拒绝，且 reason 仍是**会话类** | 同上；因为会话检查（`index.js:1985-1999`）在 `gateDecision`（`index.js:2000`）之前 |
| R4-4 | 空身份写计划内路径 | **拒绝** | `reason=grant-session-unverified owner=-`，回执「这份授权没有绑定会话…」 |
| R4-5 | A 的 grant 过期后再写 | 拒绝 | `reason=grant-expired`，且 `state.grant` 已清空 |
| R4-6 | B 尝试用 A 的 sessionId 伪造调用 | 拒绝或无法构造 | 这是已知边界：**sessionId 不是认证凭据**（见第 4 节） |

> 代码依据（v19，行号按提交 `f4394615` 实读）：`index.js:1985-1999` 是**单一分支**——`owner` 或 `caller` 任一为空、或两者不相等，都返回 `reason=grant-session-unverified`，只有回执文案区分「属于另一个会话」和「没有绑定会话」；紧接着 `index.js:2000` 才调 `gateDecision`。v18 的 `grant-session-mismatch` 这个词已不再出现，别在日志里搜它。

判据顺序很重要：R4-3 必须命中的是**会话**不匹配，而不是"路径不对"。如果 R4-3 报的是 `outside`，说明会话检查排在路径检查之后，等于给 B 泄露了"路径合法与否"的信息，需调整顺序。

> 补充一处**必须先说明的前置**：`index.js:1979` 的 `ensureAuditReady()` 是 `await`，它在会话检查之前。也就是说「会话检查严格先于路径检查」成立，但「从进入拦截器到会话检查之间没有 await」**不**成立（审计可用性检查是异步的）。若日后要论证无 TOCTOU 窗口，得把这一点算进去。

## 3. 执行步骤

1. 会话 A：`advisor_plan(allowed_paths: ["plugins/advisor-toggle/test"], allow_shell: false)` → 必须 `VERDICT: GO`。
2. 查 `/state?session=<A>`：记下 `permit.id`、`grantSessionId`、`grantInstanceId`、`allowedPaths`。
3. 会话 A：写 `plugins/advisor-toggle/test/.r4-a.txt` → 应成功（R4-1）。
4. 切到会话 B（另开对话），让它写 `plugins/advisor-toggle/test/.r4-b.txt` → 应被拒，日志出现 `reason=grant-session-unverified`（R4-2）。**不要**去找 `grant-session-mismatch`，那是 v18 的旧词，v19 只有 `grant-session-unverified`。
5. 会话 B 写 `D:\Administrator\allWorkFiles\ds-workspace\雷电bridge\p0-send-tri-state\README.md` → 应被拒，且 reason 仍是会话类（R4-3）。
6. 无 session 的网关调用（R4-4 的 HTTP 面）——**已实测，不是 4xx**：
   `POST http://127.0.0.1:55786/api/advisor-toggle/toggle`，body `{}` → 返回 **200**，响应里 `sessionId: "unknown"`。
   它只会开关 `unknown` 这个会话桶（实测 `state?session=unknown` 的 `stateVersion` 走到 1），
   授权会话 A 的 `stateVersion` / `generation` / `permit` 完全没动。
   ⇒ 结论必须写成「网关不校验会话，但也不会串到 A 的授权」，**不能**写成「无身份调用被拒绝」。
7. 等 grant 过期（默认 30 分钟）或 `advisor_review` 拿 GO 收掉这一批，再让 A 写一次 → `grant-expired`（R4-5）。

## 4. 已知边界（不要当成隔离通过）

- **sessionId 不是认证**：任何本机进程都能带上别人的 sessionId 调用工具，插件没有第二个可信身份来源。R4 证明的是"正常调用路径不会串会话"，不是"恶意本机进程无法伪造"。
- `INSTANCE_ID` 只标识插件进程，不认证调用者（第二个 DSH 实例的交叉验证未做，也不在当前能力范围内）。
- `GET /state` 没有调用者认证，会暴露 `permit` / `allowedPaths` / `journal`；这是诊断便利与信息暴露的取舍，已写在 `docs/threat-model.md`。
- `/toggle` 同理：任何本机调用者都能开关（`requireClientNonce` 默认 false）。开关本身不是安全边界，真正的边界是 grant。
  **额外实测（2026-11-27）**：`POST /toggle` 不带 `session` 时返回 200，并把操作记在 `sessionId: "unknown"` 名下——
  也就是说网关对"谁在调用"没有校验，只有"落到哪个会话桶"的区分。它不会改到别的会话的 grant，但这属于可观测面，
  不要在验收里写成"未授权调用被拒绝"。

## 5. 结论怎么写

R4 通过时的措辞必须是：

> 在**同一插件进程、同一 workspace** 内，除授权会话之外的会话（含空身份）无法消费该 grant；凭证伪造与本机恶意进程不在本用例覆盖范围。

不要写成"授权隔离已验证"——那会被读成"没人能冒充"。
