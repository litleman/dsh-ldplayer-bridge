# 休眠 → 唤醒 → 自愈：状态机说明

这份文档描述 `windows-bridge` 的休眠机制**实际实现**（`src/sleep.js`、`src/server.js`、`via/DSH-GPT-Bridge.user.js` v0.8.1、`dsh-plugin/index.js`）。凡是标 ✅ 的行都是本机真机跑通过的，标 ⚠️ 的是实现里明确不做的事。

## 1. 为什么需要这个机制

雷电模拟器 + Via + chatgpt.com 页面长期挂着会有两个代价：CPU/内存常驻占用；页面脚本每 1.8s 轮询一次、心跳一直跳，久挂还容易掉登录。休眠的目标是**停掉页面的轮询与心跳、把 Via 从 ChatGPT 页面挪走，但不杀进程、不碰 cookie**，代价是休眠期间不能发任务——所以必须有自动唤醒。

## 2. 状态与存储

状态落在 `config.json`（Bridge 进程启动时读入，改动即时 `writeFileAtomic` 落盘）：

| 键 | 类型 | 默认 | 含义 |
|---|---|---|---|
| `sleeping` | boolean | `false` | 当前是否休眠（唯一权威状态） |
| `sleeping_since` | ISO 字符串 \| null | `null` | 进入休眠的时刻 |
| `last_active_at` | ISO 字符串 \| null | `null` | 最后一次"有活干"的时刻（任务租出/回传/创建、心跳） |
| `sleep.enabled` | boolean | `true` | 关掉就永不自动休眠（手动 `gpt_sleep` 仍可用） |
| `sleep.idleMinutes` | number | `10` | 空闲多久自动休眠 |
| `sleep.wakeTimeoutSeconds` | number | `90` | 唤醒等待页面可交互的上限 |
| `sleep.holdSeconds` | number | `25` | 休眠页长轮询单次挂起时长（不是定时器） |
| `sleep.wakeUrl` | string | `https://chatgpt.com/` | 唤醒后导航回的地址 |
| `sleep.tickMs` | number | `5000` | 空闲判定轮询间隔 |
| `sleep.verifyMs` | number | `12000` | 睡眠指令发出后，等"心跳真的停了"的验证窗口 |

进程重启后状态一致：`sleeping` 直接从 `config.json` 读回，空闲计时用 `last_active_at` 继续累计（实测服务重启后 `sleeping` 仍是 `true`，`idle` 接着涨）。

`config.json` 不存在时（fresh clone、还没 `init`）**不会落盘、也不会凭空创建这个文件**，只在日志里记一条 `sleep_persist_skipped_config_missing`，内存状态照常工作；这样克隆下来的目录不会被运行时状态污染。

## 3. 状态机

```
                    ┌──────────────────────────────┐
                    │            AWAKE             │  sleeping=false
                    │  页面在 chatgpt.com，心跳 1.8s │
                    └───┬───────────────▲──────────┘
   idle ≥ idleMinutes   │               │ 唤醒成功 / 已有任务回传
   且队列里没有活        │               │ （页面自己导航，脚本重新拉起轮询）
                        ▼               │
              ┌──────────────────┐      │
              │ SLEEP_PENDING    │      │
              │ 已置 sleeping=true│      │
              │ 并下发 sleep 指令 │      │
              └───┬──────────┬───┘      │
   心跳停 ≥6s 且   │          │ 12s 内心跳仍新鲜 → 回滚
   指令 ≥10s 后   │          ▼
                  ▼     ┌─────────────┐
            ┌──────────┐│  SLEEP_FAILED│ → 回到 AWAKE，last_error 落盘
            │ SLEEPING │└─────────────┘
            │ 心跳停   │ ← 页面停在 /sleep/<token> 空白页
            └───┬──────┘   长轮询 /v1/sleep/wait
   POST /v1/tasks │ 或 gpt_wake 或 页面长轮询被放行
                  ▼
            ┌──────────┐   90s 内 ready=true 且心跳新鲜
            │  WAKING  │ ────────────────────────────► AWAKE
            │ 先置 false│
            └───┬──────┘   超时
                ▼
          ┌───────────┐  成功 → 再等一轮 90s → AWAKE
          │ SELF_HEAL │  adb reverse → am start wakeUrl（失败再 force-stop 重开）
          └───────────┘  仍失败 → WAKING_FAILED（ok:false，如实报错，不静默重试）
```

