# LDPlayer ⇄ Via ⇄ ChatGPT Bridge

把雷电模拟器里 Via 浏览器打开的 ChatGPT 变成 DSH（DeepSeek Harness）可以调用的工具：
发一段提示词进去，等回复生成完，把正文拿回来。反过来也能让页面自己「新建对话」，避免长任务把上下文撑满。

```
DSH 对话 ──工具──► 本机 Bridge (127.0.0.1:18765)
                     │  ▲
              adb reverse│  │ HTTP 轮询 + 回传
                     ▼  │
              雷电模拟器 ──► Via ──► ChatGPT 页面（用户脚本）
```

## 新增功能（2026-12 更新）

### 1. 统一顾问入口

插件同时提供三个评审工具：**方案评审、结果验收、自由咨询**，签名与结论结构（`VERDICT: GO / HOLD / NO-GO`）与 DSH 里的顾问插件一致，但**后端可切换**：

- 默认 `auto`：先探测本机顾问服务（`http://127.0.0.1:18765` 健康检查 200 即视为可用），可用就走**进程内本地模型**评审；不可用再落到**雷电桥页面自动化**（页内 ChatGPT 出裁决，复用任务队列）。
- 每次调用都在结果里写明 `actual_backend`（`inproc` / `ldplayer`），**不静默降级**：改走页面时会在正文里说一句「已改走雷电桥，原因：…」。
- 探活先行：每次任务前先自检桥状态；页面/心跳/脚本版本异常时先自愈（重建端口映射 → 重开页面 → 心跳确认）再试一次，仍失败就如实报错，不静默重试。

### 2. 空闲休眠与唤醒（省资源 + 保登录）

- 任务空闲 **10 分钟**（可配置）自动休眠：停止页面轮询与心跳定时器，把 Via 切到空白页（bridge 自建的休眠页），**保留端口映射与模拟器进程、不动登录态**。
- 收到新任务自动唤醒：恢复页面 → 等 `chatgpt.com` 可交互（有输入框、已登录、心跳恢复）→ 再发消息；唤醒超时（默认 90 秒）走一次完整自愈并重试一次。
- 手动控制：`gpt_sleep` / `gpt_wake`；状态里带 `sleeping` 字段，**休眠期间查询仍返回「在线 + 休眠中」**，不是「桥不在线」。
- 状态落盘（`config.json` 的 `sleeping` / `sleeping_since` / `last_active_at`），进程重启后一致。
- 设计说明与状态机：`windows-bridge/docs/sleep-wake-self-heal.md`。

### 3. 会话隔离

多个 DSH 会话共用一个 Via 页面时，每个会话独立绑定自己的 ChatGPT 对话：建任务时带会话号，页面回传的对话号写回该会话，串台会在日志里以 `page_session_changed` 显式记录。

### 4. 稳定性硬化

- **醒着必须由心跳证明**：未标休眠但心跳已陈旧（超过 `max(15s, 3×轮询间隔)`）时不再直接放行任务，而是先唤醒/自愈；修掉了「页面被关掉 → 任务静默排队 → 客户端 240 秒超时」的事故。
- **凭据轮换立即生效**：改 `config.json` 的 token 后旧 token 立刻 401，不需要重启服务。
- **状态写盘重试**：Windows 杀软瞬时锁文件导致的 `EPERM` 会短退避重试，不再丢状态。
- **长阻塞调用等待放宽**：建任务、休眠、唤醒等调用客户端等待由 20 秒放宽到 180 秒，避免服务器正在自愈时客户端提前放弃。

## 仓库结构

| 目录 | 内容 |
|------|------|
| `windows-bridge/` | 本机 Bridge 服务（Node.js，零依赖）：任务队列、租约、ADB 映射、用户脚本分发、REST API + CLI |
| `windows-bridge/dsh-plugin/` | DSH 插件外壳 `dsh-ldplayer-bridge`：把桥注册成 `gpt_send_message` / `gpt_wait_reply` / `gpt_bridge_status` / `gpt_new_chat` / `gpt_install_userscript` 等原生工具 |
| `windows-bridge/via/` | Via 用户脚本：在 ChatGPT 页面里领任务、填字、发送、等待生成结束、回传结果 |
| `windows-bridge/src/` | `server.js`（HTTP 路由）、`store.js`（队列/租约）、`client.js`（CLI 用的客户端）、`adb.js`、`config.js` |
| `LDPlayer_Via_DSH_Bridge_v0.1.2/` | 第一版设计与文档：协议 `protocol/Bridge_API_v1.md`、安装步骤、验收清单、排障 |
| `plugins/advisor-toggle/` | DSH 侧顾问插件（门禁/裁决/审计）：`advisor_plan`/`advisor_review`/`advisor_ask`/`advisor_renew`/`advisor_state`；`paths.js` 负责机器无关的路径推导 |

