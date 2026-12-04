#!/usr/bin/env node
// 开关自动控制的受控入口：关闭 / 重开 advisor 的会话内开关（advisor_state.enabled）。
//
// 设计原则（用户 m01652）：
//   1) 脚本只做「条件满足的机械动作」，关闭/打开都必须先满足条件，否则**拒绝启动**；
//   2) 关闭条件的判定标准与插件内「GO 自动关闭」完全一致——同一套条件表，不另立一套；
//   3) manual 模式（默认）下脚本不能替你「打开」开关：执行完成后由人工重开；
//      auto 模式只能在胶囊上由用户亲手勾选（v15.1 起脚本没有这个权限）。
//
// 用法：
//   node scripts/gate.mjs status --url http://127.0.0.1:57194 --session <sessionId>
//   node scripts/gate.mjs close  --url ... --session ... --reason "GO 后自动关闭"
//   node scripts/gate.mjs open   --url ... --session ... --done --journal-count 12
//   node scripts/gate.mjs mode   --url ... --session ... --mode manual   （auto 只能由用户在胶囊上勾选）
//   选项：--json 原样打印回执；--dry-run 只做本地预检、不发请求。
//
// 退出码：0 成功；1 服务器拒绝（条件不满足）；2 用法/地址错误；3 本地预检拒绝（请求未发出）。
//
// 地址：--url 或 DSH_ADVISOR_URL，必须指向 DSH 宿主的 advisor-toggle 路由
//   （形如 http://127.0.0.1:<GUI 端口>，或直接给 .../api/advisor-toggle）。
//   **故意不设默认值**：18765 是雷电桥的端口，指错了会"看起来成功"地打到另一个服务上。

const ACTIONS = new Set(['status', 'close', 'open', 'mode'])
const EXIT_OK = 0
const EXIT_REJECTED = 1
const EXIT_USAGE = 2
const EXIT_PRECONDITION = 3

// 拒绝必须是「请求根本没发出去」或「发出了但拿回 ok:false」两种之一；
// 用异常把失败带回顶层统一收尾，不在 async 中间 process.exit（Windows 上会触发
// libuv 的 UV_HANDLE_CLOSING 断言，进程崩掉但退出码看起来"像"正常失败）。
class GateFail extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.failCode = code === 'usage' ? EXIT_USAGE : EXIT_PRECONDITION
    this.payload = { ok: false, code, reason: message, ...extra }
  }
}

function fail(code, message, extra = {}) {
  throw new GateFail(code, message, extra)
}

function done(code) {
  process.exitCode = code
}

function parseArgs(argv) {
  const opts = { action: '', url: '', session: '', mode: '', reason: '', done: false, journalCount: null, userConfirmed: false, json: false, dryRun: false }
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const [name, inline] = arg.slice(2).split('=')
    const value = () => (inline !== undefined ? inline : argv[++i])
    switch (name) {
      case 'url': opts.url = String(value() || ''); break
      case 'session': opts.session = String(value() || ''); break
      case 'mode': opts.mode = String(value() || ''); break
      case 'reason': opts.reason = String(value() || ''); break
      case 'journal-count': opts.journalCount = Number(value()); break
      case 'done': opts.done = true; break
      case 'user-confirmed': opts.userConfirmed = true; break
      case 'json': opts.json = true; break
      case 'dry-run': opts.dryRun = true; break
      default: fail('usage', `未知参数 --${name}`, { usage: usageText() })
    }
  }
  if (positional.length > 0) opts.action = String(positional[0])
  return opts
}

function usageText() {
  return [
    'node scripts/gate.mjs <status|close|open|mode> --url <host> --session <id> [--reason ...]',
    '  open 需要 --done 与 --journal-count <N>（必须等于当前写入日志条数）',
    '  mode 只能填 manual；auto 只能由用户在 DSH 胶囊上的「执行后自动重开」勾选（助手与脚本无此权限）',
  ].join('\n')
}

function apiRoot(rawUrl) {
  let url = ''
  try {
    url = new URL(String(rawUrl)).toString()
  } catch {
    return ''
  }
  const trimmed = url.replace(/\/+$/, '')
  return trimmed.endsWith('/api/advisor-toggle') ? trimmed : `${trimmed}/api/advisor-toggle`
}

