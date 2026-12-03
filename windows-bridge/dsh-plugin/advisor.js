/**
 * 统一 advisor 入口 —— 只做「后端适配」，不复制 advisor-toggle 的门禁/授权逻辑。
 *
 * 两条后端：
 *  - inproc   ：DSH 进程内直接用 llm 服务（ctx.get('llm')）发一次模型调用拿裁决，
 *               不碰模拟器、不占页面、不消耗 ChatGPT 的上下文。
 *  - ldplayer ：复用本插件的 Bridge 任务队列，由雷电模拟器里 Via + chatgpt.com 页面出裁决。
 *
 * 默认 auto：先探 inproc 的真实可用性（llm 服务在、有已挂载 provider、当前会话路由能解析出
 * 调用配置），可用就走 inproc；不可用才落到 ldplayer，并把「已改走雷电桥，原因：…」写进正文。
 * actual_backend 永远是真实走的那条后端，不允许静默降级。
 *
 * 工具名冲突：advisor-toggle 也注册 advisor_ask/plan/review，检测到它已存在时本插件自动改成
 * advisor_unified_ask/plan/review（签名与返回结构保持一致），避免注册期互相覆盖。
 */
import fs from "node:fs";
import path from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";

/** 只解析回复前 8 行；结尾用「后面不能紧跟字母」，允许 VERDICT: HOLD1 这类粘连。 */
const VERDICT_RE =
  /^\s*[>*`_\-\s]*VERDICT\s*\**\s*[:：]\s*\**\s*(GO|HOLD|NO-GO|NOGO)(?![A-Za-z])/i;

// 消息构造：缺 source.kind 会被下游 pre-step 包装读爆，所以一律带上。
let createUserMessage = null;
let createSystemMessage = null;
try {
  const mod = await import("@deepseek-ai/dsh-llm");
  if (typeof mod.createUserMessage === "function") createUserMessage = mod.createUserMessage;
  if (typeof mod.createSystemMessage === "function") createSystemMessage = mod.createSystemMessage;
} catch {
  /* 拿不到就用手写对象，关键字段一样不少 */
}

const SOURCE = { kind: "plugin:ldplayer-bridge" };

function userMessage(text, extra = {}) {
  const content = [{ type: "text", text }];
  return createUserMessage
    ? createUserMessage({ content, source: { ...SOURCE, ...extra } })
    : { role: "user", content, source: { ...SOURCE, ...extra } };
}

function systemMessage(text, extra = {}) {
  const content = [{ type: "text", text }];
  return createSystemMessage
    ? createSystemMessage({ content, source: { ...SOURCE, ...extra } })
    : { role: "system", content, source: { ...SOURCE, ...extra } };
}

// 严格格式没命中时的兜底：模型很爱写 `HOLD：…` / `**GO**` / `结论：NO-GO`。
// 只在回复的**开头几行**里认这种「行首就是裁决词」，避免把正文里的 "GO 不成立" 误当裁决。
const LENIENT_RE = /^\s*(?:[>*`#_\-\s]*(?:结论|裁决|verdict)\s*[:：]?\s*)?[>*`#_\-\s]*\**(GO|HOLD|NO-GO|NOGO)\b/i;

export function parseVerdict(reply) {
  const head = String(reply || "").slice(0, 600);
  const lines = head.split(/\r?\n/).slice(0, 8);
  for (const line of lines) {
    const match = VERDICT_RE.exec(line);
    if (match) {
      const raw = match[1].toUpperCase();
      return raw === "NOGO" ? "NO-GO" : raw;
    }
  }
  for (const line of lines.slice(0, 3)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = LENIENT_RE.exec(trimmed);
    if (match) {
      const raw = match[1].toUpperCase();
      return raw === "NOGO" ? "NO-GO" : raw;
    }
  }
  return "";
}

const FORMAT_REMINDER = [
  "［回复格式·必须遵守］",
  "第 1 行只能是下面三行之一，逐字符照抄，不要加粗、不要加标点、不要写「裁决：」：",
  "VERDICT: GO",
  "VERDICT: HOLD",
  "VERDICT: NO-GO",
  "从第 2 行开始写正文。这一行缺失或写错，这次评审就会被系统判为失败。",
].join("\n");

const FORMAT_RULES = [
  "输出格式（必须严格遵守，系统只解析前 8 行）：",
  "第一行只写裁决，且只写下面三个之一，这一行不得出现其它文字、标点或说明：",
  "VERDICT: GO",
  "VERDICT: HOLD",
  "VERDICT: NO-GO",
  "第二行起写正文，可用 Markdown。",
  "反例（会被判为「无结论」）：`HOLD：…`、`结论：GO`、`**NO-GO** 理由…`；VERDICT 三个字母必须大写，后面跟英文冒号和空格。",
  "",
  "裁决含义：",
  "- GO：可以照这个方案动手 / 这次交付可以接收 / 这个问题按下面说的做即可。",
  "- HOLD：资料不足或关键事实没核实，请列出还缺什么证据、需要怎么验证。",
  "- NO-GO：方案有明确缺陷，逐条写清必须改什么，改完再评审。",
  "",
  "铁律：不要为了讨好而给 GO；拿不准就是 HOLD，并说清缺什么。不要执行任何写操作。",
].join("\n");

const PHASE_RULES = {
  ask: [
    "本轮是「咨询」：对方问的是一个技术或方案问题，不是要你授权执行。",
    "给出你建议的做法、取舍和主要风险；裁决表示「这个做法值不值得采用」。",
  ].join("\n"),
  plan: [
    "本轮是「方案评审」：对方准备动手，方案里有已核实的事实与未确认的点。",
    "按最强反对者的角度做对抗审查：安全问题、越权、数据丢失、不可逆操作、没验证的断言、维护成本。",
    "如果给了「允许写入的路径」或「是否允许跑命令」，还要检查方案是否越界；越界必须 NO-GO 并指出越界点。",
  ].join("\n"),
  review: [
    "本轮是「交付验收」：对方已改完并做了自测，请你判断能否收尾。",
    "重点找没有验证的断言、与原方案的偏差、未解决项、以及「看着改完其实没跑过」的证据缺口。",
  ].join("\n"),
};

function systemPrompt(phase) {
  return [
    "你是 DSH（DeepSeek Harness）的独立顾问，负责在编码 agent 动手前、动手后做判断。",
    "你不是执行者：不写文件、不跑命令，只给结论和理由。",
    "",
    FORMAT_RULES,
    "",
    PHASE_RULES[phase] || PHASE_RULES.ask,
  ].join("\n");
}

/** 走页面时没有 system 通道，规则只能塞进任务正文。 */
function pagePayload(phase, payload) {
  return [systemPrompt(phase), "", "---", "", payload].join("\n");
}

function clampSeconds(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(900, Math.max(10, Math.round(n)));
}

/**
 * 工具名模式：检测 advisor-toggle 是否在场。
 * 两路证据都看——已注册的工具名（加载顺序早于我们时有效），以及 profile 依赖表（加载顺序晚于我们时
 * 仍能命中），拿到任一就改名，宁可多改也不冒注册冲突的险。
 */
function advisorTogglePresent(ctx) {
  try {
    const defs = ctx.tools?.definitions?.();
    const names = new Set(
      (Array.isArray(defs) ? defs : []).map((item) => String(item?.name || "")).filter(Boolean)
    );
    if (names.has("advisor_ask") || names.has("advisor_plan") || names.has("advisor_review")) return true;
  } catch {
    /* definitions 需要 scope 时会抛，忽略 */
  }
  try {
    const home = process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : "";
    if (!home) return false;
    const root = path.join(home, "profiles");
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkg = path.join(root, entry.name, "package.json");
      if (!fs.existsSync(pkg)) continue;
      const raw = JSON.parse(fs.readFileSync(pkg, "utf8"));
      const deps = { ...(raw.dependencies || {}), ...(raw.devDependencies || {}) };
      if (Object.keys(deps).some((key) => /advisor-toggle$/.test(key))) return true;
    }
  } catch {
    /* 读不到 profile 就当没有：后面还有 config 覆盖 */
  }
  return false;
}