**只有一个锁**：`busy`（正在执行 sleep/wake 的同步动作）。所有状态迁移都在 `sleep.js` 里，HTTP 层只转发。

### 3.1 进入休眠（`beginSleep`）

触发：①`tick()` 发现 `idle ≥ idleMinutes*60` 且 `pendingWork===0`（队列里 queued/leased/running 都为 0）；② 手动 `POST /v1/sleep` 或插件 `gpt_sleep`（可用 `force` 忽略队列）。

动作顺序：置 `sleeping=true` + `sleeping_since` + **立即落盘** → 记 `sleepCommandedAt` → 等页面在下一个轮询（≤1.8s）里拿到 `{action:"sleep", sleep_url}` → 脚本 `clearInterval(pollTimer)`、`location.replace(sleep_url)` → Bridge 在 `verifyMs`（12s）内等"最新心跳年龄 ≥ 6s"。

- 验证通过 → 返回 `ok:true`，`steps` 里有「停止心跳」。
- 验证失败 → **回滚** `sleeping=false` 并写 `last_error`：`页面脚本没有进入休眠页（最后一次心跳 Ns 前）；可能是 Via 用户脚本版本过旧或不支持 sleep 指令。`

⚠️ 不做的事：不删 cookie、不清 localStorage、不 kill `mark.via`、不动 `adb reverse`（`reverse 映射` 是唤醒的前提）。

### 3.2 休眠中的心跳

休眠页（`GET /sleep/<token>`，白底空白页，标题「休眠中」）用 `fetch('/v1/sleep/wait?hold=25')` 长轮询代替定时器——**休眠期间真的没有定时器在跑**。

任何客户端在 `sleeping=true` 时来 `/v1/tasks/next`：

- 若距 `sleepCommandedAt` 不足 10s → 判定为"旧页面还没跳走"，忽略（`ignored`），避免自己把刚下去的心跳当成"页面活着"从而立刻回滚。
- 否则 → `cleared`：说明心跳来源不是休眠页（用户手动切回了 ChatGPT、或脚本版本旧）→ 清 `sleeping` 并落盘，让下一个 tick 重新计时。

### 3.3 唤醒（`wake`）

触发：`POST /v1/wake`、插件 `gpt_wake`、或 `POST /v1/tasks` 在创建任务前自动 `ensureAwake`（这是"自动唤醒"的唯一入口——**任务创建被阻塞在唤醒上**，所以不存在"任务先入队、页面随后才醒"的竞态）。

动作顺序：置 `sleeping=false` + 落盘 → `notifyWake()` 放行长轮询 → 休眠页收到 `{wake:true,url}` 后 `location.replace(wakeUrl)` → 脚本在 ChatGPT 页重新 `start()`（`sleeping=false`、重启轮询、立即发一次心跳）→ Bridge 轮询等"心跳新鲜 + `ready=true`（找得到输入框）+ 页面是 http(s)"。

成功条件（三者同时满足）：`last_seen_at ≥ 唤醒开始时刻`、`ready===true`、`page` 以 `http` 开头。

### 3.4 自愈（`selfHeal`）

只在**唤醒超时**时触发，且只做一次：

1. `findAdb` → `adb -s <serial> reverse tcp:18765 tcp:18765`（补回映射）；
2. `shell am start -a android.intent.action.VIEW -d "<wakeUrl>" -p mark.via`（直接把页面拉回 ChatGPT）；
3. 若 2 失败 → `am force-stop mark.via` 后重开；
4. 再等一轮 `wakeTimeoutSeconds`。

