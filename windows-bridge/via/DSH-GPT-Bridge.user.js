// ==UserScript==
// @name         DSH GPT Bridge (Via)
// @namespace    https://local.dsh-bridge/
// @version      0.9.6
// @description  Connect the ChatGPT page inside Via Browser to the local DeepSeekHarness bridge (polling task queue).
// @author       DSH Bridge Project
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @run-at       document-idle
// @updateURL    __BRIDGE_BASE__/install/__BRIDGE_TOKEN__/bridge.user.js
// @downloadURL  __BRIDGE_BASE__/install/__BRIDGE_TOKEN__/bridge.user.js
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  "use strict";

  // ===== Injected by `dsh-bridge enroll` — do not edit by hand =====
  const BRIDGE_BASE = "__BRIDGE_BASE__";
  const BRIDGE_TOKEN = "__BRIDGE_TOKEN__";
  const CLIENT_ID = "__CLIENT_ID__";
const SCRIPT_VERSION = "0.9.6";
// 版本号不足以标识字节（0.7.0 曾对应多个不同构建），补一个构建标识，随探测结果与失败信息一起出来。
const SCRIPT_BUILD = "2026-12-03T23:49+08-c734605a";

  const POLL_INTERVAL_MS = 1800;
  const REQUEST_TIMEOUT_MS = 12000;
  const REPLY_TIMEOUT_MS = 180000;
  const REPLY_GRACE_MS = 8000;
  const QUIET_STABLE_MS = 2600;
  const MAX_REPLY_CHARS = 60000;
  const MAX_TEXT_CHARS = 20000;
  // 发送确认窗口：点过发送之后，20 秒内只认硬信号；没命中就不再靠猜。
  const SEND_SIGNAL_TIMEOUT_MS = 20000;
  const SEND_POLL_MS = 250;
// 一次轮询被拖到这么久，说明页面已被切走/冻结（Via 不派发 visibilitychange，只能测时钟）。
const SEND_STALL_MS = 8000;
// 回声窗口：这段时间内「回复==提问」一律当作还没归因成功，继续等（见 waitForReply）。
const ECHO_WINDOW_MS = 20000;
  // 轮询发送按钮直到可点的上限（水合没完成时按钮是 disabled 的）。
  const SEND_BUTTON_READY_MS = 6000;

  const STATE_KEY = "dsh_bridge_enabled_v1";
// 关键分支的持久留痕（probe 会带出来）：轮询状态会被下一次 pollOnce 覆盖，留痕不会。
const NOTE_KEY = "dsh_bridge_last_note_v1";
  // Remember the project page so "new chat" can come back to a fresh
  // conversation *inside the same project* instead of the bare chat homepage.
  const PROJECT_URL_KEY = "dsh_bridge_project_path_v1";
  // A hard navigation reloads the page and would drop a leased control task, so
  // the task is parked here first and reported as soon as the fresh page loads.
  const PENDING_KEY = "dsh_bridge_pending_v1";
// 停放状态格式版本：只恢复本版本写下的、且只恢复 new-chat（见 recoverPending）。
const PENDING_SCHEMA = 2;
  // 多标签页共用同一个 client_id：谁先轮询到谁执行。
  // 若某个标签页停在旧会话，它领到的提问就发进旧线程（2026-11-24 串线事故）。
  // 单实例选举：只有 owner 标签页可以领任务。
  const OWNER_KEY = "dsh_bridge_owner_v1";
  const TAB_ID = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const OWNER_TTL_MS = 20000;

  function readOwner() {
    try { const v = JSON.parse(store.get(OWNER_KEY, "") || "null"); return v && v.id ? v : null; }
    catch (_) { return null; }
  }

  function claimOwner(force) {
    const now = Date.now();
    const cur = readOwner();
    if (cur && cur.id !== TAB_ID && !force && now - Number(cur.ts || 0) < OWNER_TTL_MS) return false;
    try { store.set(OWNER_KEY, JSON.stringify({ id: TAB_ID, ts: now, href: location.href })); } catch (_) {}
    return true;
  }

  function ownsOrStale() {
    const cur = readOwner();
    if (!cur) return true;
    if (cur.id === TAB_ID) return true;
    return Date.now() - Number(cur.ts || 0) >= OWNER_TTL_MS;
  }
  // ChatGPT blocks the composer once the conversation is full; these are the
  // banners it shows. Detecting them turns a 5-minute hang into a fast retry.
  const LIMIT_RE = /上下文窗口已达上限|已达到消息上限|消息上限|达到对话上限|对话已达上限|You've reached the limit|out of messages|context window is full/i;
  // Via only exposes the GM_* hooks listed in @grant; referencing an ungranted
  // one throws ReferenceError and would kill the whole script. Probe with typeof.
  const store = {
    get(key, fallback) {
      try {
        return typeof GM_getValue === "function" ? GM_getValue(key, fallback) : fallback;
      } catch (_) { return fallback; }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === "function") GM_setValue(key, value);
      } catch (_) { /* persistence is optional */ }
    }
  };
  let enabled = store.get(STATE_KEY, true) !== false;
  let pollTimer = null;