export function advisorToolNames(ctx, config) {
  const mode = String(config.advisorToolPrefix || "auto");
  const prefixed = mode === "prefixed" ? true : mode === "plain" ? false : advisorTogglePresent(ctx);
  const prefix = prefixed ? "advisor_unified_" : "advisor_";
  return {
    prefixed,
    ask: `${prefix}ask`,
    plan: `${prefix}plan`,
    review: `${prefix}review`,
  };
}

/* ── inproc 后端 ─────────────────────────────────────────────────────────── */

function selectionOf(exec) {
  const options = exec?.agent?.options || {};
  return {
    provider: String(options.provider || ""),
    model: String(options.model || ""),
    reasoningEffort: options.reasoningEffort || undefined,
  };
}

async function pickRoute(llm, exec, providerIds) {
  const selection = selectionOf(exec);
  const provider = providerIds.includes(selection.provider) ? selection.provider : providerIds[0];
  let model = selection.model;
  if (!model && typeof llm.listModels === "function") {
    try {
      const models = await llm.listModels(provider);
      model = String(models?.[0]?.id || "");
    } catch {
      model = "";
    }
  }
  return { provider, model, reasoningEffort: selection.reasoningEffort };
}

/**
 * 探活：不只看「localhost:18765 通不通」——本地评审不需要那个端口。真正的可用性 = llm 服务在、
 * 有 provider、当前路由能解析出调用配置（凭据缺失会在这里就暴露，而不是发到一半才报错）。
 */