## 移植性（clone 下来就能跑）

仓库里**没有任何机器绝对路径**，目录布局在运行时从插件自身位置向上推导：

| 位置 | 仓库布局（本仓库） | 旧工作区布局（本地开发） |
|------|--------------------|--------------------------|
| Bridge | `<root>/windows-bridge/` | `<ws>/雷电bridge/windows-bridge/` |
| 顾问插件 | `<root>/plugins/advisor-toggle/` | `<ws>/plugins/advisor-toggle/` |
| 桥配置 | `<root>/windows-bridge/config.json` | `<ws>/雷电bridge/windows-bridge/config.json` |
| 失败留痕 | `<root>/windows-bridge-state/` | `<ws>/雷电bridge/windows-bridge-state/` |

两种布局都会被识别，**磁盘上真实存在的优先**。可选环境变量（都不是必需）：

- `DSH_WORKSPACE`：工作区根（插件配置里的 `workspace` 优先）
- `DSH_BRIDGE_CONFIG`：桥配置文件绝对路径（显式覆盖布局推导）
- `DSH_BRIDGE_NOTES_ROOT`：失败留痕根目录（默认取 bridge 同级 `windows-bridge-state/`）
- `DSH_ADB_PATH`：adb 可执行文件（默认 `where adb` + 常见 LDPlayer 安装位置）

自查（不需要模拟器、不需要凭据）：

```powershell
cd plugins/advisor-toggle
node --test "test/*.test.mjs"     # 290+ 项全绿；无 .git 时 3 项版本指纹用例自动 skip
cd ../../windows-bridge
node scripts/selftest.js          # 26/26，临时目录 + 随机端口
```

依赖只有一个运行前提：Windows 10/11 + Node.js ≥ 20（`windows-bridge` 与插件都是零第三方依赖）。真机链路另需雷电模拟器 + Via + adb。

## 快速开始

```powershell
# 1. 准备配置（把占位符换成你自己的值）
Copy-Item windows-bridge/config.example.json windows-bridge/config.json
node windows-bridge/bin/dsh-bridge.js token        # 生成 token，填进 config.json

# 2. 起服务
node windows-bridge/bin/dsh-bridge.js serve

# 3. 让模拟器能访问本机端口
adb reverse tcp:18765 tcp:18765

# 4. 在 Via 里安装用户脚本（见下），然后自检
node windows-bridge/bin/dsh-bridge.js status
node windows-bridge/bin/dsh-bridge.js selftest     # 26/26
```

在 Via 里安装脚本：打开 `http://127.0.0.1:18765/install/<token>/bridge.user.js` → 菜单 → 设置 → 脚本 → 更新。**更新后必须重载页面**（Via 不会重跑已加载的脚本），心跳里的版本号才会变。

## DSH 插件

```powershell
plugin_manager install_bundle target="link:<repo>/windows-bridge/dsh-plugin"
# 改完 index.js 后需要重载
plugin_manager set_bundle target="dsh-ldplayer-bridge" enabled=false
plugin_manager set_bundle target="dsh-ldplayer-bridge" enabled=true
```

注册的工具：

| 工具 | 作用 |
|------|------|
| `gpt_bridge_status` | 桥是否在线、队列计数、Via 心跳/ready/页面、ADB 映射 |
| `gpt_send_message` | 建任务 → 等领取 → 等回复（`new_chat:true` 可先开新对话） |
| `gpt_wait_reply` | 等已有 `task_id` 完成并取正文 |
| `gpt_new_chat` | 让页面回到空白新对话（可留在同一项目内） |
| `gpt_install_userscript` | 用 adb 自动走完 Via 的脚本更新流程并校验心跳版本 |
| `gpt_sleep` | 立即进入休眠（停轮询/心跳、切空白页、保留登录态） |
| `gpt_wake` | 手动唤醒（恢复页面 → 等可交互；超时自愈一次再等） |
| `advisor_unified_plan` | 方案评审（自动切换本地/页面后端，返回 `VERDICT` 与 `actual_backend`） |
| `advisor_unified_review` | 结果验收（同上） |
| `advisor_unified_ask` | 自由咨询（同上） |

