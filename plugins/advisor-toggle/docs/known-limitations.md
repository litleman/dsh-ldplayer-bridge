# 已知限制与未验证项

本文件记录 advisor-toggle 在 2026-11-30 收口时**明确未验证**的行为与被放弃的验证方式，避免后续把「没验过」当成「验过了」。

## 1. keep-grant 未验证（开关关→开后授权是否保留）

**结论：未验证。** 已有的事实只有下面三条，均来自真机：

| 事实 | 证据 |
|---|---|
| 关闭开关只翻转 `enabled`，**不清空** grant（`permit` 仍在内存里） | 探针 OFF 态 `enabled=false` 而 `permit.id=c1a4a6e8d0a9d33b` 仍在 |
| 重新打开时会走 v14 的恢复判定；一旦 `state.version`（`git status` 内容摘要）与签发时不同，就 `grant-restore-refused … why=state-changed` 并清空授权 | `D:\DeepSeekHarness\database\logs\advisor-toggle.log:10160` |
| 也就是说：**在两次操作之间工作区有文件变化 ⇒ 授权必然失效** | 同上；当时是因为新建了一个探针文件 |

**这意味着什么**：`advisor_plan` 拿到的授权，只要在「关开关 → 开开关」之间动过工作区文件，就恢复不了。日常使用不受影响——正常流程是「拿 GO → 连续执行 → 结束」，而不是反复开关。

**要验证它需要什么**：一次「GO 之后零写入」的关→开实验。2026-11-30 尝试过，但每次都在 GO 之后因写探针文件而改变 `state.version`，实验自身破坏了被测前提；顾问评审也陷入「先给证据才批、给证据要执行、执行要授权」的自指循环。故按用户裁决（2026-11-30，选 B）**放弃该验证，转为记录限制**。

## 2. R3 取证仪式已删除

原先按顾问要求搭的 8 步工具链（`r3-prepare` / `r3-verify` / `r3-negate` / `r3-arm` / `_r3-arm` / `.r3` 布防目录 / `_discover` 端口发现 / `_r3-precheck`）已全部删除（提交见 git log）。

删除理由：
1. 它要证明的就是第 1 节的 keep-grant，而这在自指循环里无法产出干净证据；
2. 工具链本身的复杂度（布防 marker、claim、inflight、失败归档、ARM_BROKEN、成对复制回滚）已经超过被测特性的价值，且它自己引入了多个真 bug（`renameSync` 覆盖归档、`existsSync` 盲区、额度 `>` 边界）；
3. 真正有效的证据只需要「三份 `/state` 快照 + 逐字段比较」，不需要八步。

**保留的教训**（已落到本插件其它测试里）：失败关闭、排他创建、状态三态（present/absent/unknown）这些原则本身是对的，只是不该为一次性取证造一套状态机。

## 3. 其它未验证项

- **R4 会话隔离六种用例**：只做了代码级断言（`grant-session-unverified` 在 `gateDecision` 之前、失败关闭三条件），**没有**多会话真机交叉验证。
- **cleanup-diff**：未做。
- **`/toggle` 无调用者认证**：本机任何进程都能调 `/toggle`；这是已知边界，`INSTANCE_ID` 只标识插件进程，不认证调用者。
- **`pwsh` 形态策略的旁路面**：只验证了「裸 `node --test <绝对路径>`」与 `$env:R3_GO='1';` 前缀，未做系统性绕过测试（如 `node --test` 目标文件本身执行任意代码这一事实）。

## 4. 当前可用路径（供参考）

- 一次性执行授权：`advisor_plan` 带 `allow_shell: true` + `allowed_paths`，拿 `VERDICT: GO` 后在该批内执行；批次结束即失效。
- 只读查看状态：`advisor_state` 工具（不需要 shell）。
- `/policy` 只读预演：`GET /api/advisor-toggle/policy?tool=pwsh&command=…`，无授权时返回 `scope:"plan"`（按计划声明预演），有授权时 `scope:"grant"`（权威）。