⚠️ 自愈的边界：
- 不重启 Bridge 进程、不改任务队列、不动已租出的任务（尤其**不会**把 `UNKNOWN_DELIVERY`/`SENT_BUT_UNATTRIBUTED` 的任务当成"可重试"重新入队——防重复发送的语义是硬的）。
- 不做"自动重启服务 + 自动重发"的组合动作；只补链路，不代替人做决定。
- 自愈只跑一次；再失败就返回 `ok:false` 并把 `steps` 逐条带出来，由调用方决定下一步。

### 3.5 发送前的体检（`prepareLink`）

插件里 `gpt_send_message` / `gpt_new_chat`（以及统一 advisor 的 ldplayer 后端）在真正建任务前会跑一次三级体检，顺序固定：

1. **服务端**：`/v1/health` 不通就尝试拉起 `bin/dsh-bridge.js serve`（15s 冷却）；
2. **链路**：`adb reverse --list` 里没有 `tcp:18765` 就补；
3. **页面**：休眠 → 什么都不做（交给 `POST /v1/tasks` 自动唤醒）；非休眠但心跳陈旧（> `max(3*staleSeconds,300s)`）→ 调 `ensureBridgeLink` 重开 Via 一次。

体检失败直接返回 `state:"preflight_failed"` 并说明"模拟器里 Via 必须停在 chatgpt.com，且页面右下角脚本已启动"——不带着坏链路去发任务。

## 4. 日志与可观测

`bridge.log`（JSONL）里与休眠相关的 `event`：`sleep_begin`、`sleep_failed`、`sleep_cleared`、`sleep_command_ignored`、`wake_begin`、`wake_timeout`、`wake_self_heal`、`wake_failed`、`sleep_persist_failed`。

`GET /v1/health` 恒返回 `status:"ok"`，并带 `sleeping`；`GET /v1/status` 带 `sleeping` 和完整 `sleep` 摘要（`idle_seconds`、`heartbeat_age_seconds`、`last_error` 等）。**休眠时 `ok` 不许变 false**——否则上游会误判"Bridge 不在线"而不是"Bridge 在睡觉"。

## 5. 手动操作

| 目的 | HTTP | 插件工具 |
|---|---|---|
| 立刻休眠 | `POST /v1/sleep {"reason":"manual","force":true}` | `gpt_sleep` |
| 立刻唤醒 | `POST /v1/wake {"reason":"manual"}` | `gpt_wake` |
| 看状态 | `GET /v1/sleep` | `gpt_bridge_status`（看 `sleeping`） |
| 关掉自动休眠 | 改 `config.json` 的 `sleep.enabled=false` | — |

## 6. 已验证的测试矩阵（本机，2026-12-01）

| 场景 | 结果 |
|---|---|
| 手动休眠 → 心跳停止 | ✅ 心跳 1.8s → 15s、页面变空白页「休眠中」、`sleeping=true` 落盘 |
| 休眠时 `status`/`health` | ✅ `status:"ok"`、`sleeping:true`，不误报离线 |
| 手动唤醒 | ✅ 4.0s 回到 `ready=true`，`self_healed=false` |
| 休眠中发任务（自动唤醒） | ✅ 任务阻塞在唤醒上，页面就绪后才入队，`req-000778` 成功 |
| 唤醒后首条任务回声 | ✅ 修复：脚本 v0.8.1 的 20s 回声窗口把"回复==提问"当未归因（复测 `只回复两个字：好了` → `好了`） |
| 空闲自动休眠（`idleMinutes`） | ✅ 端到端实测：`last_active_at=11:01:18Z` → `sleep_begin reason=idle_timeout at 11:11:18Z`（阈值 600s，偏差 0s）、6s 后 `sleep_verified heartbeat_age=6`、`sleeping=true` 落盘、`hb_age` 持续增长 |
| 空闲休眠后自动唤醒 | ✅ wake reason=verify_auto_wake_after_idle_sleep → 4.0s 恢复心跳（wake_ok elapsed_ms=4008），sleeping=false |
| 页面脚本版本过旧 | ⚠️ 不支持 sleep 指令时 12s 验证失败 → 回滚 + `last_error` 提示升级脚本 |
| 服务重启后状态一致 | ✅ 重启 bridge 后 `sleeping` 仍为 true、`idle` 继续累计 |

