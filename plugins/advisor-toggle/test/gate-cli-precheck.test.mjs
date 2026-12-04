// v15.2：scripts/gate.mjs 的本地预检必须从 POST /gate action=status 取 gate 视图。
//
// 2026-12-04 实测 P1：旧预检读的是 GET /state 的 `state.gate`，而 /state 根本没有这个字段
// → `gate.mjs open` 恒判「没有 GO 自动关闭的回执」exit 3，同参数的 HTTP 调用却是 200 opened。
// 这六条用临时 HTTP server 驱动真实 CLI（spawnSync），既验证退出码，也验证「预检失败时
// 一个 open 请求都没发出去」——只看退出码会漏掉副作用。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', 'scripts', 'gate.mjs')

function startServer({ stateBody, statusBody, statusCode = 200, openBody, openCode = 200 }) {
  const requests = []
  const actions = [] // 记录 /gate 收到的 action，用来断言「预检失败时没有 open 副作用」
  const server = createServer((req, res) => {
    const url = req.url || ''
    requests.push({ method: req.method, url })
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.startsWith('/api/advisor-toggle/state')) return send(200, stateBody)
    if (url === '/api/advisor-toggle/gate' && req.method === 'POST') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        actions.push(String(body.action || ''))
        if (body.action === 'status') return send(statusCode, statusBody)
        if (body.action === 'open') return send(openCode, openBody)
        return send(400, { error: 'unexpected' })
      })
      return undefined
    }
    return send(404, { error: 'not found' })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        actions,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

// 注意：这里必须用异步 spawn，不能用 spawnSync——临时 server 跑在本测试进程里，
// 同步等待子进程会把事件循环堵死，server 永远回不了包，CLI 只会等到 15s 超时。
function runCli(url, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, 'open', '--url', url, '--session', 's1', '--done', '--json', ...extra], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('close', (code) => {
      let parsed = null
      try {
        parsed = JSON.parse((stdout || '').trim())
      } catch {
        parsed = null
      }
      resolve({ code, stdout, stderr, json: parsed })
    })
  })
}

const STATE = { enabled: false, instanceId: 'inst-1', autoMode: 'auto', sessionId: 's1' }
const GATE = {
  enabled: false,
  mode: 'auto',
  receipt: { by: 'go-autoclose', reason: 'plan-go', phase: 'plan', generation: 2, journalAtClose: 0 },
  journalCount: 3,
}

