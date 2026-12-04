// v15 审核回归：GO 自动关开关之后不能把「交付阶段只读」这条纪律一起关掉。
//
// 这三条都是**先有代码再补测**时发现的真实缺口（2026-12-03 审核）：
//   1) pre-execute 在 `!state.enabled` 时直接 next()，而 GO 自动关开关会让 delivered 阶段变成
//      「开关关着」→ 交付阶段的只读白名单失效 → 自动关开关反而放开了写入；
//   2) gate.js 的 openGate 在调用方不传 journalCount 时把条件退化成 no-op
//      （`journalCount ?? journalNow`），等于「写日志条数」这道证据校验形同虚设；
//   3) scripts/gate.mjs 的顶层 catch 吞掉了 GateFail.failCode，用法错误/预检拒绝也返回 1，
//      文档里写的 2/3 从来没真正生效过。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const mod = await import('../index.js')
const { stateOf } = mod.__test
const { openGate, setGateMode, closeAfterGo } = await import('../gate.js')

function fakeCtx() {
  const handlers = new Map()
  const ctx = {
    on(name, fn) { handlers.set(name, fn) },
    effect(fn) { const d = fn(); return () => (typeof d === 'function' ? d() : undefined) },
    get() { return undefined },
    provide() {},
  }
  return { ctx, handlers }
}

function fakeExec(sessionId, name, args) {
  return { name, arguments: args, agent: { session: { id: sessionId }, id: sessionId } }
}

// —— 1) 交付阶段只读与开关状态解耦 ——
test('v15：开关被自动关掉后，交付阶段的越界写入仍然被拦', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')
  assert.ok(handler, 'pre-execute 监听器必须注册')

  const sessionId = 'gate-harden-delivering'
  const state = stateOf(sessionId)
  state.enabled = false // GO 自动关开关之后的真实状态
  state.phase = 'delivering'
  let nextCalled = 0
  const out = await handler(fakeExec(sessionId, 'write', { path: 'C:/outside/evil.txt', content: 'x' }), async () => {
    nextCalled += 1
    return undefined
  })
  assert.equal(out?.kind, 'deny', '开关关着也不等于交付阶段可以随便写')
  assert.equal(nextCalled, 0, '被拦的写入不应继续执行')
})

test('v15：交付阶段要能重开开关（advisor_gate 不被写入白名单误拦）', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')

  const sessionId = 'gate-harden-delivering-gate'
  const state = stateOf(sessionId)
  state.enabled = false
  state.phase = 'delivering'
  let nextCalled = 0
  const out = await handler(fakeExec(sessionId, 'advisor_gate', { action: 'open' }), async () => {
    nextCalled += 1
    return undefined
  })
  assert.notEqual(out?.kind, 'deny', 'auto 模式在 delivering 阶段重开开关必须放行')
  assert.equal(nextCalled, 1)
})

test('v15：交付阶段的白名单类工具（状态类）仍放行', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')
  const allowed = [...mod.__test.DELIVERY_STATE_TOOLS][0]
  assert.ok(allowed, 'DELIVERY_STATE_TOOLS 不应为空')

  const sessionId = 'gate-harden-delivering-docs'
  const state = stateOf(sessionId)
  state.enabled = false
  state.phase = 'delivering'
  let nextCalled = 0
  const out = await handler(fakeExec(sessionId, allowed, {}), async () => {
    nextCalled += 1
    return undefined
  })
  assert.notEqual(out?.kind, 'deny', `${allowed} 属于交付阶段白名单，不应被拦`)
  assert.equal(nextCalled, 1)
})

// —— 2) openGate 不能被「省略 journalCount」绕过 ——
function autoClosedState() {
  const state = {
    enabled: true,
    verdict: 'GO',
    phase: 'executing',
    generation: 3,
    stateVersion: 7,
    activePlanId: 'plan-1',
    grant: { planId: 'plan-1', id: 'batch-1' },
    journal: [],
    autoMode: 'manual',
  }
  const closed = closeAfterGo(state, { phase: 'plan', planId: 'plan-1' })
  assert.equal(closed.ok, true, '前置：状态应当能被 GO 自动关闭')
  state.journal = [{ toolName: 'write' }] // 执行期间写入了一条
  setGateMode(state, 'auto', { actor: 'user', viaGui: true, source: 'capsule' })
  return state
}

test('v15：open 不传 journalCount 一律拒绝（不能退化成 no-op）', () => {
  const state = autoClosedState()
  const res = openGate(state, { actor: 'assistant', done: true, journalCount: null })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'journal-missing')
  assert.equal(state.enabled, false, '被拒绝时开关必须保持关闭')
})

test('v15：journalCount 对得上才放行，并置 reviewDue', () => {
  const state = autoClosedState()
  const res = openGate(state, { actor: 'assistant', done: true, journalCount: 1 })
  assert.equal(res.ok, true)
  assert.equal(state.enabled, true)
  assert.equal(state.reviewDue, true)
})

// —— 4) auto 重开后的「该送审了」提醒只消费一次 ——
test('v15：reviewDue 在 pre-step 被消费一次并清零', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('agent/pre-step')
  assert.ok(handler, 'pre-step 监听器必须注册')

  const sessionId = 'gate-harden-review-due'
  const state = stateOf(sessionId)
  state.enabled = true
  state.phase = 'executing'
  state.reviewDue = true
  const payload = { agent: { session: { id: sessionId }, id: sessionId } }
  const next = async () => ({ kind: 'enter', messages: [] })

  const first = await handler(payload, next)
  const texts = (first?.messages || []).map((m) => (m.content || []).map((c) => c.text || '').join('')).join('\n')
  assert.match(texts, /advisor_review/, '重开开关之后必须提醒送审')
  assert.equal(state.reviewDue, false, '提醒只消费一次，标要清掉')

  const second = await handler(payload, next)
  const texts2 = (second?.messages || []).map((m) => (m.content || []).map((c) => c.text || '').join('')).join('\n')
  assert.ok(!/advisor_review.*送审/.test(texts2), '第二次不应再重复同一条提醒')
})

// —— 3) 脚本退出码：预检拒绝必须是 3，而不是 1 ——
test('gate.mjs：用法/预检拒绝返回退出码 3（请求未发出）', () => {
  const script = fileURLToPath(new URL('../scripts/gate.mjs', import.meta.url))
  const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })

  const noDone = run(['open', '--url', 'http://127.0.0.1:1', '--session', 's1', '--journal-count', '1'])
  assert.equal(noDone.status, 3, `缺 --done 应当是预检拒绝（3），实际 ${noDone.status}`)
  assert.match(noDone.stdout + noDone.stderr, /precondition|done/)

  const badAction = run(['nope', '--url', 'http://127.0.0.1:1', '--session', 's1'])
  assert.equal(badAction.status, 2, `未知 action 应当是用法错误（2），实际 ${badAction.status}`)
})
