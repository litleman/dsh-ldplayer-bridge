// advisor_state：门禁的只读入口。
// 目的：回答「现在到底能不能执行」不需要 pwsh —— 这曾是最长的死锁
// （读 /state 要 shell → shell 要票据 → 票据要证据 → 证据要读 /state）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTools } from '../tools.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX = join(HERE, '..', 'index.js')

function harness(overrides = {}) {
  const registered = []
  const deps = {
    defineTool: (def) => def,
    formatAdvisorResult: (v) => `verdict=${v.verdict}`,
    stateOf: () => ({ planPaths: [], planShell: false }),
    sessionOf: () => 'session-x',
    normalizeAllowedPaths: (v) => (Array.isArray(v) ? v : []),
    review: async () => ({ ok: true, verdict: 'GO' }),
    renew: async () => ({ ok: true, verdict: 'GO' }),
    askAdvisor: async () => ({ ok: true, text: 'advice' }),
    collectGrantEvidence: () => ({ status: 'complete', checks: { all: true } }),
    stateView: (s) => ({ ...s }),
    log: () => {},
    ...overrides,
  }
  const tools = { register: (def) => registered.push(def) }
  const ctx = { effect: (fn) => fn(), get: () => tools }
  makeTools(deps).registerAll(tools, ctx)
  return registered
}

test('advisor_state 在 READ_ONLY 白名单里（读永远放行）', () => {
  const src = readFileSync(INDEX, 'utf8')
  const block = src.slice(src.indexOf('const READ_ONLY = new Set(['))
  const head = block.slice(0, block.indexOf('])'))
  assert.match(head, /'advisor_state'/, 'advisor_state 必须列进 READ_ONLY，否则又要靠 pwsh 读状态')
})

test('advisor_state：无授权时返回 permit=null，不抛错', async () => {
  const { __test } = await import('../index.js')
  const registered = harness({
    stateOf: () => ({ enabled: true, phase: 'idle', grant: null, planPaths: [], journal: [] }),
    stateView: __test.stateView,
  })
  const tool = registered.find((d) => d.name === 'advisor_state')
  assert.ok(tool, 'advisor_state 必须注册')
  const out = await tool.execute({}, {})
  assert.equal(out.ok, true)
  assert.equal(out.state.phase, 'idle')
  assert.equal(out.state.permit, null, '没有授权时 permit 必须是 null，不能伪造空对象')
})

test('advisor_state：有授权时把许可字段暴露出来（不含可变引用）', async () => {
  const { __test } = await import('../index.js')
  const grant = {
    id: 'p1', planId: 'plan1', used: 2, maxOps: 20, totalUsed: 2, totalOpsLimit: 40,
    renewalCount: 0, maxRenewals: 1, expiresAt: 1, totalDeadline: 2,
    allowedPaths: ['C:/w/a'], permitAllowedPaths: ['C:/w/a/b'], planDeclaredPaths: ['C:/w/a/b'],
  }
  const registered = harness({
    stateOf: () => ({ enabled: true, phase: 'executing', grant, journal: [{}, {}] }),
    stateView: __test.stateView,
  })
  const tool = registered.find((d) => d.name === 'advisor_state')
  const out = await tool.execute({}, {})
  assert.equal(out.state.permit.id, 'p1')
  assert.equal(out.state.permit.maxOps, 20)
  assert.deepEqual(out.state.allowedPaths, ['C:/w/a'])
  assert.equal(out.state.journalCount, 2)
  out.state.allowedPaths.push('C:/evil')
  assert.deepEqual(grant.allowedPaths, ['C:/w/a'], '返回的数组必须是副本')
})
