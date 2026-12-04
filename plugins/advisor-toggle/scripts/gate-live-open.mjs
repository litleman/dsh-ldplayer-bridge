#!/usr/bin/env node
// 单次 open 的四态分类：scripts/gate.mjs open 的一次受控调用 + 结果归类。
//
// 为什么需要它：服务端没有 operationId 幂等键（gate.js 直接改内存状态，插件重启后
// 状态回零、instanceId 换新），所以客户端**无法**证明「这次 open 是哪个实例执行的」。
// 本脚本不掩盖这一点——它只做三件事：
//   1) 用 gate.mjs --dry-run 跑同一套条件表做预检，条件不满足就一个请求都不发；
//   2) 真正 open 只发**一次**，绝不重试（超时/断连也绝不重发）；
//   3) 把结果分成四类，各自固定退出码：
//        0 已执行且可归因     3 未执行
//        4 已开启但不可归因   5 结果未知（不要当成没执行）
//
// 用法：
//   node scripts/gate-live-open.mjs open --url <host> --session <id> --journal-count <N>
//        [--timeout 20000] [--json|--text]
// 退出码：见上。--json 输出 {result, sent, exit, signal, stdout, stderr, pointers:{...}}。

const EXIT_EXECUTED = 0
const EXIT_NOT_EXECUTED = 3
const EXIT_UNATTRIBUTED = 4
const EXIT_UNKNOWN = 5
const EXIT_USAGE = 2

function parseArgs(argv) {
  const opts = { action: '', url: '', session: '', journalCount: null, timeout: 20000, json: true }
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const [name, inline] = arg.slice(2).split('=')
    const value = () => (inline !== undefined ? inline : argv[++i])
    switch (name) {
      case 'url': opts.url = String(value() || ''); break
      case 'session': opts.session = String(value() || ''); break
      case 'journal-count': opts.journalCount = Number(value()); break
      case 'timeout': opts.timeout = Number(value()); break
      case 'json': opts.json = true; break
      case 'text': opts.json = false; break
      default: fail(`未知参数 --${name}`)
    }
  }
  if (positional.length > 0) opts.action = String(positional[0])
  return opts
}

function fail(message) {
  throw Object.assign(new Error(message), { exitCode: EXIT_USAGE })
}

