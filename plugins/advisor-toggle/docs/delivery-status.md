# 交付状态（2026-11-30 收口）

只写可核对的事实与边界。"已验证"必须附输出，"没跑"一律写没跑。

## 1. 当前提交

`git log --oneline -6`（仓库根 `D:\Administrator\allWorkFiles\ds-workspace`，分支 `v11-wip` → 远端 `master`）。最近几次与本插件相关：

```
(feature)  advisor: 收口——删除 R3 取证仪式，补 known-limitations，测试 244/244/0/0
8bccd4de  chore(advisor-toggle): 删除 S1 前备份与一次性抽取工具，改为 3 条路由结构不变量测试
7a00bceb  advisor: 修复 R3 额度边界（used==maxOps 必须拒绝）+ S1 集成用例
06719bcd  advisor: 新增只读工具 advisor_state，/policy 支持 scope=plan 预演
26d26c18  advisor: R3 流程离线自检（桩 /state + 真跑 r3-prepare），310/306/0/4
```

## 2. 结构（S1–S3 拆分后的现状）

| 文件 | 职责 |
| --- | --- |
| `index.js` | 状态机、门禁拦截器、grant 生命周期、`apply()`（约 30 行，只做装配） |
| `routes.js` | `/api/advisor-toggle` 全部 HTTP 路由（`/state`、`/policy`、`/toggle`、`/override`） |
| `rules.js` | `shellPolicy()` 形态策略、`evaluateDecision()`、证据读取（`collectGrantEvidence`） |
| `tools.js` | 五个 `advisor_*` 工具定义 |
| `client.js` | 胶囊 UI（每 5s 读 `/state`） |
| `config.js` | 配置解析（workspace / notesDir / 限额） |

`index.js` 只通过 `import { registerRoutes as buildRouteSpec }` 间接使用路由，这条不变量由 `test/routes-structure.test.mjs` 守着（同一文件还断言 `ROUTE_DEPS` 覆盖 `routes.js` 用到的每个依赖）。

## 3. 已验证（附输出）

- `npm test`（`plugins/advisor-toggle`，2026-11-30 收口）：**tests 244 / pass 244 / fail 0 / cancelled 0 / skipped 0 / exit 0**。
- 没有 skip：原先 4 条 R3 本体用例已随仪式一起删除（见下）。
- 本轮删除的东西（均已被 git 历史覆盖，删了不丢证据）：
  - `index.js.before-s1`（147922 字节，S1 重构前整份备份，原内容在 `90dde4f6`）；
  - `route-extract-lib.mjs`（116 行一次性抽取工具）+ `test/route-extract.test.mjs`，替换为 3 条路由结构不变量测试；
  - **R3 取证仪式全套**：`test/{r3-prepare,r3-verify,r3-negate,r3-arm,r3-flow-offline}.test.mjs`、`test/_r3-arm.mjs`、`test/{_discover,_netstat}.mjs`、`test/{r3-discover,netstat-parse,_r3-precheck,_state-dump,_procs,_env-check,_permit-keep,_permit-keep-restore}.test.mjs`、`docs/{r3-runbook,r3-checklist}.md`、`.r3/`。理由与代价见 `docs/known-limitations.md`。
- 本轮修的真 bug：`checkGrantFields` 用 `>` 判额度，`used == maxOps`（剩余 0）仍判可继续 ⇒ 改为 `>=`（`renewalCount` 保持 `>`），并补 4 条边界断言 + 1 条 S1 集成用例。该修复随 R3 文件一起删除，问题已随仪式载体消失。

## 4. 未验证（明确不算通过）

- **开关关→开后授权是否保留（原 R3 的题目）**：**未验证，且已放弃验证**。已知只有三条真机事实与一次 S1 成功，边界写在 `docs/known-limitations.md`。
- **R4**（六种会话隔离用例）：**未执行**，只有结构断言，步骤见 `docs/r4-runbook.md`。
- **cleanup-diff**：诊断构建的中间版本无 git 留存，只声明缺口。
- `dsh-plugin/index.js:641-649`、`:680-688` 两条早退分支：只有代码核对，无运行时用例。

## 5. 常用入口

- 测试：`cd plugins/advisor-toggle && npm test`（`node --test test/*.test.mjs`）。
- 只读诊断：`GET /api/advisor-toggle/state?session=<id>`、`GET /api/advisor-toggle/policy?tool=pwsh&command=…`（无 grant 时返回 `scope:"plan"`，仅预演）。
- 工具：`advisor_plan` / `advisor_review` / `advisor_ask` / `advisor_state`（只读，返回与 `/state` 同构的字段）。