// 会话隔离：页面属于别的会话时不要疯狂排 new-chat 任务。
const NEW_CHAT_MIN_GAP_MS = 8000;
let lastNewChatAt = 0;
  // 休眠标记：Bridge 说了 {action:'sleep'} 之后置 true 并导航到休眠页。
  // 只存在内存里（不写 store），唤醒时页面重新加载，自然回到 false。
  let sleeping = false;
  let busy = false;
  let panel = null;
  let statusNode = null;
  let pill = null;
  let body = null;
  let closeButton = null;
  let expanded = false;
  let lastError = false;
  // 最近一条状态文本：probe 任务会把它带出来，便于不截屏也能核对「到底走了哪条分支」。
  let lastStatusText = "";

  function setStatus(message, isError) {
    lastError = Boolean(isError);
    lastStatusText = String(message || "");
    if (statusNode) {
      statusNode.textContent = (isError ? "错误：" : "状态：") + message;
      statusNode.style.color = isError ? "#b42318" : "#16794a";
    }
    if (pill) pill.dataset.bad = isError ? "1" : "0";
    refreshPill();
  }

  function request(method, path, body) {
    // 会话隔离：任何结果回传都带上"我实际所在的对话"，Bridge 用它在任务之间
    // 记住每个 DSH 会话的对话；新建对话（含上下文满了自动新建）时这个值会变，
    // 绑定就随之更新，下一次任务不会被送进旧对话。
    if (method === "POST" && /\/result$/.test(path) && body && typeof body === "object" && body.conversation_id === undefined) {
      body = { ...body, conversation_id: conversationId() || "", conversation_url: location.pathname || "" };
    }
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== "function") {
        reject(new Error("Via 未提供 GM_xmlhttpRequest；检查脚本授权。"));
        return;
      }
      const headers = { Accept: "application/json", "X-DSH-Token": BRIDGE_TOKEN };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      GM_xmlhttpRequest({
        method,
        url: BRIDGE_BASE + path,
        headers,
        data: body === undefined ? undefined : JSON.stringify(body),
        timeout: REQUEST_TIMEOUT_MS,
        onload: (response) => {
          let parsed = {};
          try { parsed = response.responseText ? JSON.parse(response.responseText) : {}; } catch (_) {
            reject(new Error("Bridge 返回非 JSON（HTTP " + response.status + "）。"));
            return;
          }
          if (response.status < 200 || response.status >= 300) {
            const label = parsed.error === "unauthorized" ? "token 不匹配" : (parsed.error || "HTTP " + response.status);
            const err = new Error("Bridge 拒绝：" + label + (parsed.retry_after_ms ? "（稍后重试）" : ""));
            err.code = parsed.error || "http_" + response.status;
            reject(err);
            return;
          }
          resolve(parsed);
        },
        onerror: () => reject(new Error("无法连接 Bridge；检查 Bridge 是否运行、ADB reverse 是否生效。")),
        ontimeout: () => reject(new Error("Bridge 请求超时。"))
      });
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function visible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findComposer() {
    const selectors = [
      "#prompt-textarea",
      "div[contenteditable='true'][data-testid*='composer']",
      "div[contenteditable='true'][role='textbox']",
      "textarea[data-testid='prompt-textarea']",
      "form textarea"
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el && visible(el)) return el;
    }
    const form = document.querySelector("form");
    if (form) {
      const el = form.querySelector("[contenteditable='true'], textarea");
      if (el && visible(el)) return el;
    }
    return null;
  }

  function setNativeValue(el, value) {
    el.focus();
    if (el.isContentEditable) {
      el.replaceChildren();
      const paragraph = document.createElement("p");
      paragraph.textContent = value;
      el.appendChild(paragraph);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value); else el.value = value;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function sendButtonCandidates() {
    const selectors = [
      "button[data-testid='send-button']",
      "button[aria-label*='Send']",
      "button[aria-label*='发送']",
      "form button[type='submit']"
    ];
    const out = [];
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (visible(el)) out.push(el);
      }
    }
    return out;
  }

  // —— 本轮归属（v0.6.0）——
  // 会话身份：/c/<uuid> 或 /g/<project>/c/<uuid>
  function conversationId() {
    const m = /\/(?:g\/[^/]+\/)?c\/([0-9a-fA-F-]{8,})/.exec(location.pathname || "");
    // 没有 /c/<id> 时返回空串：项目页 /g/<id>/project 的路径里也有十六进制串，
    // 旧实现把整条路径当会话 id 返回，导致「项目里新建对话」被误判成 THREAD_CHANGED。
    return m ? m[1] : "";
  }
  // 生成中：ChatGPT 生成时会出现"停止生成"按钮；消失即生成结束。
  function generatingNow() {
    const sel = [
      "button[aria-label*='停止']",
      "button[aria-label*='Stop']",
      "button[data-testid='stop-button']",
      "[data-testid='stop-generating']",
    ].join(",");
    return Boolean(document.querySelector(sel));
  }

  // 发送按钮定位：底栏里麦克风/附件与发送按钮紧挨着，按 aria-label 模糊匹配会点到麦克风，
  // 触发授权弹窗且点击全部落空（2026-11-24 实测）。这里排除麦克风/附件类，取最靠右的可点按钮。
  function pickSendButton() {
    const composer = findComposer();
    const root = composer
      ? (composer.closest("form") || composer.closest("div[class*='composer' i]") || composer.parentElement)
      : document.body;
    const area = root || document.body;
    const bounds = area.getBoundingClientRect();
    const bad = /麦克风|听写|语音|microphone|dictat|voice|attach|附件|上传|file|模型|model/i;
    const candidates = Array.from(area.querySelectorAll("button, [role='button']"))
      .filter((el) => {
        const label = ((el.getAttribute("aria-label") || "") + " " + (el.innerText || "")).trim();
        if (bad.test(label)) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 24 || r.height < 24) return false;
        if (r.bottom < bounds.top || r.top > bounds.bottom) return false;
        return true;
      })
      .sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    return candidates[0] || null;
  }

  function findSendButtonRaw() {
    return sendButtonCandidates().find((b) => !b.disabled && b.getAttribute("aria-disabled") !== "true") || null;
  }

  // 单靠 el.click() 在 Via 的 WebView 里偶尔不生效（页面只监听 pointer 序列）。
  // 这里把一整串鼠标/指针事件都补上，尽量贴近真实点击。
  function robustClick(el) {
    const rect = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 0 };
    for (const type of ["pointerover", "pointerenter", "pointerdown", "mousedown", "pointerup", "mouseup"]) {
      try {
        el.dispatchEvent(new PointerEvent(type, { ...opts, pointerId: 1, isPrimary: true }));
      } catch (_) {
        el.dispatchEvent(new MouseEvent(type === "pointerdown" ? "mousedown" : type === "pointerup" ? "mouseup" : type, opts));
      }
    }
    el.dispatchEvent(new MouseEvent("click", opts));
    if (typeof el.click === "function") el.click();
  }

  function isGenerating() {
    const buttons = [...document.querySelectorAll("button")];
    return buttons.some((button) => {
      if (!visible(button)) return false;
      const label = ((button.getAttribute("aria-label") || "") + " " +
        (button.getAttribute("data-testid") || "") + " " + (button.innerText || "")).toLowerCase();
      return /stop generating|stop streaming|stop response|停止生成|停止响应|停止回答|停止/.test(label);
    });
  }

  // ChatGPT's reply container has changed shape more than once. Older builds
  // mark turns with data-message-author-role; the current build (Via's WebView
  // / Android) instead puts a screen-reader heading "ChatGPT 说：" (h1-h6.sr-only)
  // at the top of each assistant turn, so that heading is the stable anchor.
  const SR_HEADING = /^(ChatGPT\s*(说|表示|said)|ChatGPT\s*说|You\s*said|你说)[：:]/i;

  function legacyAssistantNodes() {
    return [...document.querySelectorAll("[data-message-author-role='assistant']")];
  }

  function modernAssistantNodes() {
    const headings = [...document.querySelectorAll("main h1, main h2, main h3, main h4, main h5, main h6")];
    const turns = [];
    for (const heading of headings) {
      const text = (heading.innerText || heading.textContent || "").trim();
      if (!SR_HEADING.test(text)) continue;
      // The heading sits inside the turn wrapper; that wrapper also holds the
      // message body.
      const turn = heading.parentElement;
      if (turn && !turns.includes(turn)) turns.push(turn);
    }
    return turns;
  }

  function assistantNodes() {
    const legacy = legacyAssistantNodes();
    return legacy.length ? legacy : modernAssistantNodes();
  }

  // 页面上"我发的消息"有几条：用来判定一次发送到底有没有真的发出去。
  // 它比"草稿是否离开输入框"可靠——水合抖动时草稿可能还挂着，但消息已经入列。
  function userBubbles() {
    try {
      return document.querySelectorAll("[data-message-author-role='user']").length;
    } catch (_) {
      return 0;
    }
  }

  // 轮次计数：新版页面把每一轮包在 [data-testid="conversation-turn-N"] 里，
// 比 data-message-author-role='user' 更稳定（某些布局取不到用户气泡，2026-12-03 实测 ask 为空）。
function turns() {
  try {
    return [...document.querySelectorAll("[data-testid^='conversation-turn-']")];
  } catch (_) {
    return [];
  }
}

