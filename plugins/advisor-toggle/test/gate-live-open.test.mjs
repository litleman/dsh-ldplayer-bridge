// scripts/gate-live-open.mjs：单次 open 的四态分类。
//
// 顾问口径（2026-12-04）：服务端没有 operationId 幂等键，所以客户端**不能**宣称
// 「这次 open 是我执行的」——只能把结果分成四类并各自给出可判定的退出码：
//   0 已执行且可归因   3 未执行   4 已开启但不可归因   5 结果未知
// 任何一类都不允许触发第二次 open；结果未知绝不当成「没执行」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', 'scripts', 'gate-live-open.mjs')

const STATE = { enabled: false, instanceId: 'inst-1', generation: 4, sessionId: 's1' }
const GATE = {
  enabled: false,
  mode: 'auto',
  receipt: { by: 'go-autoclose', reason: 'plan-go', generation: 4, journalAtClose: 7 },
  journalCount: 7,
  reviewDue: false,
}

function startServer({ open }) {
  const actions = []
  const server = createServer((req, res) => {
    const url = req.url || ''
    if (url.startsWith('/api/advisor-toggle/state')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(STATE))
    }
    if (url === '/api/advisor-toggle/gate' && req.method === 'POST') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        actions.push(String(body.action || ''))
        if (body.action === 'status') {
          res.writeHead(200, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ ok: true, gate: GATE }))
        }
        if (body.action === 'open') return open(req, res)
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ ok: false, code: 'unexpected' }))
      })
      return undefined
    }
    res.writeHead(404).end('{}')
    return undefined
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ url: `http://127.0.0.1:${port}`, actions, close: () => new Promise((r) => server.close(r)) })
    })
  })
}

function runCli(url, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, 'open', '--url', url, '--session', 's1', '--journal-count', '7', '--json', ...extra], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('close', (code, signal) => {
      let json = null
      try {
        json = JSON.parse((stdout || '').trim())
      } catch {
        json = null
      }
      resolve({ code, signal, stdout, stderr, json })
    })
  })
}

const opened = (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, code: 'opened', reviewDue: true, gate: { ...GATE, enabled: true, receipt: null } }))
}

test('预检不通过：请求一个都不发，退出码 3', async () => {
  const srv = await startServer({ open: opened })
  try {
    // journalCount 与 gate 视图不一致 → 本地预检直接拒绝
    const run = await runCli(srv.url, ['--journal-count', '9'])
    assert.equal(run.code, 3)
    assert.equal(run.json.result, 'not-executed')
    assert.equal(run.json.sent, false)
    assert.equal(srv.actions.filter((a) => a === 'open').length, 0)
  } finally {
    await srv.close()
  }
})

test('成功 opened：退出码 0，且只发一次 open', async () => {
  const srv = await startServer({ open: opened })
  try {
    const run = await runCli(srv.url)
    assert.equal(run.code, 0)
    assert.equal(run.json.result, 'executed-attributable')
    assert.equal(srv.actions.filter((a) => a === 'open').length, 1)
  } finally {
    await srv.close()
  }
})

test('409 already-on：退出码 4（已开启但不可归因），不重试', async () => {
  const srv = await startServer({
    open: (req, res) => {
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, code: 'already-on', reason: '开关不是关闭状态' }))
    },
  })
  try {
    const run = await runCli(srv.url)
    assert.equal(run.code, 4)
    assert.equal(run.json.result, 'enabled-unattributed')
    assert.equal(srv.actions.filter((a) => a === 'open').length, 1)
  } finally {
    await srv.close()
  }
})

test('子进程超时：退出码 5（结果未知），且只发一次 open', async () => {
  const srv = await startServer({
    open: () => { /* 永不响应：模拟服务端已收到但客户端等不到回执 */ },
  })
  try {
    const run = await runCli(srv.url, ['--timeout', '1200'])
    assert.equal(run.code, 5)
    assert.equal(run.json.result, 'unknown')
    assert.equal(srv.actions.filter((a) => a === 'open').length, 1)
  } finally {
    await srv.close()
  }
})

test('响应被截断：退出码 5，不判成未执行', async () => {
  const srv = await startServer({
    open: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"ok":true,"code":"op')
      res.destroy()
    },
  })
  try {
    const run = await runCli(srv.url)
    assert.equal(run.code, 5)
    assert.equal(run.json.result, 'unknown')
    assert.equal(srv.actions.filter((a) => a === 'open').length, 1)
  } finally {
    await srv.close()
  }
})

test('服务端明确拒绝 ok:false（非 409）：退出码 3，sent=true', async () => {
  const srv = await startServer({
    open: (req, res) => {
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, code: 'journal-mismatch', reason: '与当前写入日志条数不一致' }))
    },
  })
  try {
    const run = await runCli(srv.url)
    assert.equal(run.code, 3)
    assert.equal(run.json.result, 'not-executed')
    assert.equal(run.json.sent, true)
    assert.equal(srv.actions.filter((a) => a === 'open').length, 1)
  } finally {
    await srv.close()
  }
})