async function callJson(url, init) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const res = await fetch(url, { ...init, signal: controller.signal })
    const text = await res.text()
    let body = null
    try {
      body = JSON.parse(text)
    } catch {
      body = { raw: text.slice(0, 400) }
    }
    return { status: res.status, body }
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!ACTIONS.has(opts.action)) fail('usage', `action 只能是 status / close / open / mode（收到：${opts.action || '(空)'}）`, { usage: usageText() })
  if (!opts.session.trim() || opts.session === 'unknown') fail('usage', '缺少 --session（拒绝写到 unknown 这个共享槽位）', { usage: usageText() })
  const root = apiRoot(opts.url || process.env.DSH_ADVISOR_URL || '')
  if (!root) fail('usage', '缺少 --url 或 DSH_ADVISOR_URL（18765 是雷电桥的端口，不是 advisor-toggle）', { usage: usageText() })
  if (opts.action === 'open') {
    if (!opts.done) fail('precondition', 'open 需要 --done：先声明「本批执行已完成」，否则拒绝（避免执行到一半就重开开关）')
    if (!Number.isInteger(opts.journalCount) || opts.journalCount < 1) fail('precondition', 'open 需要 --journal-count <正整数>：必须等于 advisor_state.gate.journalCount')
  }
  if (opts.action === 'mode') {
    if (opts.mode !== 'manual' && opts.mode !== 'auto') fail('precondition', 'mode 只能是 manual 或 auto')
    if (opts.mode === 'auto') fail('precondition', 'auto 只能在 DSH 界面胶囊上勾选「执行后自动重开」：脚本与助手都没有这个权限（v15.1）')
  }

  // 本地预检：先读一次状态，条件明显不满足就根本不发请求。
  // v15.2（2026-12-04 实测 P1）：以前这里从 GET /state 取 `state.gate`，但 /state 根本没有 gate 字段
  // （gate 视图只在 POST /gate action=status 的响应里），于是 open 的预检恒判「没有回执」，
  // CLI 重开路径从来没跑通过。现在身份探针仍走 /state，gate 视图改走 /gate+status。
  const stateRes = await callJson(`${root}/state?session=${encodeURIComponent(opts.session)}`, { method: 'GET' })
  const state = stateRes.body || {}
  if (stateRes.status !== 200 || typeof state.enabled !== 'boolean' || !state.instanceId) {
    fail('usage', `地址不是 advisor-toggle（${root}）：需要返回 instanceId/enabled 的 /api/advisor-toggle/state；18765 是雷电桥端口`, { status: stateRes.status })
  }
  const statusRes = await callJson(`${root}/gate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: opts.session, action: 'status' }),
  })
  const gate = statusRes.body && statusRes.body.gate
  if (statusRes.status !== 200 || !gate || typeof gate !== 'object' || typeof gate.enabled !== 'boolean') {
    // fail closed：看不到真实 gate 视图就拒绝，绝不跳过预检直接发 open。
    fail('precondition', `status 接口不可用（HTTP ${statusRes.status}）：拿不到 gate 视图，拒绝在看不见状态的情况下重开`)
  }
  const mode = gate.mode === 'auto' ? 'auto' : 'manual'

  if (opts.action === 'close' && state.enabled !== true) fail('precondition', '开关已经是关闭状态（already-off）')
  if (opts.action === 'open') {
    if (state.enabled !== false) fail('precondition', '开关不是关闭状态（already-on）')
    const receipt = gate.receipt || null
    if (!receipt || receipt.by !== 'go-autoclose') fail('precondition', '没有「GO 自动关闭」的回执：只有拿到 GO 后关掉的那次，才由脚本重开（人工关闭不自动重开）')
    if (Number(receipt.generation) !== Number(state.generation)) fail('precondition', `关闭后状态又被改过（回执 generation=${receipt.generation}，当前 ${state.generation}）：请人工确认`)
    if (mode !== 'auto') fail('precondition', '当前是 manual 模式：执行完成后由人工重开。要自动重开，请在 DSH 胶囊上勾选「执行后自动重开」（auto 只能由用户亲手选）')
    if (opts.journalCount !== Number(gate.journalCount || 0)) fail('precondition', `--journal-count=${opts.journalCount} 与当前写入日志条数 ${gate.journalCount || 0} 不一致：没有执行证据或状态已变`)
  }

  if (opts.dryRun) {
    const out = { ok: true, dry_run: true, action: opts.action, sessionId: opts.session, mode, endpoint: `${root}/gate` }
    process.stdout.write(`${opts.json ? JSON.stringify(out, null, 2) : `[dry-run] 条件通过：${opts.action}（mode=${mode}）→ ${root}/gate`}\n`)
    return done(EXIT_OK)
  }

  const payload = { session: opts.session, action: opts.action }
  if (opts.reason) payload.reason = opts.reason
  if (opts.action === 'open') {
    payload.done = true
    payload.journal_count = opts.journalCount
  }
  if (opts.action === 'mode') {
    payload.mode = opts.mode
  }

  const res = await callJson(`${root}/gate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = res.body || {}
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`)
    return done(res.status === 200 && body.ok !== false ? EXIT_OK : EXIT_REJECTED)
  }
  if (res.status === 200 && body.ok !== false) {
    const view = body.gate || {}
    const lines = [`✔ ${describe(opts.action)}（mode=${view.mode || mode}，enabled=${view.enabled}）`]
    if (view.receipt) lines.push(`  关闭回执：${view.receipt.by} / ${view.receipt.reason} @ ${view.receipt.at}`)
    if (body.reviewDue) lines.push('  下一步：立刻调用 advisor_review 把本轮结果送审。')
    process.stdout.write(`${lines.join('\n')}\n`)
    return done(EXIT_OK)
  }
  process.stdout.write(`✖ 服务器拒绝：${body.reason || body.code || res.status}\n`)
  return done(EXIT_REJECTED)
}

function describe(action) {
  return { status: '状态已读取', close: '开关已关闭', open: '开关已重开', mode: '模式已切换' }[action] || action
}

main().catch((error) => {
  // v15 审核修正：以前这里把 GateFail 也当普通异常，一律 exit(1) + code:'error'，
  // 于是文档里写的「2=用法错 / 3=预检拒绝」从来没生效过。现在按 failCode 走。
  if (error instanceof GateFail) {
    process.stdout.write(`${JSON.stringify(error.payload)}\n`)
    process.exitCode = error.failCode
    return
  }
  process.stdout.write(`${JSON.stringify({ ok: false, code: 'error', reason: String((error && error.message) || error) })}\n`)
  process.exitCode = EXIT_REJECTED
})