function nodeText(node) {
    if (!node) return "";
    const clone = node.cloneNode(true);
    clone.querySelectorAll("button, nav, style, script, [class*='sr-only'], [aria-hidden='true']").forEach((el) => el.remove());
    const text = ((clone.innerText || clone.textContent || "") + "").trim();
    return text.replace(SR_HEADING, "").trim();
  }

  function lastNode() {
    const nodes = assistantNodes();
    return nodes.length ? nodes[nodes.length - 1] : null;
  }

  /**
   * 页面上最后一条用户气泡的正文。
   * 2026-12-03 实测：两个会话共用同一个 ChatGPT 页面时，另一条提问的回复可能先落地，
   * 于是「本轮」拿到的是别人的答案（把 memo 项目的 NO-GO 评审当成了自己交付的评审）。
   * 归属校验：只有当最后一问仍然是我们发出去的那条时，新出现的助手节点才算本轮回复。
   */
  function lastUserPromptText() {
    const nodes = [...document.querySelectorAll("[data-message-author-role='user']")];
    return nodes.length ? nodeText(nodes[nodes.length - 1]) : "";
  }

  function lastText() {
    return nodeText(lastNode());
  }

  // ---------- conversation lifecycle ----------

  /** The project path (/g/g-p-…/) survives new chats; a /c/<id> suffix does not. */
  function rememberProjectPath() {
    const hit = /^(\/g\/g-p-[^/]+)/.exec(location.pathname);
    if (hit) store.set(PROJECT_URL_KEY, hit[1]);
  }

  function freshChatUrl() {
    const saved = store.get(PROJECT_URL_KEY, "");
    return typeof saved === "string" && /^\/g\/g-p-[^/]+/.test(saved) ? saved : "/";  }

  function pageSaysLimit() {
    const main = document.querySelector("main") || document.body;
    if (!main) return false;
    const text = (main.innerText || main.textContent || "").slice(-20000);
    return LIMIT_RE.test(text);
  }

  function findNewChatControl() {
    const nodes = [...document.querySelectorAll("a, button, [role='button'], [role='link']")];
    return nodes.find((el) => {
      if (!visible(el)) return false;
      const label = ((el.getAttribute("aria-label") || "") + " " + (el.innerText || "")).trim().toLowerCase();
      return /新聊天|新对话|新建对话|new chat/.test(label);
    }) || null;
  }

  function isFreshThread() {
    // 关键：项目首页 /project 会显示"最近一次对话"，路径里没有 /c/ 也不代表是空白会话。
    // 必须同时满足：①路径无 /c/；②助手消息 0 条；③**用户气泡 0 条**（旧会话恢复时用户气泡必然存在）。
    if (/\/c\//.test(location.pathname || '')) return false;
    if (assistantNodes().length > 0) return false;
    try {
      if (userBubbles() > 0) return false;
    } catch (_) { /* 计不到就按"未知"处理，宁可多重试 */ }
    return true;
  }

  async function waitForFreshChat(budgetMs) {
    // 稳定期观察：ChatGPT 会在导航后 1-2 秒"异步恢复上次的会话"，
    // 因此不能只看一眼就宣布空白 —— 必须连续 3 次采样都满足条件。
    const startedAt = Date.now();
    let streak = 0;
    while (Date.now() - startedAt < budgetMs) {
      await sleep(350);
      const ok = Boolean(findComposer()) && isFreshThread() && assistantNodes().length === 0 && !isGenerating();
      streak = ok ? streak + 1 : 0;
      if (streak >= 3) return true;
    }
    return false;
  }

  /**
   * `new-chat` may need a real navigation; the page reload kills the closure that
   * owns the leased task, so park it and report after the fresh page settles.
   */
  function parkPending(task, options = {}) {
    if (!task || !task.id) return;
    try {
      store.set(PENDING_KEY, JSON.stringify({
        id: task.id,
        action: task.action === "new-chat" ? "new-chat" : "send",
        text: task.text || "",
        ts: Date.now(),
        // 只有"确定没发出去"的任务才允许重载后补发：一旦可能已经发出，补发就是重复提问。
        sentAttempted: Boolean(options && options.sentAttempted),
        reason: (options && options.reason) || "",
        // 停放格式版本：recoverPending 只认本版本写下的状态，旧版本残留一律丢弃。
        v: PENDING_SCHEMA,
      }));
    } catch (_) { /* ignore */ }
  }

  function clearPending() {
    try { store.set(PENDING_KEY, ""); } catch (_) { /* ignore */ }
  }

  async function recoverPending() {
    let pending = null;
    try { pending = JSON.parse(store.get(PENDING_KEY, "") || "null"); } catch (_) { pending = null; }
    if (!pending || !pending.id) return;
    if (Date.now() - Number(pending.ts || 0) > 180000) {
      clearPending();
      return;
    }
    const ready = await waitForFreshChat(25000);
    if (!ready) return;
    const resultUrl = "/v1/tasks/" + encodeURIComponent(pending.id) + "/result";
    // 0.7.0 起不自动恢复任何「发送」类停放任务：旧版本会把 action="send" 连同正文写进
    // localStorage，恢复它等于在「证明不了没发出去」的情况下再发一次（复核意见 2026-11-25）。
    if (pending.action === "send" || pending.v !== PENDING_SCHEMA) {
      clearPending();
      const blocked = "PENDING_SEND_DISCARDED：检测到旧版本遗留的未确认发送任务，0.7.0 不自动恢复（可能已发出）；请人工核对后重新下发。";
      try {
        await request("POST", resultUrl, { client_id: CLIENT_ID, status: "error", error: blocked, completed: true });
      } catch (_) { /* the Bridge times the task out on its own */ }
      setStatus(blocked, true);
      try { store.set(NOTE_KEY, blocked); } catch (_) { /* ignore */ }
      return;
    }
    clearPending();
    try { store.set(NOTE_KEY, "PENDING_NEWCHAT_RECOVERED：" + pending.id + " → " + location.pathname); } catch (_) { /* ignore */ }
    try {
      await request("POST", resultUrl, {
        client_id: CLIENT_ID, status: "success", reply: "新对话已就绪：" + location.pathname, completed: true
      });
      setStatus("已恢复任务 " + pending.id + "：新对话已就绪。");
    } catch (_) { /* the Bridge times the task out on its own */ }
  }

  /**
   * Open a new conversation *inside the current project* so the advisor keeps its
   * knowledge base. This is a real navigation, so the leased task is parked in GM
   * storage first and reported by `recoverPending()` on the fresh page.
   */
  async function startNewChat(quiet, task) {
    if (!quiet) setStatus("正在新开对话…");
    // 先点侧栏「新聊天」——这是唯一可靠的"新建对话"入口；
    // 直接导航到项目根会把上一个会话恢复回来，问题就发进旧线程（2026-11-24 事故）。
    const before = location.pathname || "";
    let control = findNewChatControl();
    if (control) {
      robustClick(control);
      await sleep(1200);
    }
    if (await waitForFreshChat(9000)) {
      return location.pathname;
    }
    // 还没空白：导航到项目根，再点一次「新聊天」
    parkPending(task);
    location.href = freshChatUrl();
    await sleep(2500);
    if (await waitForFreshChat(8000)) {
      clearPending();
      return location.pathname;
    }
    control = findNewChatControl();
    if (control) {
      robustClick(control);
      await sleep(1200);
      if (await waitForFreshChat(10000)) {
        clearPending();
        return location.pathname;
      }
    }
    throw new Error("新建对话失败：仍是旧会话或页面未就绪（起始路径 " + before + "，当前 " + location.pathname + "）。");
  }

  // 权限弹窗会盖住发送按钮（2026-11-24：麦克风授权弹窗导致连续 5 次点击全落空，
  // 草稿一直留在输入框，脚本又把上一轮旧回答当成新回复）。这里主动点「拒绝」。
  function dismissPermissionDialog() {
    const texts = ["拒绝", "不允许", "Deny", "Block"];
    const nodes = Array.from(document.querySelectorAll("button, [role='button'], a, span, div"));
    for (const el of nodes) {
      const label = ((el.innerText || "") + " " + (el.textContent || "")).trim();
      if (!label || label.length > 8) continue;
      if (!texts.some((t) => label === t || label === t + " ")) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 16) continue;
      const box = el.closest("[role='dialog'], dialog, div[class*='modal' i], div[class*='sheet' i]") || el.parentElement;
      const ctxText = box ? (box.innerText || "") : "";
      if (!/请求使用|想要使用|permission|microphone|麦克风|camera|摄像头/i.test(ctxText)) continue;
      try { el.click(); } catch (_) {}
      return true;
    }
    return false;
  }

  // 写入编辑器：优先用 execCommand('insertText')（会触发 beforeinput，ProseMirror 才认），
  // 失败再退回原生 setter。返回写入后输入框里的实际文本，供调用方校验。
  function typeIntoComposer(composer, text) {
    try { composer.focus(); } catch (_) {}
    let typed = false;
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(composer);
      sel.removeAllRanges();
      sel.addRange(range);
      typed = document.execCommand("insertText", false, text);
    } catch (_) { typed = false; }
    const got = (composer.textContent || "").trim();
    if (!typed || got !== text.trim()) setNativeValue(composer, text);
    return (composer.textContent || "").trim();
  }

  // ===== 发送确认（v0.7.0 三态）=====
  // 0.6.4 的教训：只要页面"看起来在动"就当成发送成功，于是把上一轮的旧回答当成本轮回复回传
  // （2026-11-24 串线事故，以及一串 WAIT_REPLY_TIMEOUT saw_new:false）。现在只认硬信号：
  //   sent                  —— 有证据证明这条消息已经进列，才允许等回复
  //   sent-but-unattributed —— 可能发出去了但证明不了归属，失败关闭，绝不回旧答案
  //   never-sent            —— 窗口内全程可见、两条信号都没有，确定没发出去

  // 输入框里的真实草稿：占位符是 p[data-placeholder]，textContent 还会带上零宽字符与换行。
  function composerText(el) {
    if (!el) return "";
    let raw = "";
    try {
      const clone = el.cloneNode(true);
      clone.querySelectorAll("[data-placeholder], [class*='placeholder'], [aria-hidden='true']")
        .forEach((n) => n.remove());
      raw = clone.innerText || clone.textContent || "";
    } catch (_) {
      raw = el.innerText || el.textContent || "";
    }
    return String(raw).replace(/[\u200b\u00a0]/g, " ").replace(/\s+/g, " ").trim();
  }

  // execCommand 没命中时 ProseMirror 的内部状态没同步，发送按钮会一直是 disabled；
  // 补一发原生 input 事件让它自己重算（Via 的 WebView 里 Event 构造器比 InputEvent 更保险）。
  function dispatchNativeInput(el, text) {
    if (!el) return;
    try {
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    } catch (_) {
      try { el.dispatchEvent(new Event("input", { bubbles: true })); } catch (_e) { /* ignore */ }
    }
    try { el.dispatchEvent(new Event("change", { bubbles: true })); } catch (_) { /* ignore */ }
  }

  function sendButtonReady(button) {
    if (!button || !visible(button)) return false;
    if (button.disabled) return false;
    return button.getAttribute("aria-disabled") !== "true";
  }

  // 轮询到按钮真的可点为止；超时返回 null，调用方**不许**乱点（点 disabled 等于没点）。
  async function waitSendButton(budgetMs) {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      const button = pickSendButton();
      if (sendButtonReady(button)) return button;
      await sleep(200);
    }
    return null;
  }

  // 用户气泡的身份：id + 前 80 字。只比总数会被虚拟列表的重挂载骗到（数量忽多忽少）。
  function userKeys() {
    const out = [];
    try {
      [...document.querySelectorAll("[data-message-author-role='user']")].forEach((node, index) => {
        const id = node.getAttribute("data-message-id") || "";
        out.push((id || "#" + index) + "|" + nodeText(node).slice(0, 80));
      });
    } catch (_) { /* ignore */ }
    return out;
  }

  function assistantIds() {
    try {
      return [...document.querySelectorAll("[data-message-author-role='assistant']")]
        .map((node) => node.getAttribute("data-message-id") || "");
    } catch (_) { return []; }
  }

  // 发送前所有 assistant 节点的正文快照。用于"新节点没有 data-message-id"时判新：
  // 只有正文既不是发送前最后一条、也不等于任何一条旧回答，才算本轮产物。
  function assistantTexts() {
    try { return assistantNodes().map((node) => nodeText(node)); } catch (_) { return []; }
  }

  // 本轮提问对应的那条回答节点：先找"发送后新出现的 user 气泡"，再取文档顺序里它后面的
  // 第一条 assistant。虚拟列表会把旧节点整片卸载（数量能从 6 掉到 4），所以不能用节点序号
  // 或总数当身份判据；只有"跟着这条新提问走"的节点才属于本轮。
  function replyNodeForNewTurn(base) {
    try {
      const known = new Set(base.userKeys || []);
      const bubbles = [...document.querySelectorAll("[data-message-author-role='user']")];
      let anchorIndex = -1;
      let anchorNode = null;
      bubbles.forEach((node, index) => {
        const id = node.getAttribute("data-message-id") || "";
        const key = (id || "#" + index) + "|" + nodeText(node).slice(0, 80);
        if (!known.has(key)) {
          anchorIndex = index;
          anchorNode = node;
        }
      });
      if (anchorIndex < 0 || !anchorNode) return null;
      const all = [...document.querySelectorAll("[data-message-author-role]")];
      for (const node of all) {
        if (node.getAttribute("data-message-author-role") !== "assistant") continue;
        if (anchorNode.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) return node;
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  // 发送前的基线：只记"点之前页面上已经有什么"，用来判断点完之后出现的东西是不是本轮产物。
  function takeSendBaseline() {
    const last = lastNode();
    return {
      convId: conversationId(),
      path: location.pathname || "",
      draft: composerText(findComposer()),
      userKeys: userKeys(),
      userCount: userBubbles(),
      assistantCount: assistantNodes().length,
      turnCount: turns().length,
      assistantIds: assistantIds(),
      assistantTexts: assistantTexts(),
      lastId: last ? (last.getAttribute("data-message-id") || "") : "",
      lastText: nodeText(last),
      at: Date.now(),
    };
  }

  // 点击之后 20 秒内只认两条硬信号；其余一律算"可能发了"。
  async function observeSend(base, budgetMs) {
    const deadline = Date.now() + budgetMs;
    const before = new Set(base.userKeys || []);
    let sawHidden = document.visibilityState !== "visible";
    let sawGenerating = false;
    // 切走/后台时 WebView 会节流 setTimeout，循环可能几十秒才转一圈（2026-11-24 实测：一次
    // 任务因此 300 秒超时、什么都没上报）。所以"页面被切走"必须能独立打断等待并立刻收尾。
    let onHidden = null;
    const hiddenSeen = new Promise((resolve) => { onHidden = resolve; });
    const watchHidden = () => {
      if (document.visibilityState === "visible") return;
      sawHidden = true;
      if (onHidden) onHidden("hidden");
    };
    document.addEventListener("visibilitychange", watchHidden);
    const poll = (async () => {
      while (Date.now() < deadline) {
        if (document.visibilityState !== "visible") sawHidden = true;
        if (generatingNow()) sawGenerating = true;
        // ① 出现了本轮新的用户气泡（按 id+文本绑定，不看总数）
        const fresh = userKeys().filter((key) => !before.has(key));
        if (fresh.length > 0) {
          return { state: "sent", reason: "user_bubble_appeared", detail: { fresh: fresh.slice(0, 2) } };
        }
        // ② 草稿真的离开了输入框（输入框还在，不是被卸载）
        const box = findComposer();
        if (base.draft && box && !composerText(box)) {
          return { state: "sent", reason: "draft_cleared", detail: {} };
        }
        // 时钟漂移检测：Via 把页面切到后台时不一定派发 visibilitychange（2026-11-24 实测：
        // 按 HOME、切标签页都不派发），但定时器一定会被节流。一次 tick 被拖过 8 秒，
        // 就等于"这段时间里页面发生了什么我没看见"——按失败关闭，绝不猜。
        const tickAt = Date.now();
        await sleep(SEND_POLL_MS);
        const tickGap = Date.now() - tickAt;
        if (tickGap > SEND_STALL_MS) {
          return { state: "sent-but-unattributed", reason: "stalled", detail: { gap_ms: tickGap } };
        }
      }
      return null;
    })();
    const raced = await Promise.race([poll, hiddenSeen]);
    document.removeEventListener("visibilitychange", watchHidden);
    if (raced && raced.state) return raced;
    if (raced === "hidden") {
      // 还没等到硬信号页面就被切走：观察不可信，按"可能已提交"收尾，禁止补点。
      return {
        state: "sent-but-unattributed", reason: "unobservable",
        detail: { url: location.pathname, hidden: true, waited_ms: Date.now() - (deadline - budgetMs) },
      };
    }
    const last = lastNode();
    const box = findComposer();
    const draftNow = composerText(box);
    const convNow = conversationId();
    const detail = {
      url: location.pathname,
      conv_before: base.convId,
      conv_now: convNow,
      conv_same: convNow === base.convId,
      users_before: (base.userKeys || []).length,
      users_now: userKeys().length,
      users_same: userKeys().length === (base.userKeys || []).length,
      assistants_before: base.assistantCount,
      assistants_now: assistantNodes().length,
      last_changed: nodeText(last) !== base.lastText,
      draft_intact: Boolean(base.draft) && draftNow === base.draft,
      draft_len_now: draftNow.length,
      saw_generating: sawGenerating,
      saw_hidden: sawHidden,
      generating: generatingNow(),
      composer: Boolean(box),
      hidden: document.visibilityState !== "visible",
      waited_ms: budgetMs,
    };
    const unsure = (reason) => ({ state: "sent-but-unattributed", reason, detail });
    // ① 页面在生成 / 上一条回答变了：很可能发出去了，但这不是"本轮"的证据。
    if (detail.generating || sawGenerating) return unsure("generating");
    if (detail.last_changed) return unsure("assistant_changed");
    // ② 窗口里页面被切走/看不见：观察不可信，按"可能发了"处理，禁止重发。
    if (sawHidden) return unsure("unobservable");
    if (!box) return unsure("composer_gone");
    // ③ 只有拿到"确实没提交"的正向证据才敢报 never-sent：草稿原样留在框里（提交必然清空）、
    // 会话没变、没有新的用户气泡、全程可见且没进入生成。任何一条不成立都降级成不确定。
    if (detail.draft_intact && detail.conv_same && detail.users_same) {
      return { state: "never-sent", reason: "not_submitted", detail };
    }
    return unsure("unknown_delivery");
  }

  function sendFailure(label, outcome) {
    const error = new Error(
      "[" + SCRIPT_BUILD + "] " + label + (outcome.reason || "unknown") + "｜" + JSON.stringify(outcome.detail || {})
    );
    error.code = outcome.state;
    return error;
  }

  // never-sent 不再自动补点：DOM 没变化只是"缺少已提交的证据"，不是"没提交"的证据
  // （复核意见 2026-11-25：提交已触发但 user 气泡/草稿更新滞后时，三项同时成立仍会误判）。
  // 需要重发时由操作者核对后重新下发任务，客户端绝不自行点第二次。

  async function submitPrompt(text, budgetMs, opts = {}) {
    const resendOnly = Boolean(opts && opts.resendOnly);
    const composer = findComposer();
    if (!composer) throw new Error("找不到输入框：页面可能未登录、未加载完，或聊天界面已改版。");
    // 注意：这里**不**因为看到「上限」横幅就直接放弃。
    // 2026-11-23 实测：页面上可能残留旧横幅/提示，但发送其实正常；
    // 先按"真发一次"处理，发不出去再根据"有没有新的用户气泡"来判定到底是什么错。

    dismissPermissionDialog();
    await sleep(150);

    // 基线必须在写入之前拍：写入之后草稿就是本轮内容，再拍等于拿自己当参照。
    const base = takeSendBaseline();
    if (resendOnly) {
      // 只补点发送的模式：框里应该还是本轮草稿，改写过的说明现场变了，直接不点。
      const draftNow = composerText(findComposer());
      const head = String(text || "").replace(/\s+/g, " ").trim().slice(0, 24);
      if (!draftNow || (head && !draftNow.startsWith(head))) {
        return { state: "never-sent", reason: "draft_lost", reply: "", detail: { url: location.pathname } };
      }
      base.draft = draftNow;
    } else {
      typeIntoComposer(composer, text);
      // 写入后补发原生 input 事件，再轮询发送按钮直到可用（0.6.4 只盲等 3 秒就点）。
      dispatchNativeInput(composer, text);
      await sleep(250);
      const want = String(text || "").replace(/\s+/g, " ").trim();
      const got = composerText(findComposer());
      if (want && got.length < Math.floor(want.length * 0.9)) {
        // 长文本（3.5k 字）在 contenteditable 里偶尔被吞：退回原生 setter 再补一次事件。
        setNativeValue(composer, text);
        dispatchNativeInput(composer, text);
        await sleep(250);
      }
      base.draft = composerText(findComposer());
      if (!base.draft) {
        return { state: "never-sent", reason: "draft_empty", reply: "", detail: { url: location.pathname, want_len: want.length } };
      }
    }

    // 页面不可见时不点：点了也观察不到结果，只会制造"可能已提交"的不确定态。
    if (document.visibilityState !== "visible") {
      return {
        state: "never-sent", reason: "page_hidden_before_click", reply: "",
        detail: { url: location.pathname, draft_len: base.draft.length },
      };
    }
    // 只点一次：按钮没就绪就不点（点 disabled 等于没点，还会在 Via 里留下幽灵点击）。
    const button = await waitSendButton(SEND_BUTTON_READY_MS);
    if (!button) {
      // 「按钮一直不可点 + 页面自己说上下文满了」是一组确定的证据，单独报出来，
      // 好让操作者知道该新建对话，而不是怀疑脚本坏了。
      const limit = pageSaysLimit();
      return {
        state: "never-sent", reason: limit ? "chat_limit" : "send_button_not_ready", reply: "",
        detail: { url: location.pathname, draft_len: base.draft.length, composer: Boolean(findComposer()), limit },
      };
    }
    robustClick(button);
    const outcome = await observeSend(base, SEND_SIGNAL_TIMEOUT_MS);
    if (outcome.state !== "sent") {
      return { state: outcome.state, reason: outcome.reason, reply: "", detail: outcome.detail || {} };
    }
    setStatus("已确认发出，等待回复…");
    return {
      state: "sent",
      reply: await waitForReply(base, budgetMs, { ...opts, sentText: text }),
      reason: outcome.reason,
      detail: outcome.detail || {},
    };
  }

  // 只有归因可信之后才等回复（沿用 0.6.4 的循环，基线取自"点击那一刻"）。
  async function waitForReply(base, budgetMs, opts = {}) {
    const baselineCount = base.assistantCount;
    const baselineIds = new Set((base.assistantIds || []).filter(Boolean));
    const startConvId = base.convId;
    const startPath = base.path || "";
    const expectFresh = Boolean(opts && opts.expectFresh);
    const startedAt = Date.now();
    let sawNew = false;
    let sawGeneration = false;
    let previous = "";
    let stableSince = 0;

    // 同样要防节流：切走之后定时器被压到很慢，等待会一路拖到任务超时且无法上报。
    let onHidden = null;
    const hiddenSeen = new Promise((resolve) => { onHidden = resolve; });
    const watchHidden = () => {
      if (document.visibilityState !== "visible" && onHidden) onHidden("hidden");
    };
    document.addEventListener("visibilitychange", watchHidden);
    const poll = (async () => {
    while (Date.now() - startedAt < budgetMs) {
      const tickAt = Date.now();
      await sleep(500);
      const tickGap = Date.now() - tickAt;
      if (tickGap > SEND_STALL_MS) {
        const stalled = new Error("SENT_BUT_UNATTRIBUTED[tick_gap]：轮询间隔被拖慢 " + tickGap + "ms（疑似主线程阻塞或页面切走），无法确认这一轮回复归谁。");
        stalled.code = "sent-but-unattributed";
        throw stalled;
      }
      // 最强判据优先：跟着"发送后新出现的用户气泡"走的那条助手节点就是本轮回复。
      // 它不依赖正文是否与历史不同——同一会话里回答两次「收到」时，正文判新会失败（实测 2026-12-03）。
      const anchoredNode = replyNodeForNewTurn(base);
      const node = anchoredNode || lastNode();
      const current = nodeText(node);
      const currentId = node ? (node.getAttribute("data-message-id") || "") : "";
      // 回声判据：页面刚重载/刚唤醒时，新助手节点可能还没挂上，此时 lastNode() 会拿到
      // 本轮用户气泡的容器，正文正好等于刚发出去的提示词。把用户自己的话当成回复回传
      // 是最危险的假成功（2026-12-01 实测：休眠唤醒后的第一条任务把 prompt 原样当 reply），
      // 所以只要"回复 == 提问"就继续等；等到回声窗口用完仍相等，宁可判失败。
      const flat = (v) => String(v || "").replace(/\s+/g, " ").trim();
      const sentFlat = flat(opts && opts.sentText);
      const currentFlat = flat(current);
      const echoesPrompt =
        Boolean(sentFlat) &&
        Boolean(currentFlat) &&
        (currentFlat === sentFlat || (currentFlat.length >= 8 && sentFlat.startsWith(currentFlat)));
      if (echoesPrompt && Date.now() - startedAt < Math.min(ECHO_WINDOW_MS, Math.floor(budgetMs / 2))) {
        previous = "";
        stableSince = 0;
        continue;
      }
      // 归属校验：页面上的最后一问必须仍然是本轮提问，否则新出现的助手节点是别人的答案。
      // 2026-12-03 实测：两个会话共用同一个页面时，另一项目的回复先落地，被当成了本轮的评审结果。
      // 不满足就继续等，等到超时按"未归因"失败——绝不回传别人的内容。
      const sentHead = sentFlat.slice(0, 24);
      if (sentHead) {
        const lastAsk = flat(lastUserPromptText());
        // 取不到用户气泡时 lastAsk 为空：不能无限等，交给轮次/新节点判据把关。
        if (lastAsk && !lastAsk.startsWith(sentHead)) {
          previous = "";
          stableSince = 0;
          continue;
        }
      }
      // 身份判据：优先 data-message-id；该属性缺失时（新版页面实测为空），
      // 退回"节点序号 >= 发送前节点数"——发送前 baseline 为 0 时任何节点都算新。
      // 生成生命周期：本轮必须观察到"生成中"出现，随后结束。
      const busy = generatingNow();
      if (busy) sawGeneration = true;
      // 会话变了（新会话/跳走）→ 归属不可信，直接失败，绝不回传旧内容。
      const convNow = conversationId();
      const concrete = (v) => /[0-9a-fA-F-]{8,}/.test(v || "");
      if (concrete(startConvId) && concrete(convNow) && convNow !== startConvId) {
        // 从一个具体会话跳到另一个具体会话：归属不可信，直接失败。
        const moved = new Error("THREAD_CHANGED：发送后会话已切换（" + startConvId + " → " + convNow + "）。");
        moved.code = "thread_changed";
        throw moved;
      }
      if (!concrete(startConvId) && concrete(convNow)) {
        // 从"新聊天"发出的第一条消息：按钮点击后会新建会话，属正常；
        // 此时整页都是新内容，把基线重置为空，避免沿用旧的节点计数。
        baselineIds.clear();
      }
      const allNow = assistantNodes();
      // 归属三级判据（越往前越可信）：
      //   1) 节点位于"发送后新出现的 user 气泡"之后 —— 跟着本轮提问走，不受虚拟列表卸载影响；
      //   2) 新出现的 data-message-id；
      //   3) 正文判新（与发送前最后一条不同、且不属于任何旧回答）+ 本轮确实见过生成中。
      // 2026-11-24 实测：新生成节点没有 data-message-id、而页面上别的节点有 id，
      // 且虚拟列表把 6 条卸载成 4 条（序号判据失效），长回答因此被拖到 180 秒超时后丢弃。
      const knownTexts = base.assistantTexts || [];
      const textIsNew = Boolean(current) && current !== base.lastText && !knownTexts.includes(current);
      // 新对话里发出的第一条：发送前页面上一个助手节点都没有，此时任何助手节点都只可能是本轮产生的，
      // 不需要再要求"看见过生成中"（短回答 2 个字时生成态一闪而过，实测会因此被误判成未归因）。
      const freshThread = baselineCount === 0 && !knownTexts.length;
      // 轮次变多 = 页面多了一轮问答；用户气泡选择器失效时这是唯一可用的新证据。
      const turnGrew = turns().length > Number(base.turnCount || 0);
      const idIsNew = Boolean(anchoredNode) || freshThread || (turnGrew && Boolean(current)) || (currentId && !baselineIds.has(currentId)) || (textIsNew && sawGeneration);
      if (!idIsNew) {
        // 文本快照单独不可靠：页面虚拟化时旧回答会在我取快照之后才重新挂载，
        // 长回答尤其明显（2026-11-24：顾问的技术答案被上一轮 NO-GO 评审顶替）。
        continue;
      }
      sawNew = true;
      // 期望"新开线程"却仍停在原会话 URL：说明提问落进了旧会话，直接判错，
      // 绝不把旧会话最后一条回答当成新回复（2026-11-24 串线事故）。
      if (expectFresh && startPath && location.pathname === startPath && Date.now() - startedAt > 1500) {
        const wrong = new Error("WRONG_THREAD：提问落回了原会话（路径未变化：" + startPath + "）。");
        wrong.code = "wrong_thread";
        throw wrong;
      }
      // The send is silently refused when the conversation is full; fail fast
      // so the caller can open a new chat instead of burning the whole timeout.
      // 只有"确实没发出去 + 页面喊上限"才算对话已满；已经发出去了就安静等回复。
      if (userBubbles() <= base.userCount && Date.now() - startedAt > 12000 && pageSaysLimit()) {
        const limitError = new Error("CHAT_LIMIT：发送被拒绝，当前对话已达上下文或消息上限。");
        limitError.code = "chat_limit";
        throw limitError;
      }
      // 发送本身已经确认过（草稿离开输入框），所以这里不再强依赖"比基线多一条"：
      // 这个 WebView 的节点计数/文本会抖动，旧逻辑（sawNew + 2.6 秒静默）在新建对话后
      // 常常一次都凑不齐，最后只能超时（2026-11-19 实测）。
      // 新判据：最后一条有正文 + 当前不在生成 + 正文稳定 1.2 秒。
      const generating = isGenerating();
      if (current) {
        if (current !== previous) {
          previous = current;
          stableSince = Date.now();
        } else if (!generating && stableSince && Date.now() - stableSince >= 1200) {
          return current.slice(0, MAX_REPLY_CHARS);
        }
      }
    }
      return null;
    })();
    const raced = await Promise.race([poll, hiddenSeen]);
    document.removeEventListener("visibilitychange", watchHidden);
    if (raced === "hidden") {
      const hiddenErr = new Error("SENT_BUT_UNATTRIBUTED[visibility_hidden]：等待回复期间页面被切走，无法确认这一轮回复归谁。");
      hiddenErr.code = "sent-but-unattributed";
      throw hiddenErr;
    }
    if (raced) return raced;
    const diag = JSON.stringify({
      url: location.pathname,
      ask: String(lastUserPromptText() || '').replace(/\s+/g, ' ').trim().slice(0, 24),
      sent: String((opts && opts.sentText) || '').replace(/\s+/g, ' ').trim().slice(0, 24),
      cur: String(lastText() || '').replace(/\s+/g, ' ').trim().slice(0, 24),
      assistants: assistantNodes().length,
      baseline: baselineCount,
      saw_new: sawNew,
      last_len: lastText().length,
      generating: isGenerating(),
      composer: Boolean(findComposer()),
      limit: pageSaysLimit()
    });
    // 发送本身已确认，但拿不到"这一轮"的归属：按失败关闭处理，绝不回传旧内容。
    const timeout = new Error("SENT_BUT_UNATTRIBUTED：已确认发出，但超时没拿到本轮回复的归属。" + diag);
    timeout.code = "sent-but-unattributed";
    throw timeout;
  }

  function pageState() {
    return "ready=" + (findComposer() ? 1 : 0) +
      "&generating=" + (isGenerating() ? 1 : 0) +
      "&limit=" + (pageSaysLimit() ? 1 : 0) +
      "&v=" + encodeURIComponent(SCRIPT_VERSION) +
      // 版本号不能标识字节（同一个 0.7.0 曾对应多个构建），所以把构建标识一起带上，
      // 服务端会把它存进客户端快照并通过 /v1/status 暴露出来。
      "&build=" + encodeURIComponent(SCRIPT_BUILD) +
      "&page=" + encodeURIComponent(location.origin + location.pathname);
  }

  async function processTask(task) {
    if (!task || !task.id || typeof task.text !== "string") throw new Error("Bridge 下发的任务格式无效。");
    if (task.text.length > MAX_TEXT_CHARS) throw new Error("任务文本超过上限。");

    // `new-chat` is a control task: no prompt, just leave a blank conversation
    // behind so the next `send` starts with a clean context window.
    if (task.action === "probe") {
      // Report how much text the open conversation actually holds, so the caller
      // can calibrate "the context window is full" against a real number.
      const main = document.querySelector("main") || document.body;
      const text = (main && (main.innerText || main.textContent)) || "";
      const reply = JSON.stringify({
        url: location.pathname,
        chars: text.length,
        users: document.querySelectorAll("[data-message-author-role='user']").length,
        assistants: assistantNodes().length,
        // 诊断用：最后一条助手消息抽出来的文本有多长、开头是什么、生成态判定结果。
        last_len: lastText().length,
        last_head: lastText().slice(0, 80),
        generating: isGenerating(),
        composer: Boolean(findComposer()),
        limit: pageSaysLimit(),
        version: SCRIPT_VERSION,
        build: SCRIPT_BUILD,
        status: lastStatusText,
        note: (typeof store !== "undefined" && store.get(NOTE_KEY, "")) || "",
      });
      await request("POST", "/v1/tasks/" + encodeURIComponent(task.id) + "/result", {
        client_id: CLIENT_ID, status: "success", reply, completed: true
      });
      return;
    }

    if (task.action === "new-chat") {
      setStatus("领取任务 " + task.id + "，正在新建对话…");
      try {
        const path = await startNewChat(false, task);
        const newId = (/\/(?:g\/[^/]+\/)?c\/([0-9a-fA-F-]{8,})/.exec(path || "") || [])[1] || conversationId() || "";
        await request("POST", "/v1/tasks/" + encodeURIComponent(task.id) + "/result", {
          client_id: CLIENT_ID, status: "success", reply: "新对话已就绪：" + path, completed: true,
          // 新建对话就是换了会话：显式上报新 id，Bridge 在这里更新会话绑定。
          conversation_id: newId, conversation_url: path || ""
        });
        setStatus("任务 " + task.id + "：新对话已就绪。");
      } catch (err) {
        const message = String((err && err.message) || err);
        try {
          await request("POST", "/v1/tasks/" + encodeURIComponent(task.id) + "/result", {
            client_id: CLIENT_ID, status: "error", error: message, completed: true
          });
        } catch (_) { /* the Bridge will time the task out on its own */ }
        setStatus(message, true);
      }
      return;
    }

    const budget = Math.max(15000, Math.min(
      REPLY_TIMEOUT_MS,
      (task.timeout_seconds ? task.timeout_seconds * 1000 : REPLY_TIMEOUT_MS) - REPLY_GRACE_MS
    ));
    setStatus("领取任务 " + task.id + "，正在提交…");
    try {
      const outcome = await submitPrompt(task.text, budget);
      // 复核意见（2026-11-25）：任何"没确认发出"的结果都不自动再点一次——
      // 换会话重发与补点同样缺独立证据，一律交人工核对后重新下发。
      if (outcome.state === "never-sent") {
        if (outcome.reason === "chat_limit") {
          throw sendFailure(
            "CHAT_LIMIT：当前会话上下文已满，发送按钮不可用，本轮没有提交（请先新建对话再重新下发）；",
            outcome
          );
        }
        throw sendFailure(
          "NOT_SUBMITTED：未确认发出，按策略不自动重发（请核对页面后重新下发任务）；",
          outcome
        );
      }
      if (outcome.state === "sent-but-unattributed") {
        // 可能已经发出去了，但证明不了归属：失败关闭，绝不把旧回答当新回复回传。
        throw sendFailure("SENT_BUT_UNATTRIBUTED：", outcome);
      }
      if (outcome.state !== "sent") throw sendFailure("SEND_FAILED：", outcome);
      const reply = outcome.reply;
      await request("POST", "/v1/tasks/" + encodeURIComponent(task.id) + "/result", {
        client_id: CLIENT_ID, status: "success", reply, completed: true
      });
      setStatus("任务 " + task.id + " 已回传（" + reply.length + " 字）。");
    } catch (err) {
      const message = String((err && err.message) || err);
      try {
        await request("POST", "/v1/tasks/" + encodeURIComponent(task.id) + "/result", {
          client_id: CLIENT_ID, status: "error", error: message, completed: true
        });
      } catch (_) { /* the Bridge will time the task out on its own */ }
      setStatus(message, true);
    }
  }

  async function pollOnce() {
    // 不是 owner 的标签页只待机，绝不领任务（避免"旧会话标签页"领走提问）。
    if (!ownsOrStale()) {
      setStatus("待机：另一个标签页正在服务");
      return;
    }
    claimOwner(false);
    if (sleeping) return;
    if (!enabled || busy || document.visibilityState === "prerender") return;
    busy = true;
    try {
      const data = await request("GET", "/v1/tasks/next?client_id=" + encodeURIComponent(CLIENT_ID) + "&conv=" + encodeURIComponent(conversationId() || "") + "&" + pageState());
      if (data.action === "sleep" && data.sleep_url) {
        enterSleep(data.sleep_url);
        return;
      }
      // 会话隔离：队首任务属于另一个会话的对话时，先跳回去再领任务，
      // 绝不把提问塞进别人正在聊的对话里。
      // 页面当前对话属于别的会话：新建一个对话，等 bridge 把归属改到本会话后再领取任务。
      // 项目里的新对话 URL 常常还停在 /g/<id>/project（拿不到 /c/<id>），所以不按 URL 切。
      if (data.switch_conversation) {
        const target = data.switch_conversation;
        if (target.mode === "new-chat") {
          const now = Date.now();
          if (now - lastNewChatAt < NEW_CHAT_MIN_GAP_MS) return;
          lastNewChatAt = now;
          setStatus("页面属于其他会话：先新建对话再执行…");
          try {
            await request("POST", "/v1/tasks", {
              action: "new-chat",
              session_id: target.session_id || "",
              client_id: CLIENT_ID
            });
          } catch (err) {
            setStatus("新建对话任务提交失败：" + String((err && err.message) || err).slice(0, 40), true);
          }
          return;
        }
        if (target.id) {
          setStatus("任务 " + (target.task_id || "") + " 属于另一个会话：切回它绑定过的对话…");
          try {
            location.replace(target.url || "/c/" + target.id);
          } catch (_) {
            setStatus("切换对话失败：请手动打开 " + (target.url || target.id), true);
          }
          return;
        }
        return;
      }
      if (data.task) {
        await processTask(data.task);
      } else {
        setStatus("Bridge 在线，等待任务。");
      }
    } catch (err) {
      setStatus(String((err && err.message) || err), true);
    } finally {
      busy = false;
    }
  }

  /**
   * 进入休眠：清掉轮询定时器，把本标签页交给 Bridge 的空白页托管。
   * 空白页只挂一个长轮询等唤醒信号，因此这里之后不再有定时心跳；
   * 不碰 cookie / 登录态，唤醒时页面重新加载、脚本随 start() 重新拉起轮询。
   */
  function enterSleep(sleepUrl) {
    sleeping = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    setStatus("已休眠：轮询已停止，新任务会自动唤醒。");
    try {
      location.replace(sleepUrl);
    } catch (_) {
      setStatus("休眠页跳转失败；轮询已停止，需要手动打开 ChatGPT。", true);
    }
  }

  async function checkConnection() {
    try {
      const health = await request("GET", "/v1/health");
      setStatus("Bridge 在线（" + (health.status || "ok") + " / " + (health.protocol || "v1") + "）。");
      return true;
    } catch (err) {
      setStatus(String((err && err.message) || err), true);
      return false;
    }
  }

  // Collapsed by default: the page belongs to ChatGPT, not to this tool, so we
  // only show a small pill that mirrors status. Clicking it opens the details.
  function buildPanel() {
    if (panel || !document.body) return;
    panel = document.createElement("div");
    panel.id = "dsh-gpt-bridge-panel";
    panel.style.cssText = [
      "position:fixed", "right:10px", "bottom:10px", "z-index:2147483647",
      "display:flex", "flex-direction:column", "align-items:flex-end", "gap:6px",
      "font:12px/1.45 Arial,sans-serif"
    ].join(";");

    pill = document.createElement("button");
    pill.type = "button";
    pill.textContent = "DSH ↔ GPT";
    pill.style.cssText = [
      "padding:5px 10px", "border:1px solid #888", "border-radius:14px",
      "background:#fff", "color:#222", "box-shadow:0 2px 8px #0003",
      "font:12px/1.2 Arial,sans-serif", "cursor:pointer", "max-width:220px",
      "overflow:hidden", "text-overflow:ellipsis", "white-space:nowrap"
    ].join(";");
    pill.onclick = () => setExpanded(true);

    body = document.createElement("div");
    body.style.cssText = [
      "width:240px", "padding:10px", "border:1px solid #888", "border-radius:10px",
      "background:#fff", "color:#222", "box-shadow:0 2px 12px #0003",
      "display:none"
    ].join(";");

    const title = document.createElement("div");
    title.textContent = "DSH ↔ GPT Bridge v" + SCRIPT_VERSION;
    title.style.cssText = "font-weight:bold;margin-bottom:6px;cursor:pointer";
    title.title = "点击收起";
    title.onclick = () => setExpanded(false);
    statusNode = document.createElement("div");
    statusNode.textContent = "状态：初始化…";
    statusNode.style.cssText = "overflow-wrap:anywhere;margin-bottom:8px";
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:6px";
    const check = document.createElement("button");
    check.textContent = "检查连接";
    check.onclick = checkConnection;
    const toggle = document.createElement("button");
    toggle.textContent = enabled ? "暂停" : "启动";
    toggle.onclick = () => {
      enabled = !enabled;
      store.set(STATE_KEY, enabled);
      toggle.textContent = enabled ? "暂停" : "启动";
      setStatus(enabled ? "已启动轮询。" : "已暂停轮询。");
    };
    closeButton = document.createElement("button");
    closeButton.textContent = "收起";
    closeButton.onclick = () => setExpanded(false);
    [check, toggle, closeButton].forEach((button) => {
      button.style.cssText = "flex:1;padding:5px;border:1px solid #aaa;border-radius:6px;background:#f6f6f6;color:#222";
      row.appendChild(button);
    });
    body.append(title, statusNode, row);
    panel.append(body, pill);
    document.body.appendChild(panel);
    setExpanded(false);
  }

  function setExpanded(next) {
    expanded = Boolean(next);
    if (!panel) return;
    if (body) body.style.display = expanded ? "block" : "none";
    if (pill) pill.style.display = expanded ? "none" : "inline-block";
    if (expanded) refreshPill();
  }

  // The pill carries the same information in one line: state + short status.
  function refreshPill() {
    if (!pill) return;
    const text = (statusNode && statusNode.textContent) || "";
    const short = text.replace(/^状态：/, "").slice(0, 22);
    const bad = pill.dataset.bad === "1";
    pill.textContent = "DSH ↔ GPT · " + (enabled ? short : "已暂停");
    pill.style.borderColor = bad ? "#d33" : "#888";
    pill.style.color = bad ? "#b00" : "#222";
  }

  function start() {
    claimOwner(true);
    sleeping = false;
    buildPanel();
    rememberProjectPath();
    recoverPending().catch(() => {});
    checkConnection();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(pollOnce, POLL_INTERVAL_MS);
    if (typeof GM_registerMenuCommand === "function") {
      try {
        GM_registerMenuCommand("DSH Bridge：检查连接", checkConnection);
        GM_registerMenuCommand("DSH Bridge：立即轮询", pollOnce);
        GM_registerMenuCommand("DSH Bridge：新建对话", () => {
          startNewChat(false).catch((err) => setStatus(String((err && err.message) || err), true));
        });
        GM_registerMenuCommand("DSH Bridge：暂停/启动", () => {
          enabled = !enabled;
          store.set(STATE_KEY, enabled);
          setStatus(enabled ? "已启动。" : "已暂停。");
        });
      } catch (_) { /* menu integration is optional */ }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
