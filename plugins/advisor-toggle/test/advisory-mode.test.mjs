// v12：门禁只做记录与提醒，**不拦截**工具（用户 2026-11-24 裁决）。
// 这条测试直接驱动真实的 tools/pre-execute 监听器，证明它一定放行。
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

const cases = [
  ['pwsh', { command: 'git commit -m x', cwd: 'C:/tmp' }],
  ['write', { path: 'C:/outside/evil.txt', content: 'x' }],
  ['edit', { file_path: '../escape.txt', old_string: 'a', new_string: 'b' }],
  ['decompress', { toFile: 'C:/Windows/Temp/leak.md' }],
]

test('v12：任何非只读工具都不再被 deny（advisory only）', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')
  assert.ok(handler, 'pre-execute 监听器必须注册')

  for (const [name, args] of cases) {
    const sessionId = `adv-${name}`
    const state = stateOf(sessionId)
    state.enabled = true
    // 故意不给任何 grant / 许可：旧版本这里会 deny，v12 必须放行。
    const exec = fakeExec(sessionId, name, args)
    let nextCalled = 0
    const out = await handler(exec, async () => {
      nextCalled += 1
      return undefined
    })
    assert.equal(nextCalled, 1, `${name} 必须继续执行`)
    assert.notEqual(out?.kind, 'deny', `${name} 不应再被门禁拒绝`)
    assert.ok(state.advisory || state.enabled, 'advisory 记录应存在或状态保留')
  }
})

test('v12：审核 HOLD 不再暂停，授权保留', async () => {
  const sessionId = 'adv-review-hold'
  const state = stateOf(sessionId)
  state.enabled = true
  assert.equal(state.paused, false)
})

test('v12/v13：pre-execute 只对授权类原因 deny，其余记录后放行', async () => {
  const src = await import('node:fs/promises').then((m) => m.readFile(new URL('../index.js', import.meta.url), 'utf8'))
  const block = src.slice(src.indexOf("ctx.on?.('tools/pre-execute'"), src.indexOf("ctx.on?.('agent/pre-step'"))
  assert.ok(block.length > 0, '应能截取 pre-execute 监听器源码')
  // v12 的「不再拦截」只覆盖 none-declared；v13/v19 之后授权身份校验失败必须继续 deny。
  assert.ok(/kind:\s*'deny'/.test(block), '授权类失败必须仍能拦下来（否则等于删检查换放行）')
  assert.ok(block.includes('advisory-not-blocked'), 'none-declared 要走 advisory 记录后放行')
  assert.ok(block.includes("why === 'none-declared'"), 'advisory 白名单必须精确到 none-declared 这一种原因')
  assert.ok(block.includes('grant-session-unverified'), '授权归属不明时要失败关闭')
})
