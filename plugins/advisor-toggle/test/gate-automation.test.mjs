// 开关自动控制（v15，用户 m01652）：GO 自动关 + 执行完成后按模式重开。
// 两层证据：
//   1) 纯函数条件矩阵：关闭/打开/切模式各条不满足时的 code，一个都不许放行；
//   2) 端到端：真跑一次 plan GO 的 review，断言开关被插件自己关掉并留下回执。
// 跑法: node --test test/gate-automation.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const mod = await import('../index.js')
const { stateOf, DEFAULTS, gateMode, gateView, closeAfterGo, closeManual, openGate, setGateMode, autoReopen } = mod.__test

const FAKE_CTX = {
  get: (name) =>
    name === 'tools'
      ? { list: async () => [{ name: 'read' }, { name: 'pwsh' }], register: () => () => {} }
      : undefined,
}

const fakeExec = (sessionId) => ({ agent: { session: { id: sessionId } } })

// 一个「刚拿到 plan GO」的状态：有许可、在 executing 阶段、开关还开着。
function goState(overrides = {}) {
  return {
    enabled: true,
    verdict: 'GO',
    phase: 'executing',
    activePlanId: 'plan-1',
    grant: { planId: 'plan-1' },
    generation: 3,
    stateVersion: 7,
    journal: [{ path: 'a.js' }],
    autoMode: 'manual',
    gateReceipt: null,
    reviewDue: false,
    lastReopen: null,
    ...overrides,
  }
}

test('plan GO → 自动关闭：置 false、generation+1、回执写清 by/reason/generation', () => {
  const state = goState()
  const result = closeAfterGo(state, { phase: 'plan', planId: 'plan-1' })
  assert.equal(result.ok, true)
  assert.equal(state.enabled, false)
  assert.equal(state.generation, 4)
  assert.equal(state.gateReceipt.by, 'go-autoclose')
  assert.equal(state.gateReceipt.reason, 'plan-go')
  assert.equal(state.gateReceipt.generation, 4)
  assert.equal(gateView(state).closedBy, 'go-autoclose')
})

test('关闭的五条前置条件逐条拒绝，且不改状态', () => {
  const cases = [
    [{ enabled: false }, 'already-off'],
    [{ verdict: 'HOLD' }, 'no-go'],
    [{ verdict: '' }, 'no-go'],
    [{ grant: null }, 'no-permit'],
    [{ grant: { planId: 'plan-9' } }, 'plan-mismatch'],
    [{ phase: 'ready' }, 'phase-mismatch'],
  ]
  for (const [overrides, code] of cases) {
    const state = goState(overrides)
    const before = { enabled: state.enabled, generation: state.generation, receipt: state.gateReceipt }
    const result = closeAfterGo(state, { phase: 'plan', planId: 'plan-1' })
    assert.equal(result.ok, false, `${JSON.stringify(overrides)} 应当被拒绝`)
    assert.equal(result.code, code)
    assert.equal(state.enabled, before.enabled, '拒绝时不得改开关')
    assert.equal(state.generation, before.generation, '拒绝时不得改 generation')
    assert.equal(state.gateReceipt, before.receipt, '拒绝时不得写回执')
  }
})

test('review GO → 同样自动关闭（交付阶段），reason 记为 review-go', () => {
  const state = goState({ phase: 'delivering', grant: null })
  const result = closeAfterGo(state, { phase: 'review', planId: 'plan-1' })
  assert.equal(result.ok, true)
  assert.equal(state.enabled, false)
  assert.equal(state.gateReceipt.reason, 'review-go')
})

