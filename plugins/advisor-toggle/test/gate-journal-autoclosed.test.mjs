// v15.1：GO 自动关开关之后，执行阶段的审计记录不能跟着停。
//
// 2026-12-04 实测死锁：真机 plan GO → closeAfterGo 把 enabled 置 false → 执行期间
// pre-execute 在 `!state.enabled` 直接 return → journal 恒为 0 → openGate 停在
// `no-execution-evidence`，auto 模式「关得下去、重开不回来」。
//
// 这三条直接驱动真实的 `tools/pre-execute` 监听器（不是单独调 journalAppend），
// 因为它们要钉住的是「控制流在哪退出」，而不是数组会不会 push。
import test from 'node:test'
import assert from 'node:assert/strict'

const mod = await import('../index.js')
const { stateOf } = mod.__test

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

async function run(handler, sessionId, name, args) {
  let nextCalled = 0
  const out = await handler(fakeExec(sessionId, name, args), async () => {
    nextCalled += 1
    return undefined
  })
  return { out, nextCalled }
}

// —— 1) 关闭状态 + 执行阶段：必须记录，而且必须放行 ——
test('v15.1：开关关闭时，执行阶段的写操作仍被记进 journal 且照常放行', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')
  assert.ok(handler, 'pre-execute 监听器必须注册')

  const sessionId = 'journal-autoclosed-executing'
  const state = stateOf(sessionId)
  state.enabled = false // GO 自动关开关之后的真实状态
  state.phase = 'executing'
  state.journal = []

  const { out, nextCalled } = await run(handler, sessionId, 'write', {
    path: 'plugins/advisor-toggle/index.js',
    content: 'x',
  })

  assert.notEqual(out?.kind, 'deny', '关闭状态不等于拦截：v12 起门禁只记录不拦截')
  assert.equal(nextCalled, 1, '必须继续执行')
  assert.equal(state.journal.length, 1, '执行阶段要留下一条审计记录，否则 openGate 永远没有证据')
  assert.equal(state.journal[0].purpose, 'advisory-autoclosed', '与正常放行的 execute/advisory 区分开')
  assert.equal(state.journal[0].toolName, 'write')
  assert.deepEqual(state.journal[0].targetPaths, ['plugins/advisor-toggle/index.js'])
})

// —— 2) 关闭状态 + 非执行阶段：不记录（避免空闲调用污染证据）——
test('v15.1：开关关闭、IDLE 阶段的工具调用不写 journal', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')

  const sessionId = 'journal-autoclosed-idle'
  const state = stateOf(sessionId)
  state.enabled = false
  state.phase = 'idle'
  state.journal = []

  const { nextCalled } = await run(handler, sessionId, 'write', { path: 'a.js', content: 'x' })
  assert.equal(nextCalled, 1, '仍然放行')
  assert.equal(state.journal.length, 0, 'idle 阶段关着开关，不该产生执行证据')
})

// —— 3) 开启状态 + 执行阶段：关闭分支不参与记账（不会出现双份记录）——
test('v15.1：开关开启时，关闭分支不记账——没有 advisory-autoclosed 条目', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')

  const sessionId = 'journal-autoclosed-enabled'
  const state = stateOf(sessionId)
  state.enabled = true
  state.phase = 'executing'
  state.journal = []
  // 刻意不给授权：这一条要证明的是「关闭分支没有被走到」，不是「允许写」。
  // 造一份合法 grant 需要快照/版本/路径一整套，脆弱且与本测试目的无关。
  state.grant = null
  state.activePlanId = ''

  await run(handler, sessionId, 'write', { path: 'plugins/advisor-toggle/index.js', content: 'x' })

  const autoclosed = state.journal.filter((entry) => entry.purpose === 'advisory-autoclosed')
  assert.equal(autoclosed.length, 0, '开关开着时不该走关闭分支，否则会与 allow 分支重复记账')
})

// —— 4) 关闭状态 + 连续两次写：每次只记一条（关闭分支记完必须立刻 return）——
test('v15.1：关闭状态下连调两次写工具，journal 恰好 +2（不是 +4）', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')

  const sessionId = 'journal-autoclosed-once-per-call'
  const state = stateOf(sessionId)
  state.enabled = false
  state.phase = 'executing'
  state.journal = []

  await run(handler, sessionId, 'write', { path: 'a.js', content: 'x' })
  await run(handler, sessionId, 'edit', { path: 'b.js', old_string: 'y', new_string: 'z' })

  assert.equal(state.journal.length, 2, '一次调用只允许一条记录')
  assert.deepEqual(state.journal.map((e) => e.purpose), ['advisory-autoclosed', 'advisory-autoclosed'])
})
