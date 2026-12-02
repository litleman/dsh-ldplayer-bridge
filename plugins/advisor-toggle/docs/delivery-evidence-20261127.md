# 交付证据：并发安全论证 + 测试原始输出（2026-11-27）

> **快照说明**：本文件记录的是 01:2x 那一次 `npm test`（232 / 228 pass / 0 fail / 4 skip）。后续提交又加了 10 条用例，当前实测为 **242 / 238 pass / 0 fail / 4 skip**（见 `delivery-status.md` 第 3 节）。本文里的数字不随之后改动更新，引用时以 `delivery-status.md` 为准。


按 advisor_plan 第 10 轮 GO 的授权范围生成：仅一次 `npm test`、仅一次 `git status --short`、仅新建本文件。
未修改 `index.js` / `routes.js` / `rules.js` / 任何测试脚本，未执行 R3/R4。

## 一、我之前给出的错行号更正

第 9 轮申请里我写「额度扣减在 `rules.js:1779-1792`」——**错误**。`rules.js` 全文约 400 行，不存在 1765-1800。额度扣减实际在 `index.js:1739-1751`。顾问按我给的错行号核对必然核不到，这是本轮所有来回的起点。

## 二、并发安全论证（顾问第 10 轮判定：成立）

前提：单进程 Node.js 事件循环，`state` 是普通对象字面量（无 getter / Proxy / worker / 共享内存）。

1. `index.js:1726` `function gateDecision(state, name, currentVersion, now = Date.now(), { trusted = versionTrusted, params = null } = {})` —— 同步函数，函数体内无 `await`。
2. `index.js:1739-1751` `if (decision.why === 'granted' || decision.why === 'granted-drift') { const g = state.grant; g.used = beforeUsed + 1; g.totalUsed = beforeTotal + 1; g.lastActivityAt = now; return {...} }` —— 判定与扣减是同一个 tick。
3. `index.js:1970-1984` 会话检查（`!owner || !caller || owner !== caller` → deny 并 `await log`），`index.js:1985` 调 `gateDecision`；**放行路径上两者之间没有 `await`**（唯一的 await 在 deny 分支里）。
4. 因此「检查用旧 grant、扣额用新 grant」的 TOCTOU 窗口在这条路径上不存在。
5. 仍存在的时间窗（如实记录）：`tools/pre-execute` 里 `await contentVersion({ maxAgeMs: 0 })` 与 `await ensureAuditReady()` 在会话检查**之前**，只会让检查看到更新后的 grant，不会造成检查与扣减不一致。
6. 授权点早于执行点：`return next()` 之后工具才真正执行；若此时 grant 被撤销，已通过检查并扣额的调用**不追溯撤销**。此语义经顾问确认可以接受，记入本文档。
7. `state.grant` 引用只会被 `routes.js` 改动：`/toggle` 的恢复失败分支（`routes.js:296-305`）与 override 撤销（`routes.js:374`）。恢复本身在两次 `await` 之后做 `stable`（generation / stateVersion / authEpoch / 对象引用 / activePlanId / version）+ `unchanged`（13 个字段逐项）+ `keep`（计划号 / 版本 / 两条期限 / 三项额度 / 快照摘要）三重比对，任一不成立即 `state.grant = null`。

**证据边界（顾问要求注明）**：以上是提交方粘贴的源码摘录，不是顾问独立读取仓库文件所得。独立核验仍属未完成项。

## 三、`npm test` 原始输出（尾部）