test('open：manual 模式（默认）必须拒绝——执行完成后由人工重开', () => {
  const state = goState()
  closeAfterGo(state, { phase: 'plan', planId: 'plan-1' })
  const result = openGate(state, { actor: 'assistant', done: true, journalCount: 1 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'manual-mode')
  assert.equal(state.enabled, false, '被拒绝时不许偷偷打开')
})

test('open：auto 模式 + done + journal 一致 → 打开并标 reviewDue', () => {
  const state = goState()
  const mode = setGateMode(state, 'auto', { actor: 'user', viaGui: true, source: 'capsule' })
  assert.equal(mode.ok, true)
  closeAfterGo(state, { phase: 'plan', planId: 'plan-1' })
  const result = openGate(state, { actor: 'assistant', done: true, journalCount: 1 })
  assert.equal(result.ok, true)
  assert.equal(state.enabled, true)
  assert.equal(state.gateReceipt, null, '重开后回执要清掉，避免被重复利用')
  assert.equal(result.reviewDue, true)
  assert.match(result.next, /advisor_review/)
  assert.equal(state.lastReopen.by, 'assistant')
})

test('open 的条件下限：没 done / journal 不符 / 没执行证据 / 人工关闭 / 状态已变，全部拒绝', () => {
  const make = () => {
    const state = goState()
    setGateMode(state, 'auto', { actor: 'user', viaGui: true, source: 'capsule' })
    closeAfterGo(state, { phase: 'plan', planId: 'plan-1' })
    return state
  }

  const notDone = make()
  assert.equal(openGate(notDone, { done: false, journalCount: 1 }).code, 'not-done')

  const mismatch = make()
  assert.equal(openGate(mismatch, { done: true, journalCount: 99 }).code, 'journal-mismatch')

  const noEvidence = make()
  noEvidence.journal = []
  assert.equal(openGate(noEvidence, { done: true, journalCount: 0 }).code, 'no-execution-evidence')

  const manualClose = goState()
  setGateMode(manualClose, 'auto', { actor: 'user', viaGui: true, source: 'capsule' })
  closeManual(manualClose, { reason: '人工先关一下' })
  assert.equal(openGate(manualClose, { done: true, journalCount: 1 }).code, 'not-auto-closed')

  const changed = make()
  changed.generation += 1
  assert.equal(openGate(changed, { done: true, journalCount: 1 }).code, 'state-changed')

  const alreadyOn = goState()
  assert.equal(openGate(alreadyOn, { done: true, journalCount: 1 }).code, 'already-on')
})

test('setGateMode：非法模式拒绝；auto 只能走 GUI 手势（助手自证无效）', () => {
  const state = goState()
  assert.equal(setGateMode(state, 'yolo').code, 'bad-mode')
  assert.equal(setGateMode(state, 'auto').code, 'needs-user-confirmation')
  // v15.1：助手自己传 userConfirmed 不再有效——那个布尔值本来就不可信。
  assert.equal(setGateMode(state, 'auto', { actor: 'assistant', userConfirmed: true }).code, 'needs-user-confirmation')
  assert.equal(gateMode(state), 'manual', '没确认时模式不许变')
  const viaGui = setGateMode(state, 'auto', { actor: 'user', viaGui: true, source: 'capsule', at: 1700000000000 })
  assert.equal(viaGui.ok, true)
  assert.equal(gateMode(state), 'auto')
  assert.deepEqual(
    state.userConfirmedAt,
    { at: 1700000000000, mode: 'auto', viaGui: true, source: 'capsule', generation: Number(state.generation || 0) },
    '用户手势证据要留档（时间/来源/当时代际）',
  )
  assert.equal(gateView(state).userConfirmedAt.mode, 'auto', 'gateView 要能看到这份证据')
})

// ---- 自动重开（2026-12-06 修「勾了自动重开却没生效」）----
// 事故：auto 模式下开关被 GO 自动关掉后，送审工具发现开关关着，直接在本地拒发，
// 用户看到「勾了自动重开却没生效」，而管家（助手）也没意识到要先手动 open。
function autoModeClosed() {
  const state = goState()
  setGateMode(state, 'auto', { actor: 'user', viaGui: true, source: 'capsule' })
  const closed = closeAfterGo(state, { phase: 'plan', planId: 'plan-1' })
  assert.equal(closed.ok, true)
  return state
}

test('autoReopen：auto 模式 + GO 自动关 + 有执行记录 → 自己重开，不需要调用方给 journalCount', () => {
  const state = autoModeClosed()
  assert.equal(state.enabled, false)
  const result = autoReopen(state, { at: 1700000001000 })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'reopened')
  assert.equal(state.enabled, true, '重开后开关必须真的打开')
  assert.equal(state.gateReceipt, null, '回执要被消费掉，不能重复利用')
  assert.equal(state.lastReopen.auto, true, '要能看出这次是自动重开')
  assert.equal(result.journalCount, state.journal.length, '返回的条数要与当前一致')
})