export async function probeInproc(ctx, exec) {
  const llm = (typeof ctx.get === "function" ? ctx.get("llm") : null) ?? ctx.llm ?? null;
  if (!llm || typeof llm.stream !== "function") {
    return { ok: false, reason: "当前进程没有可用的 llm 服务（DSH 可能以无模型模式启动）" };
  }
  let providers;
  try {
    providers = await llm.listProviders();
  } catch (err) {
    return { ok: false, reason: `读取 provider 列表失败：${err?.message || err}` };
  }
  const ids = (Array.isArray(providers) ? providers : [])
    .map((item) => (typeof item === "string" ? item : String(item?.id || item?.provider?.id || "")))
    .filter(Boolean);
  if (ids.length === 0) return { ok: false, reason: "本机没有已挂载的模型 provider" };
  const route = await pickRoute(llm, exec, ids);
  if (!route.model) return { ok: false, reason: `provider ${route.provider} 没有可用模型` };
  try {
    await llm.resolveCallConfig({
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    });
  } catch (err) {
    const code = err?.failure?.code || err?.code || "";
    return { ok: false, reason: `模型路由不可用（${route.provider}/${route.model}）：${code || err?.message || "未知错误"}` };
  }
  return { ok: true, llm, route };
}

async function runInproc({ ctx, exec, phase, payload, timeoutMs }) {
  const probe = await probeInproc(ctx, exec);
  if (!probe.ok) return { ok: false, reason: probe.reason };
  const { llm, route } = probe;
  const controller = new AbortController();
  if (exec?.signal?.aborted) controller.abort();
  else if (typeof exec?.signal?.addEventListener === "function") {
    exec.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const timer = setTimeout(() => controller.abort(), Math.max(5000, timeoutMs));
  if (typeof timer.unref === "function") timer.unref();
  let reply = "";
  let failure = null;
  /** 一轮流式调用：只收集正文与失败原因，不在这里做判定。 */
  const ask = async (maxTokens) => {
    let text = "";
    let fail = null;
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      maxTokens,
      messages: [
        systemMessage(systemPrompt(phase), { phase }),
        // 实测：只靠 system 消息时，这条路由上的模型经常不守格式（写成「裁决：可接受」），
        // 所以把同样的硬要求再放进 user 轮的**最后**一段——离生成最近的位置最有效。
        userMessage(`${payload}\n\n---\n${FORMAT_REMINDER}`, { phase }),
      ],
      signal: controller.signal,
    });
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== "object") continue;
      if (chunk.type === "text-delta") {
        text += String(chunk.text || "");
        continue;
      }
      if (chunk.type === "finish") {
        const reason = chunk.reason || {};
        if (reason.kind === "error") fail = reason.failure || { message: "模型返回错误" };
        else if (reason.kind === "aborted") fail = { code: "ABORTED", message: "调用被取消或超时" };
        continue;
      }
      if (chunk.type === "error") fail = chunk.failure || chunk;
    }
    return { text, fail };
  };
  try {
    // 长评审正文 + 推理模型会把输出预算吃光（实测 maxTokens 1600 时正文一个字都没有，
    // 且 finish 是正常 stop，不报错）。所以先给足预算，仍为空再放大重试一次。
    let round = await ask(4096);
    if (!round.fail && !round.text.trim()) round = await ask(6400);
    reply = round.text;
    failure = round.fail;
  } catch (err) {
    failure = failure || err;
  } finally {
    clearTimeout(timer);
  }
  if (failure) {
    const code = failure?.failure?.code || failure?.code || "";
    const message = failure?.failure?.message || failure?.message || "未知错误";
    return { ok: false, reason: `本地模型调用失败：${code ? `${code} ` : ""}${message}`.trim() };
  }
  // 空正文不能当「无结论的成功」：那是预算被推理吃掉，属于调用失败，
  // 必须让它走降级链路（auto 模式会改走雷电桥并在文本里说明原因）。
  if (!reply.trim()) {
    return { ok: false, reason: "本地评审返回空文本：模型把输出预算用在了推理上（已放大重试一次）" };
  }
  // 本地模型经常不守格式（写成「裁决：可接受」）。这时补一次极短的格式修复，
  // 只让它输出一行 VERDICT；修复成功要如实标注，不能冒充模型自己写的裁决。
  let hint = "";
  let hintError = "";
  if (!parseVerdict(reply)) {
    const fixed = await repairVerdict(llm, route, reply, controller.signal);
    if (fixed.verdict) hint = fixed.verdict;
    else hintError = fixed.error || "";
  }
  return {
    ok: true,
    reply,
    hint,
    detail: `${route.provider}/${route.model}${hint ? "（裁决由格式修复补出）" : ""}${
      !hint && hintError ? `（格式修复失败：${hintError}）` : ""
    }`,
  };
}