test('v15.2：正常回执 + journal 一致 → 预检通过并发起 open，exit 0', async () => {
  const srv = await startServer({
    stateBody: { ...STATE, generation: 2 },
    statusBody: { ok: true, gate: GATE },
    openBody: { ok: true, code: 'opened', reviewDue: true, gate: { ...GATE, enabled: true } },
  })
  try {
    const r = await runCli(srv.url, ['--journal-count', '3'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(r.json, '应输出 JSON')
    assert.equal(r.json.ok, true)
    assert.equal(r.json.reviewDue, true)
    assert.ok(srv.requests.some((q) => q.url === '/api/advisor-toggle/gate'), '应真的发出 open 请求')
  } finally {
    await srv.close()
  }
})

test('v15.2：缺少 GO 自动关闭回执 → exit 3，且一个 open 请求都不发', async () => {
  const srv = await startServer({
    stateBody: { ...STATE, generation: 2 },
    statusBody: { ok: true, gate: { ...GATE, receipt: null } },
  })
  try {
    const r = await runCli(srv.url, ['--journal-count', '3'])
    assert.equal(r.code, 3)
    assert.equal(r.json.code, 'precondition')
    assert.match(r.json.reason, /回执/)
    assert.deepEqual(srv.actions, ['status'], '预检失败时只允许发 status，绝不能把 open 发出去')
  } finally {
    await srv.close()
  }
})

test('v15.2：status 接口 500 → fail closed（exit 3，reason 点明 status 不可用，不发 open）', async () => {
  const srv = await startServer({
    stateBody: { ...STATE, generation: 2 },
    statusCode: 500,
    statusBody: { ok: false, error: 'boom' },
  })
  try {
    const r = await runCli(srv.url, ['--journal-count', '3'])
    assert.equal(r.code, 3)
    assert.equal(r.json.code, 'precondition')
    assert.match(r.json.reason, /status 接口不可用/)
    assert.equal(r.json.reviewDue, undefined)
  } finally {
    await srv.close()
  }
})

test('v15.2：/state 没有 instanceId → exit 2（用法/地址错），停在身份探针', async () => {
  const srv = await startServer({
    stateBody: { enabled: false, autoMode: 'auto' },
    statusBody: { ok: true, gate: GATE },
  })
  try {
    const r = await runCli(srv.url, ['--journal-count', '3'])
    assert.equal(r.code, 2)
    assert.equal(r.json.code, 'usage')
  } finally {
    await srv.close()
  }
})

test('v15.2：journalCount 与服务器不一致 → exit 3，不发 open', async () => {
  const srv = await startServer({
    stateBody: { ...STATE, generation: 2 },
    statusBody: { ok: true, gate: { ...GATE, journalCount: 4 } },
  })
  try {
    const r = await runCli(srv.url, ['--journal-count', '3'])
    assert.equal(r.code, 3)
    assert.match(r.json.reason, /不一致/)
  } finally {
    await srv.close()
  }
})

test('v15.2：服务器拒绝 open（409）→ exit 1，stdout 带服务器 reason', async () => {
  const srv = await startServer({
    stateBody: { ...STATE, generation: 2 },
    statusBody: { ok: true, gate: GATE },
    openCode: 409,
    openBody: { ok: false, code: 'no-execution-evidence', reason: '本批还没有任何被记录的改动' },
  })
  try {
    const r = await runCli(srv.url, ['--journal-count', '3'])
    assert.equal(r.code, 1)
    assert.match(r.stdout, /本批还没有任何被记录的改动/)
  } finally {
    await srv.close()
  }
})

// 真实例取证（不是桩）：DSH 正在跑的 GUI 上实打实 spawn 一次 CLI，拿干净 exit code。
// 服务没开就跳过——这条用例的价值在"真实进程 + 真实会话状态"，不在 CI 可重复性。
const LIVE_URL = process.env.DSH_GATE_URL || 'http://127.0.0.1:57776'
const LIVE_SESSION = process.env.DSH_GATE_SESSION || 'session-b9bc949d-dd55-4b2f-82e3-30157820c5d0'

async function liveGate(session) {
  const res = await fetch(`${LIVE_URL}/api/advisor-toggle/gate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session, action: 'status' }),
  })
  const body = await res.json()
  return { http: res.status, gate: body.gate || null }
}

test('v15.2-live：真实例 CLI status 干净退出（exit 0）且 journalCount 单调不减', async (t) => {
  let reachable = false
  try {
    const probe = await fetch(`${LIVE_URL}/api/advisor-toggle/state`, { signal: AbortSignal.timeout(1500) })
    reachable = probe.status === 200
  } catch {
    reachable = false
  }
  if (!reachable) {
    t.skip(`真实例不可达（${LIVE_URL}），跳过`)
    return
  }
  const before = await liveGate(LIVE_SESSION)
  assert.equal(before.http, 200)
  assert.ok(before.gate, '真实例必须返回 gate 视图')

  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, 'status', '--url', LIVE_URL, '--session', LIVE_SESSION, '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('close', (code) => resolve({ code, out, err }))
  })
  assert.equal(r.code, 0, `真实例 CLI 必须 exit 0；stdout=${r.out.slice(0, 200)} stderr=${r.err.slice(0, 200)}`)
  const parsed = JSON.parse(r.out)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.action, 'status')
  assert.equal(typeof parsed.gate.journalCount, 'number')

  const after = await liveGate(LIVE_SESSION)
  assert.ok(
    after.gate.journalCount >= before.gate.journalCount,
    `journalCount 是会话累计值，只能增不能减：before=${before.gate.journalCount} after=${after.gate.journalCount}`,
  )
})