test('autoReopen 的四条拒绝：manual 模式 / 不是 GO 关的 / 没有执行记录 / 根本没关', () => {
  const manual = goState()
  closeAfterGo(manual, { phase: 'plan', planId: 'plan-1' })
  assert.equal(autoReopen(manual).code, 'manual-mode')
  assert.equal(manual.enabled, false)

  const manualClose = goState()
  setGateMode(manualClose, 'auto', { actor: 'user', viaGui: true, source: 'capsule' })
  closeManual(manualClose, { reason: '人工关' })
  assert.equal(manualClose.enabled, false)
  assert.equal(autoReopen(manualClose).code, 'no-receipt')

  const noEvidence = autoModeClosed()
  noEvidence.journal = []
  assert.equal(autoReopen(noEvidence).code, 'no-execution-evidence')
  assert.equal(noEvidence.enabled, false)

  const stillOn = goState()
  setGateMode(stillOn, 'auto', { actor: 'user', viaGui: true, source: 'capsule' })
  assert.equal(autoReopen(stillOn).code, 'already-on')
})

test('端到端：auto 模式下被 GO 关掉后，直接 review 会先自动重开再真的发出评审（不是本地拒发）', async () => {
  await withBridge('VERDICT: GO\n\n验收通过。', async () => {
    const sessionId = 'gate-auto-reopen'
    const state = stateOf(sessionId)
    state.enabled = true
    state.verdict = 'GO'
    state.phase = 'executing'
    state.activePlanId = 'plan-1'
    state.grant = { planId: 'plan-1', sessionId }
    setGateMode(state, 'auto', { actor: 'user', viaGui: true, source: 'capsule' })
    assert.equal(closeAfterGo(state, { phase: 'plan', planId: 'plan-1' }).ok, true)
    assert.equal(state.enabled, false, '前置：开关已被 GO 自动关掉')
    // 模拟「执行阶段确实动过文件」：真实链路上这由 pre-execute 记账（事故现场是 16 条）。
    state.journal.push({ toolName: 'write', params: { path: 'src/a.js' }, purpose: 'advisory-autoclosed' })

    const result = await mod.__test.review(FAKE_CTX, fakeExec(sessionId), 'review', '交付内容')
    assert.equal(result.error, '', '不许返回「开关已关闭：评审没有发出」')
    assert.equal(result.verdict, 'GO')
    // review GO 会再次自动关（这是 v15 的设计），所以看回执原因才能证明这次评审确实发出去了。
    assert.equal(state.gateReceipt.by, 'go-autoclose')
    assert.equal(state.gateReceipt.reason, 'review-go')
    assert.equal(state.gateReceipt.phase, 'review')
  })
})

async function withBridge(reply, fn) {
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const body =
        req.url === '/v1/tasks'
          ? { task: { id: 'req-gate-1' } }
          : { task: { status: 'succeeded', reply } }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`

  const dir = await mkdtemp(join(tmpdir(), 'advisor-gate-'))
  const saved = { ...DEFAULTS }
  DEFAULTS.bridgeUrl = base
  mod.__test.setResolved({
    workspace: { state: 'ready', path: dir, notesDir: join(dir, 'notes'), bridgeConfigPath: join(dir, 'bridge.json') },
    bridge: { state: 'ready', token: 'test-token', baseUrl: '' },
  })
  mod.__test.setHostContext(FAKE_CTX)
  try {
    await fn()
  } finally {
    mod.__test.setHostContext(null)
    mod.__test.setResolved(null)
    Object.assign(DEFAULTS, saved)
    await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true })
  }
}

test('端到端：plan GO 后开关确实被关掉，工具回执里能看到 gate.enabled=false', async () => {
  await withBridge('VERDICT: GO\n\n按计划执行。', async () => {
    const sessionId = 'gate-e2e'
    const state = stateOf(sessionId)
    state.enabled = true
    const result = await mod.__test.review(FAKE_CTX, fakeExec(sessionId), 'plan', '方案')
    assert.equal(result.verdict, 'GO')
    assert.equal(state.enabled, false, '拿到 GO 后插件必须自动关开关')
    assert.equal(state.gateReceipt.by, 'go-autoclose')
    assert.equal(state.gateReceipt.phase, 'plan')
    assert.equal(result.gate.enabled, false)
    assert.equal(result.gate.mode, 'manual')
  })
})

test('端到端：HOLD 不触发关闭（GO 才关）', async () => {
  await withBridge('VERDICT: HOLD\n\n资料不够。', async () => {
    const sessionId = 'gate-e2e-hold'
    const state = stateOf(sessionId)
    state.enabled = true
    await mod.__test.review(FAKE_CTX, fakeExec(sessionId), 'plan', '方案')
    assert.equal(state.enabled, true)
    assert.equal(state.gateReceipt, null)
  })
})