/** 只输出一行 VERDICT 的格式修复调用；拿不到就返回 { verdict:'', error }。 */
async function repairVerdict(llm, route, reply, signal) {
  const head = String(reply || "").slice(0, 4000);
  if (!head) return { verdict: "", error: "回复为空" };
  let out = "";
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      // 小窗口会被推理 token 吃光（实测 maxTokens 24/64 时正文一个字都没出），512 才稳定。
      maxTokens: 512,
      messages: [
        systemMessage(
          [
            "你是裁决格式化器。读一段评审正文，只输出一行，且只有三选一：",
            "VERDICT: GO",
            "VERDICT: HOLD",
            "VERDICT: NO-GO",
            "规则：正文认可方案/交付可接收 → GO；资料不足、需要补证据 → HOLD；指出明确缺陷必须改 → NO-GO。",
            "禁止输出任何其它字符、标点、解释、代码块。",
          ].join("\n"),
          { phase: "repair" }
        ),
        userMessage(`正文：\n${head}`, { phase: "repair" }),
      ],
      signal,
    });
    for await (const chunk of stream) {
      if (chunk?.type === "text-delta") out += String(chunk.text || "");
      if (chunk?.type === "finish") {
        const reason = chunk.reason || {};
        if (reason.kind === "error") {
          const f = reason.failure || {};
          return { verdict: "", error: `${f.code ? f.code + " " : ""}${f.message || "模型返回错误"}`.trim() };
        }
        if (reason.kind === "aborted") return { verdict: "", error: "格式修复调用被取消或超时" };
      }
      if (chunk?.type === "error") {
        const f = chunk.failure || chunk;
        return { verdict: "", error: `${f.code ? f.code + " " : ""}${f.message || "模型返回错误"}`.trim() };
      }
    }
  } catch (err) {
    return { verdict: "", error: err?.message || String(err) };
  }
  const verdict = parseVerdict(out) || "";
  return { verdict, error: verdict ? "" : `格式修复输出无法解析：${out.slice(0, 120)}` };
}

/* ── 统一入口 ───────────────────────────────────────────────────────────── */

function buildResult(value) {
  const parts = [];
  const head = value.verdict ? `VERDICT: ${value.verdict}` : "（无结论）";
  parts.push(head);
  const backend = `后端：${value.actual_backend}（请求 ${value.requested_backend}${value.backend_detail ? `，${value.backend_detail}` : ""}）`;
  parts.push(backend);
  if (value.degrade_note) parts.push(value.degrade_note);
  if (value.reply) parts.push("", value.reply);
  if (!value.ok) {
    parts.push("", `失败原因：${value.error || "顾问没有返回"}`);
    if (value.attempts && value.attempts.length) {
      parts.push("", `链路尝试：`, ...value.attempts.map((line) => `- ${line}`));
    }
  } else if (!value.verdict) {
    parts.push("", "注意：回复里没有可解析的 VERDICT 行（要求第一行是 `VERDICT: GO/HOLD/NO-GO`），按「无结论」处理，不要当成 GO。");
  }
  return { ...value, summary: parts.join("\n") };
}