```
> advisor-toggle@0.1.0 test
> node --test test/*.test.mjs

（前略：228 条通过用例的逐条输出）

﹣ R3-S6：负向核验（只读） (1.363ms) # R3_GO !== "1"
﹣ R3-S1：建立 pre 快照（只读） (1.2484ms) # 未布防：.r3/arm/s1
﹣ R3-SNAP：带标签的只读快照 (1.2498ms) # 未布防任何快照步骤（.r3/arm/snap-*）
﹣ R3-S5：正向恢复核验（只读） (1.3924ms) # R3_GO !== "1"
✔ 外发消息必须脱敏，且头部写明命中数 (1705.2915ms)
✔ 脱敏失败必须 fail-closed：桥请求数为 0，且结果不是成功 (76.9381ms)
✔ routeSpec 抽取计划（只读） (5.2172ms)
ℹ 已迁移，跳过抽取计划，改为验证新结构
✔ webServer 未就绪时不再提前 return（否则浏览器半永远拿不到状态） (1.6234ms)
✔ runId 非法格式 → read-failed (3.5683ms)
✔ 没有 runId 且 grant 里也没有 → no-run-id (0.3475ms)
✔ 日志不存在 → no-records / log-missing (0.2343ms)
✔ 尾部半条 → truncated (0.2661ms)
✔ 坏行 → read-failed (0.2764ms)
✔ 出现 refused → mismatch (0.2856ms)
✔ created 与 restored 完全一致 → complete (1.2259ms)
✔ 字段漂移 → mismatch + diffs 指名 (0.5128ms)
✔ 两次 created → truncated (0.3813ms)
✔ 身份字段缺失 → identityComplete 失败 (0.4029ms)
✔ S1：路由定义在 routes.js，index.js 只管注册 (1.3561ms)
✔ S1：依赖表覆盖 routes.js 用到的注入项 (0.3649ms)
port 55786 | state keys 44
missing keys: (none)
/policy status 200
/policy body {"allow":false,"why":"test-target-unresolved","isolated":false,"tool":"pwsh","session":"session-e5f12871-4752-41d7-b8bc-59385b3f08a1"}
✔ 迁移后 /state 与 /policy 形状不变 (81.8255ms)
✔ 会话检查出现在 gateDecision 之前（R4-3 不泄露路径信息） (1.1447ms)
✔ 会话检查是失败关闭：owner / caller 任一为空即拒绝 (0.395ms)
✔ 两种回执文案都在（另一种会话 / 没有绑定会话） (0.2771ms)
✔ v18 的旧原因词已退役（避免有人照着旧日志排查） (0.3095ms)
✔ 注册四个工具，名字与必填参数一致 (2.1901ms)
✔ advisor_plan 把计划声明落到会话状态再评审 (0.4007ms)
✔ advisor_review 附上只读证据 (1.6779ms)
✔ 证据收集抛错时降级为 read-failed，不打断评审结果 (0.5338ms)
✔ advisor_renew / advisor_ask 转发到对应实现 (0.4409ms)
✔ 提示词包含「第 1 行只写裁决」的强制格式 (2.1959ms)
✔ 提示词写明 HOLD/NO-GO 不新建授权，正文批准不生效 (1.1302ms)
✔ 旧的模糊句式已移除（防止被改回去） (3.3602ms)
✔ 解析语义未变：只取前 8 行内的第一个裁决，正文后续 VERDICT 不覆盖 (1.173ms)
✔ 未布防时 armed 为 false，armedSteps 为空数组 (5.3422ms)
✔ 布防后可读到该步骤，撤防后消失，其它步骤不受影响 (6.2813ms)
✔ 未知步骤拒绝布防（避免拼错名字后静默不生效） (2.645ms)
✔ 目录里的无关文件不被当成布防步骤 (6.512ms)
✔ singleSnapLabel：只有一个快照布防时返回标签 (5.7674ms)
✔ singleSnapLabel：零个或多个快照布防都报错（不允许猜一个跑） (5.0564ms)
✔ R3_STEPS 覆盖手册里出现的全部步骤名 (0.1869ms)
✔ 布防只创建空文件，不写内容（内容不参与判定） (2.5036ms)
✔ shellPolicy：诊断日志不可用时仍返回同一条拒绝，不抛异常 (3.9305ms)
ℹ tests 232
ℹ suites 0
ℹ pass 228
ℹ fail 0
ℹ cancelled 0
ℹ skipped 4
ℹ todo 0
ℹ duration_ms 19148.7556
```

退出码：`0`（`npm test` 由门禁放行、单次执行）。

## 四、`git status --short`（只读，原文）

`plugins/advisor-toggle/` 下本轮**没有任何未提交改动**（`git status --short` 未出现 `plugins/advisor-toggle/` 条目，本文件在写出之前也不存在）。完整输出见附录：工作区里存在大量**与本插件无关**的历史脏文件（`开题报告_刘成国/`、`MeO-2PACz_BP机理动图/`、`gpt-notes/` 等），它们与本轮改动无关，未做任何处理。

与本轮相关的两条唯一新增：`雷电bridge/p0-send-tri-state/temp/s2-apply.mjs`、`s3-apply.mjs`（早期一次性迁移脚本残留，未纳入提交）。

## 五、结论与未完成项

- `npm test`：232 用例，228 通过，0 失败，4 skip（全部是 R3 系列），退出码 0。
- R3（人工关→开恢复取证）：**未执行**。
- R4（六种会话隔离真机用例）：**未执行**。
- cleanup-diff（无 git 历史基线的逐行审计）：**未完成**。
- `dsh-plugin/index.js:641-649`、`:680-688` 两条早退分支：只有代码核对，无运行态验证。
