// P0 钩子级回归（2026-12-06）：免许可档必须真的过 pre-execute，而不只是纯函数判定通过。
// 场景钉的是事故现场那个状态：开关开着、处于修订期、**没有任何授权**。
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

async function run(handler, sessionId, name, args) {
  let nextCalled = 0
  const out = await handler(
    { name, arguments: args, agent: { session: { id: sessionId }, id: sessionId } },
    async () => { nextCalled += 1; return undefined },
  )
  return { out, nextCalled }
}

function setup(sessionId) {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')
  assert.ok(handler, 'pre-execute 监听器必须注册')
  const state = stateOf(sessionId)
  state.enabled = true
  state.phase = 'revising'
  state.grant = null
  state.journal = []
  return { handler, state }
}

test('P0：修订期无授权，只读诊断命令与跑测试照样能过 pre-execute', async () => {
  const { handler, state } = setup('p0-free-shell')
  for (const command of ['git status', 'git diff --stat', 'node --test test/free-actions.test.mjs', 'npm test']) {
    const { out, nextCalled } = await run(handler, 'p0-free-shell', 'pwsh', { command })
    assert.notEqual(out?.kind, 'deny', `${command} 不该被拦`)
    assert.equal(nextCalled, 1, `${command} 必须继续执行`)
  }
  assert.equal(state.journal.length, 0, '免许可动作不写执行日志（否则会虚增 openGate 的证据）')
})

test('P0：修订期无授权，记账留痕（记忆/待办）不被拦，也不写执行日志', async () => {
  const { handler, state } = setup('p0-record')
  for (const [name, args] of [['memory', { action: 'add', target: 'daily', content: 'x' }], ['todo_write', { todos: [] }]]) {
    const { out, nextCalled } = await run(handler, 'p0-record', name, args)
    assert.notEqual(out?.kind, 'deny', `${name} 不该被拦`)
    assert.equal(nextCalled, 1)
  }
  assert.equal(state.journal.length, 0)
})

test('P0：写形态在同样状态下仍被拒，且拒绝文案告诉人现在还能做什么', async () => {
  const { handler } = setup('p0-write')
  const shell = await run(handler, 'p0-write', 'pwsh', { command: 'git commit -m x' })
  assert.equal(shell.out?.kind, 'deny')
  assert.match(String(shell.out?.reason), /advisor_plan/, '要给出第一条出路')
  assert.match(String(shell.out?.reason), /只读/)
  assert.equal(shell.nextCalled, 0)

  const file = await run(handler, 'p0-write', 'write', { path: 'a.txt', content: 'x' })
  assert.equal(file.out?.kind, 'deny', '无授权的文件写入仍要拦')
  assert.equal(file.nextCalled, 0)
})