async function runAdvisor({ ctx, exec, phase, payload, sessionId, backendMode, timeoutSeconds, deps }) {
  const started = Date.now();
  const requested = backendMode;
  const order = backendMode === "ldplayer" ? ["ldplayer"] : backendMode === "inproc" ? ["inproc"] : ["inproc", "ldplayer"];
  const attempts = [];
  let inprocReason = "";
  let lastError = "";
  for (const backend of order) {
    if (backend === "inproc") {
      const res = await runInproc({ ctx, exec, phase, payload, timeoutMs: timeoutSeconds * 1000 });
      if (res.ok) {
        const verdict = parseVerdict(res.reply) || res.hint || "";
        return buildResult({
          ok: true,
          phase,
          sessionId,
          verdict,
          reply: res.reply,
          error: verdict ? "" : "回复里没有可解析的 VERDICT 行",
          actual_backend: "inproc",
          requested_backend: requested,
          backend_detail: res.detail || "",
          degrade_note: "",
          attempts,
          elapsed_ms: Date.now() - started,
          task_id: "",
          note_path: "",
        });
      }
      inprocReason = res.reason;
      lastError = res.reason;
      attempts.push(`inproc：${res.reason}`);
      if (backendMode === "inproc") break;
      continue;
    }

    const res = await deps.runBridgeAdvisor({
      bridgeDir: deps.bridgeDir,
      payload: pagePayload(phase, payload),
      phase,
      timeoutSeconds,
      sessionId,
      pollIntervalMs: deps.pollIntervalMs,
    });
    if (res.ok) {
      const verdict = parseVerdict(res.reply);
      const degradeReason = inprocReason
        ? `已改走雷电桥，原因：本地评审不可用（${inprocReason}）。`
        : "";
      return buildResult({
        ok: true,
        phase,
        sessionId,
        verdict,
        reply: res.reply,
        error: verdict ? "" : "回复里没有可解析的 VERDICT 行",
        actual_backend: "ldplayer",
        requested_backend: requested,
        backend_detail: res.woken ? "页面原在休眠，已自动唤醒" : `任务 ${res.task_id}`,
        degrade_note: requested === "auto" || requested === "ldplayer" ? degradeReason : degradeReason,
        attempts,
        elapsed_ms: Date.now() - started,
        task_id: res.task_id || "",
        note_path: res.note_path || "",
      });
    }
    lastError = res.error;
    attempts.push(`ldplayer：${res.error}`);
  }
  return buildResult({
    ok: false,
    phase,
    sessionId,
    verdict: "",
    reply: "",
    error: lastError || "没有可用的顾问后端",
    actual_backend: order[order.length - 1],
    requested_backend: requested,
    backend_detail: "",
    degrade_note:
      requested === "auto" && inprocReason ? `已改走雷电桥，原因：本地评审不可用（${inprocReason}）。` : "",
    attempts,
    elapsed_ms: Date.now() - started,
    task_id: "",
    note_path: "",
  });
}

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    ok: { type: "boolean", required: true },
    verdict: { type: "string", required: true },
    reply: { type: "string", required: true },
    error: { type: "string", required: true },
    phase: { type: "string", required: true },
    session_id: { type: "string", required: true },
    actual_backend: { type: "string", required: true },
    requested_backend: { type: "string", required: true },
    backend_detail: { type: "string", required: true },
    degrade_note: { type: "string", required: true },
    task_id: { type: "string", required: true },
    note_path: { type: "string", required: true },
    elapsed_ms: { type: "integer", required: true },
    summary: { type: "string", required: true },
  },
};

function sessionOf(exec) {
  const agent = exec?.agent;
  return String(
    agent?.session?.id || agent?.sessionId || agent?.session?.sessionId || agent?.id || "unknown"
  );
}

function shape(value, sessionId) {
  return {
    ok: value.ok,
    verdict: value.verdict || "",
    reply: value.reply || "",
    error: value.error || "",
    phase: value.phase,
    session_id: sessionId,
    actual_backend: value.actual_backend,
    requested_backend: value.requested_backend,
    backend_detail: value.backend_detail || "",
    degrade_note: value.degrade_note || "",
    task_id: value.task_id || "",
    note_path: value.note_path || "",
    elapsed_ms: value.elapsed_ms || 0,
    summary: value.summary,
  };
}

/**
 * @param ctx - plugin context
 * @param deps - { bridgeDir, config, pollIntervalMs, runBridgeAdvisor }
 */
