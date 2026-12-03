// tools.js（S3）的结构与接线测试：不连 DSH，用假 tools/ctx 记录注册与调用。
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeTools } from '../tools.js'

function harness(overrides = {}) {
  const registered = []
  const calls = []
  const deps = {
    defineTool: (def) => def,
    formatAdvisorResult: (v) => `verdict=${v.verdict}`,
    stateOf: () => ({ planPaths: [], planShell: false }),
    sessionOf: () => 'session-x',
    normalizeAllowedPaths: (v) => (Array.isArray(v) ? v : []),
    review: async (ctx, exec, phase, message) => {
      calls.push({ fn: 'review', phase, message })
      return { ok: true, verdict: 'GO' }
    },
    renew: async (ctx, exec, message) => {
      calls.push({ fn: 'renew', message })
      return { ok: true, verdict: 'GO' }
    },
    askAdvisor: async (exec, question) => {
      calls.push({ fn: 'ask', question })
      return { ok: true, text: 'advice' }
    },
    collectGrantEvidence: () => ({ status: 'complete', checks: { all: true } }),
    stateView: (s) => ({ ...s }),
    log: () => {},
    ...overrides,
  }
  const tools = { register: (def) => registered.push(def) }
  const ctx = { effect: (fn) => fn(), get: () => tools }
  makeTools(deps).registerAll(tools, ctx)
  return { registered, calls }
}

test('注册六个工具，名字与必填参数一致', () => {
  const { registered } = harness()
  assert.deepEqual(
    registered.map((d) => d.name),
    ['advisor_plan', 'advisor_review', 'advisor_renew', 'advisor_ask', 'advisor_state', 'advisor_gate'],
  )
  const plan = registered[0]
  assert.equal(plan.parameters.message.required, true)
  assert.equal(plan.parameters.allowed_paths.type, 'array')
  assert.equal(plan.parameters.allow_shell.type, 'boolean')
  assert.equal(registered[3].parameters.question.required, true)
  // v15：开关自动控制入口，action 必填，其余是条件参数。
  assert.equal(registered[5].parameters.action.required, true)
  assert.equal(registered[5].parameters.journal_count.type, 'number')
  assert.equal(registered[5].parameters.user_confirmed.type, 'boolean')
})

test('advisor_plan 把计划声明落到会话状态再评审', async () => {
  const state = { planPaths: [], planShell: false }
  const { registered, calls } = harness({ stateOf: () => state })
  await registered[0].execute({ message: 'hi', allowed_paths: ['plugins/a'], allow_shell: true }, {})
  assert.deepEqual(state.planPaths, ['plugins/a'])
  assert.equal(state.planShell, true)
  assert.deepEqual(calls[0], { fn: 'review', phase: 'plan', message: 'hi' })
})

test('advisor_review 附上只读证据', async () => {
  const { registered } = harness()
  const out = await registered[1].execute({ message: 'done' }, {})
  assert.equal(out.verdict, 'GO')
  assert.equal(out.evidence.status, 'complete')
})

test('证据收集抛错时降级为 read-failed，不打断评审结果', async () => {
  const { registered } = harness({
    collectGrantEvidence: () => {
      throw new Error('boom')
    },
  })
  const out = await registered[1].execute({ message: 'done' }, {})
  assert.equal(out.verdict, 'GO')
  assert.equal(out.evidence.status, 'read-failed')
  assert.match(out.evidence.reason, /collect-error:boom/)
})

test('advisor_renew / advisor_ask 转发到对应实现', async () => {
  const { registered, calls } = harness()
  await registered[2].execute({ message: 'more' }, {})
  await registered[3].execute({ question: 'why' }, {})
  assert.deepEqual(calls.map((c) => c.fn), ['renew', 'ask'])
})