## 设计要点

- **只轮询不推送**：页面脚本定时 `POST /v1/lease` 领任务，天然支持断线重连；页面重载会先把在途任务存进 `GM_setValue`，重载后补发或补报结果。
- **上限检测**：读页面上的「已达消息上限 / context window is full」等提示，命中就新建对话再重发，避免空等 5 分钟。
- **发送竞态**：发送按钮水合前点击无效，所以等「草稿离开输入框」或「出现新的助手节点」才算发出，最多重试 3 次。
- **安全边界**：桥只监听 `127.0.0.1`，用 64 位 token（`X-DSH-Token` 头）鉴权；token 只存在本机 `config.json`，不进仓库。

## 已知限制

- 依赖 Via 的脚本更新界面坐标（1920×1080），换分辨率/缩放要改 `VIA_UPDATE_TAPS` 或手动更新脚本。
- ChatGPT Web 的 DOM 是虚拟化的，滚动会卸载旧消息，因此不能用 `innerText` 长度推断上下文占用；只能靠页面自报的额度提示。
- 目前只针对 ChatGPT 网页版；其它站点需要改选择器。

## 顾问开关插件（plugins/advisor-toggle）

仓库里还带了一个可选的 DSH 插件：在输入框左侧加一枚「顾问」胶囊，打开后每次动手前/交付前都要先过 ChatGPT 评审（通过雷电桥发送），没拿到 `VERDICT: GO` 就拦下非只读工具。

- **位置**：`conversation.input.left`，order 30（在「AI 控制电脑」右侧、模型选择器左侧）。
- **安装**：
  ```
  plugin_manager install_bundle
    target: <本仓库路径>/plugins/advisor-toggle
  ```
  装完重载一次（`plugin_manager set_bundle target=advisor-toggle enabled=false` 再 `enabled=true`），刷新页面即可看到胶囊。
- **必配项**：插件**故意不带任何机器路径**，所以首次安装是"未配置 workspace"状态——门禁会拒绝一切非只读工具并提示怎么配。二选一：
  - 在 profile 的 `cordis.patch.yml` 里覆盖：`- id: advisor-toggle` + `config: { workspace: <你的工作区绝对路径> }`；
  - 或设置环境变量 `DSH_WORKSPACE`。
  桥地址默认 `http://127.0.0.1:18765`，token 从 `<workspace>/雷电bridge/windows-bridge/config.json` 读（也可用 `DSH_BRIDGE_TOKEN`）。
- **自检**：`node plugins/advisor-toggle/scripts/selfcheck.mjs --dist`（检查包结构、机器路径残留、配置三态、日志目录兜底；任一失败退出码 1）。
- **日志**：`%DSH_HOME%\logs\advisor-toggle.log`（`DSH_HOME` 由 Harness 注入；拿不到时退到本机默认目录，再不行退临时目录，绝不因日志失败而启动失败）。
- **已知边界**：`override`（长按 3 秒应急解除）只证明"某个本机客户端点了它"，不是身份认证；脱敏靠规则命中，不保证覆盖所有写法；交付审核是提醒而非硬拦截。详见 `plugins/advisor-toggle/docs/threat-model.md`。

### 开关自动控制（v15 起）

- **拿到 GO 自动关闭开关**：方案评审通过并登记执行许可后，插件自动把本次会话的开关置为关闭并写回执（谁关的、为什么、哪个计划），避免"评审完还开着、执行期一直等评审"。
- **两种重开模式**：默认 `manual`——执行完成后由人手动重开；`auto`——用户主动在胶囊上勾选「执行后自动重开」后，**送审入口自己重开**：发现开关是 GO 自动关的、代次未变、本批确有改动记录，就直接打开并继续本次评审，不需要助手先手动开一次（早期版本要手动开，漏了就表现为「勾了却没生效」）。
- **关闭与打开都要满足条件**：`openGate` 校验「必须是 GO 自动关的回执 + 状态代次未变 + 执行确实发生过 + 写入日志条数对齐 + 处于 auto 模式」，任一不满足就拒绝；`scripts/gate.mjs` 是同一套条件的受控入口，不满足直接非零退出。
- **守卫**：执行阶段开关是关的，但阶段纪律（执行期记账、交付期只读）与开关解耦，不会因为自动关开关而放开交付期写入。详见 `plugins/advisor-toggle/docs/gate-automation.md`。

## License

MIT