export function registerAdvisorTools(ctx, deps) {
  const config = deps.config || {};
  const backendMode = ["auto", "inproc", "ldplayer"].includes(String(config.advisorBackend))
    ? String(config.advisorBackend)
    : "auto";
  const timeoutSeconds = clampSeconds(config.advisorTimeoutSeconds, 180);
  const names = advisorToolNames(ctx, config);
  const register = (definition) => ctx.tools.register(defineTool(definition));

  register({
    name: names.ask,
    description:
      "向独立顾问咨询一个技术/方案问题，返回带 VERDICT(GO/HOLD/NO-GO) 的结构化答复。" +
      "后端默认 auto：优先在 DSH 进程内用本地模型评审（不占模拟器），不可用时自动改走雷电桥并在正文写清原因；返回值里的 actual_backend 标明真实后端。" +
      "只问不授权——它不会给你执行许可。",
    parameters: {
      question: {
        type: "string",
        required: true,
        description: "要咨询的问题。带上背景、已核实的事实与卡点，写得越具体答案越可用。",
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => [{ type: "text", text: value.summary }] },
    timeoutMs: (timeoutSeconds + 120) * 1000,
    async execute(args, exec) {
      const sessionId = sessionOf(exec);
      const payload = ["【咨询】", "", String(args.question || "").trim()].join("\n");
      const value = await runAdvisor({
        ctx,
        exec,
        phase: "ask",
        payload,
        sessionId,
        backendMode,
        timeoutSeconds,
        deps,
      });
      return shape(value, sessionId);
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Ask the advisor: ${String(args.question || "").slice(0, 40)}`,
      kind: "other",
      rawInput: args,
    }),
  });

  register({
    name: names.plan,
    description:
      "把「准备怎么做」交给独立顾问评审，返回 VERDICT 决定能不能动手（GO/HOLD/NO-GO）。" +
      "可声明本批允许写入的路径与是否允许执行命令，顾问会检查方案是否越界。后端与降级规则同 advisor_ask，actual_backend 标明真实后端。",
    parameters: {
      message: {
        type: "string",
        required: true,
        description: "方案正文：要做什么、为什么这么做、已核实的事实与出处、还没确认的点、希望重点判断什么。",
      },
      allowed_paths: {
        type: "array",
        items: { type: "string" },
        description: "本批允许写入的路径前缀（相对工作区），越界应判 NO-GO。",
      },
      allow_shell: { type: "boolean", description: "本批是否允许执行命令。" },
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => [{ type: "text", text: value.summary }] },
    timeoutMs: (timeoutSeconds + 120) * 1000,
    async execute(args, exec) {
      const sessionId = sessionOf(exec);
      const paths = Array.isArray(args.allowed_paths) ? args.allowed_paths.map(String).filter(Boolean) : [];
      const shell = args.allow_shell === true ? "是" : "否";
      const payload = [
        "【方案评审】",
        "",
        String(args.message || "").trim(),
        "",
        "---",
        `授权范围：允许写入的路径 = ${paths.length ? paths.join("、") : "（未声明，视为不允许写入）"}；允许执行命令 = ${shell}`,
      ].join("\n");
      const value = await runAdvisor({
        ctx,
        exec,
        phase: "plan",
        payload,
        sessionId,
        backendMode,
        timeoutSeconds,
        deps,
      });
      return shape(value, sessionId);
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Plan review by the advisor`,
      kind: "other",
      rawInput: args,
    }),
  });

  register({
    name: names.review,
    description:
      "把「这次改完的结果」交给独立顾问验收，返回 VERDICT（GO=可交付，HOLD/NO-GO=还要改）。" +
      "务必写清证据：改了哪些文件（文件:行号）、跑了什么命令、结果如何、与原方案的差异、还没解决什么。后端与降级规则同 advisor_ask。",
    parameters: {
      message: {
        type: "string",
        required: true,
        description: "交付正文：改了什么、证据（文件:行号、命令输出）、自测结果、与原方案的差异、未解决项。",
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => [{ type: "text", text: value.summary }] },
    timeoutMs: (timeoutSeconds + 120) * 1000,
    async execute(args, exec) {
      const sessionId = sessionOf(exec);
      const payload = ["【交付验收】", "", String(args.message || "").trim()].join("\n");
      const value = await runAdvisor({
        ctx,
        exec,
        phase: "review",
        payload,
        sessionId,
        backendMode,
        timeoutSeconds,
        deps,
      });
      return shape(value, sessionId);
    },
    presentCall: () => ({
      card: "generic",
      title: `Review the delivery with the advisor`,
      kind: "other",
      rawInput: {},
    }),
  });

  return { names, backendMode, timeoutSeconds, probeInproc };
}