## 7. 2026-12-04 硬化：陈旧心跳 / token 轮换 / 状态写盘重试

### 7.1 「醒着」必须由心跳证明

`ensureAwake(reason)` 在 `sleeping=false` 时也检查心跳（`heartbeatAgeMs()`）：

| 心跳年龄 | 行为 |
|---|---|
| `null`（从未有客户端） | 直接 `already_awake` —— 全新部署 / 内嵌测试不能因此阻塞 90s |
| `≤ max(15000, tickMs×3)` | `already_awake`，不重开页面 |
| `>` 阈值 | 记 `wake_stale_heartbeat_from_awake`，照常走「唤醒 → 超时自愈一次」 |

原因（2026-12-04 事故 `req-000899`）：状态没标 sleeping、页面早已被 `force-stop`，旧逻辑直接放行 → 任务入队无人领取 → 240s 静默超时。同样的判定也放在 `wake()` 开头（`wake_stale_heartbeat`）。

### 7.2 token 轮换立即生效

`requireToken()` 现在**先**按 config.json 的 `mtimeMs` 热更新（`currentToken()`）**再**比对，`/sleep/<token>` 页面链接同样先刷新。语义：轮换那一刻起旧 token 立即 401，不需要重启进程。

- 读不到 / JSON 非法：只 `catch` 沿用内存 token，不拒绝服务、不崩。
- 取证（真实进程，7/7）：轮换前原 token 200 → 轮换后旧 token 401、新 token 200 → 轮换瞬间 6 并发全 200 → config.json 写成非法 JSON 时新 token 仍 200 → 恢复后原 token 200 / 备选 401。

### 7.3 状态写盘的 Windows 锁重试

`writeFileAtomic()` 对 `EPERM` / `EBUSY` / `EACCES` / `EEXIST` 做 50/100/200/400ms 退避重试后才清理 tmp 并抛错。原因：Windows 实时防护会短暂持有刚写出的 tmp，`rename` 抛 EPERM，旧逻辑直接失败 → `state_save_failed` 每 90s 一条、重启后 `sleeping` 状态丢失。

### 7.4 确定性取证脚本

| 脚本 | 覆盖 | 预期 |
|---|---|---|
| `scripts/evidence-sleep.mjs`（已入库） | 陈旧心跳复活 / 无客户端不阻塞 / 新鲜心跳不唤醒 / sleeping 必唤醒 / wake 失败抛 503 | 8/8 通过，退出码 0 |
| `unified-advisor-sleep/temp/token-rotate-evidence.mjs`（本地取证用） | token 轮换与并发（见 7.2） | 7/7 通过 |

### 7.5 回归矩阵（2026-12-04 追加）

| 场景 | 结果 |
|---|---|
| 陈旧心跳（30 分钟）→ 复活 | ✅ 单元级 8/8；真机侧页面被并行会话重开后走 already_awake 快路径（无 lease 失败） |
| 无客户端（全新部署） | ✅ 立即 `already_awake`，不阻塞（selftest 26/26 依赖此条） |
| token 轮换 | ✅ 旧 401 / 新 200 / 6 并发 200 / 非法 JSON 不崩 |
| state.json 写入遇锁 | ✅ 退避重试；`state_save_failed` 未再复现 |
| 10 分钟空闲自动休眠 | ✅ 2026-12-04T14:45:38Z `sleep_begin reason=idle_timeout` → 8s 后 `sleep_verified heartbeat_age=6` |
| 休眠后手动唤醒 | ✅ `wake_begin` → `wake_ok elapsed_ms=4509`、`already_awake=false` |
| 醒着但心跳陈旧 → 自愈复活（live，2026-12-04T14:52:25Z） | ✅ `force-stop mark.via` 后 28.7s 提交任务：`wake_stale_heartbeat_from_awake heartbeat_age_ms=28735 stale_limit_ms=15000` → `wake_begin task_created` → 96.7s 后 `wake_ok self_healed=true` → `task_created req-000902` → 0.5s 后 `task_leased` → 4.5s 后 `task_result succeeded reply_chars=2`，插件返回「链路」 |
