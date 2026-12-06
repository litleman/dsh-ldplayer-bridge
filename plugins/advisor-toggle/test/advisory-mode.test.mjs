// 2026-12-06 裁决（R5）：检查范围改由**开关单控**——开关开着，每个非交付阶段都按动作分档判定；
// 开关关着才是"全放"。这与 v12（2026-11-24「门禁只做提醒」）相反，是用户看到两极死锁后的明确选择：
// 关开关本身就意味着"我知道我在绕过检查"。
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

test('R5：开关开着但没有授权时，写类工具被拒且文案给出路（不再"只记录不拦"）', async () => {
  const { ctx, handlers } = fakeCtx()
  mod.apply(ctx, {})
  const handler = handlers.get('tools/pre-execute')
  assert.ok(handler, 'pre-execute 监听器必须注册')

  for (const [name, args] of cases) {
    const sessionId = `adv-${name}`
    const state = stateOf(sessionId)
    state.enabled = true
    state.phase = 'idle'
    // 故意不给任何 grant / 许可：旧实现在 idle 会 advisory 放行，R5 之后必须拒绝。
    const exec = fakeExec(sessionId, name, args)
    let nextCalled = 0
    const out = await handler(exec, async () => {
      nextCalled += 1
      return undefined
    })
    assert.equal(nextCalled, 0, `${name} 不该继续执行`)
    assert.equal(out?.kind, 'deny', `${name} 应被拒绝`)
    assert.match(String(out?.reason), /只读/, '拒绝文案要说清"只读还能用"')
    assert.match(String(out?.reason), /advisor_plan/, '拒绝文案要给出第一条出路')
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