// gate.mjs 与本脚本同目录，统一从 HERE 推导，避免依赖当前工作目录。
function gateScriptPath() {
  const here = decodeURIComponent(new URL('.', import.meta.url).pathname)
  const base = process.platform === 'win32' ? here.replace(/^\//, '').replace(/\//g, '\\') : here
  return `${base}gate.mjs`
}

async function spawnGate(args, { timeoutMs = 0 } = {}) {
  const { spawn } = await import('node:child_process')
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [gateScriptPath(), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = timeoutMs > 0
      ? setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
      : null
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer)
      let json = null
      try { json = JSON.parse((stdout || '').trim()) } catch { json = null }
      resolve({ code, signal, timedOut, stdout, stderr, json })
    })
  })
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.action && opts.action !== 'open') fail(`只支持 open（收到：${opts.action}）`)
  if (!opts.session.trim() || opts.session === 'unknown') fail('缺少 --session（拒绝写到 unknown 这个共享槽位）')
  if (!opts.url.trim() && !process.env.DSH_ADVISOR_URL) fail('缺少 --url 或 DSH_ADVISOR_URL（18765 是雷电桥的端口，不是 advisor-toggle）')
  if (!Number.isInteger(opts.journalCount) || opts.journalCount < 1) fail('缺少 --journal-count <正整数>：必须等于 advisor_state.gate.journalCount')
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) fail('--timeout 必须是正整数毫秒')

  // --done 是本脚本的固有语义：能调用它的人已经在声明「本批执行已完成」。
  const common = ['--url', opts.url || process.env.DSH_ADVISOR_URL, '--session', opts.session, '--journal-count', String(opts.journalCount), '--done', '--json']

  // ── 1) 预检：与真实调用同一套条件表（gate.mjs --dry-run 只读、不发 open）
  const pre = await spawnGate(['open', ...common, '--dry-run'], { timeoutMs: Math.min(opts.timeout, 15000) })
  const preChecked = pre.code === 0 && pre.json && pre.json.ok === true && pre.json.dry_run === true
  if (!preChecked) {
    return report(opts, {
      result: 'not-executed',
      sent: false,
      reason: pre.timedOut ? '预检超时：没有发出 open 请求' : `预检拒绝：${(pre.json && (pre.json.reason || pre.json.code)) || pre.stderr.trim() || `exit ${pre.code}`}`,
      spawn: pre,
    }, EXIT_NOT_EXECUTED)
  }

  // ── 2) 真发一次，绝不重试
  const run = await spawnGate(['open', ...common], { timeoutMs: opts.timeout })
  const body = run.json || {}

  if (run.timedOut) {
    return report(opts, { result: 'unknown', sent: true, reason: `open 已发出，但 ${opts.timeout}ms 内没有拿到回执：结果未知，不要重试`, spawn: run }, EXIT_UNKNOWN)
  }
  if (run.signal) {
    return report(opts, { result: 'unknown', sent: true, reason: `open 子进程被信号 ${run.signal} 终止：结果未知`, spawn: run }, EXIT_UNKNOWN)
  }
  // gate.mjs 的 catch-all 是 exit 1 + code:'error'：网络中断/响应截断都落在这里，
  // 请求可能已经到达服务端，因此归为「未知」而不是「未执行」。
  if (run.code === 0 && body.ok === true && body.code === 'opened') {
    return report(opts, { result: 'executed-attributable', sent: true, reason: '服务端返回 opened', spawn: run }, EXIT_EXECUTED)
  }
  if (run.code === 1 && body.code === 'already-on') {
    return report(opts, { result: 'enabled-unattributed', sent: true, reason: '服务端回 already-on：开关处于开启状态，但无法证明是本请求打开的', spawn: run }, EXIT_UNATTRIBUTED)
  }
  if (run.code === 3) {
    return report(opts, { result: 'not-executed', sent: false, reason: `本地预检拒绝（请求未发出）：${body.reason || body.code || ''}`, spawn: run }, EXIT_NOT_EXECUTED)
  }
  if (run.code === 1 && body.ok === false && body.code && body.code !== 'error') {
    return report(opts, { result: 'not-executed', sent: true, reason: `服务端明确拒绝：${body.reason || body.code}`, spawn: run }, EXIT_NOT_EXECUTED)
  }
  if (run.code === 0) {
    return report(opts, { result: 'unknown', sent: true, reason: '子进程成功退出，但回执不是完整的 opened 响应：结果未知', spawn: run }, EXIT_UNKNOWN)
  }
  return report(opts, { result: 'unknown', sent: true, reason: `无法判定（exit ${run.code}）：结果未知，不要重试`, spawn: run }, EXIT_UNKNOWN)
}

function report(opts, payload, exitCode) {
  const out = {
    ok: exitCode === EXIT_EXECUTED,
    action: 'open',
    sessionId: opts.session,
    result: payload.result,
    sent: payload.sent,
    reason: payload.reason,
    exit: payload.spawn ? payload.spawn.code : null,
    signal: payload.spawn ? payload.spawn.signal : null,
    timedOut: payload.spawn ? payload.spawn.timedOut : null,
    stdout: payload.spawn ? payload.spawn.stdout.slice(0, 4000) : '',
    stderr: payload.spawn ? payload.spawn.stderr.slice(0, 4000) : '',
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
  } else {
    process.stdout.write(`[${payload.result}] ${payload.reason}\n`)
  }
  process.exitCode = exitCode
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ ok: false, result: 'error', reason: String((error && error.message) || error) })}\n`)
  process.exitCode = error && error.exitCode ? error.exitCode : EXIT_UNKNOWN
})
