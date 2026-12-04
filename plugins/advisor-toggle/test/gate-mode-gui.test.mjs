// v15.1 回归：auto 模式只能由 GUI 手势写入。
// 背景：v15 的 setGateMode 只要调用方传 userConfirmed=true 就放行，而助手完全能自己传这个布尔值，
// 「用户主动选择」等于自证。现在助手走 /gate（viaGui=false）一律 needs-user-confirmation，
// 只有浏览器走 /gate/mode（confirm='user'）能切 auto，并把 userConfirmedAt 留档。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerRoutes } from '../routes.js'
import * as mod from '../index.js'

const { gateMode, gateView, setGateMode, closeAfterGo, openGate } = mod.__test

function makeState() {
  return {
    enabled: true,
    autoMode: 'manual',
    generation: 3,
    stateVersion: 9,
    updatedAt: 0,
    phase: 'executing',
    journal: [],
    gateReceipt: null,
    reviewDue: false,
    userConfirmedAt: null,
    grant: { planId: 'plan-1' },
    activePlanId: 'plan-1',
    verdict: 'GO',
    round: 2,
    version: 'v-1',
    noGoStreak: 0,
    autoOffReason: '',
    faultStreak: 0,
    bridgeFaults: 0,
    protocolFaults: 0,
    degradedAt: 0,
    deniedStreak: 0,
    lastError: '',
    authEpoch: 0,
    reviewVersion: '',
  }
}

function makeDep(state) {
  const empty = () => ({})
  return {
    DEFAULTS: { requireClientNonce: false },
    GRANT_SNAPSHOT_LOG: '',
    INSTANCE_ID: 'test-instance',
    SHELL_TOOLS: new Set(),
    SHELL_VERBS: new Set(),
    auditIsolation: empty,
    bridgeState: () => 'ready',
    bumpAuthEpoch: () => 1,
    contentVersion: async () => 'v',
    issueChallenge: empty,
    journalAudit: () => ({ entries: [] }),
    log: () => {},
    nonceIssue: () => '',
    normalizeAllowedPaths: (p) => (Array.isArray(p) ? p : []),
    randomId: () => 'id',
    resolved: () => ({ workspace: { state: 'ready', path: 'D:\\work\\ws' } }),
    shellPolicy: () => ({ allow: true, why: 'ok' }),
    snapshotGrant: () => {},
    stateOf: () => state,
    toolSnapshotOf: async () => 'snap',
    verifyChallenge: () => true,
    workspacePath: () => 'D:\\work\\ws',
    workspaceProblem: () => '',
    writeSurface: empty,
    gateView: (s) => gateView(s),
    gateModeOf: (s) => gateMode(s),
    gateCancel: () => ({ ok: false, code: 'noop' }),
    gateOpen: (s, opts) => openGate(s, opts),
    gateSetMode: (s, m, opts) => setGateMode(s, m, opts),
  }
}

function makeRes() {
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    end(chunk) { this.body = chunk ? JSON.parse(String(chunk)) : null },
  }
  return res
}

async function call(dep, method, url, body) {
  const spec = registerRoutes(dep)
  const res = makeRes()
  const req = { method, url, [Symbol.asyncIterator]: async function* () { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) } }
  await spec.handler(req, res)
  return res
}

test('v15.1：助手走 /gate action=mode 切 auto 一律被拒（自证参数无效）', async () => {
  const state = makeState()
  const res = await call(makeDep(state), 'POST', '/api/advisor-toggle/gate', {
    session: 's1',
    action: 'mode',
    mode: 'auto',
    user_confirmed: true,
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.code, 'needs-user-confirmation')
  assert.equal(gateMode(state), 'manual', '拒绝时模式不许变')
  assert.equal(state.userConfirmedAt, null, '拒绝时更不该留下「用户确认过」的假证据')
})

test('v15.1：/gate/mode 只接受浏览器手势（confirm=user）', async () => {
  const state = makeState()
  const denied = await call(makeDep(state), 'POST', '/api/advisor-toggle/gate/mode', { session: 's1', mode: 'auto' })
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.body.code, 'not-user-gesture')
  assert.equal(gateMode(state), 'manual')
})

test('v15.1：GUI 手势可以切 auto，并留下 userConfirmedAt 证据', async () => {
  const state = makeState()
  const ok = await call(makeDep(state), 'POST', '/api/advisor-toggle/gate/mode', {
    session: 's1',
    mode: 'auto',
    confirm: 'user',
  })
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.body.mode, 'auto')
  assert.equal(gateMode(state), 'auto')
  assert.equal(state.userConfirmedAt.viaGui, true)
  assert.equal(state.userConfirmedAt.mode, 'auto')
  assert.equal(state.userConfirmedAt.source, 'capsule')
  // 时间字段必须是数字毫秒（写成字符串或 undefined 会让"何时确认"失去意义），
  // 并且要绑定到当时的代际：代际对不上说明记录是旧状态带过来的。
  assert.equal(typeof state.userConfirmedAt.at, 'number')
  assert.ok(state.userConfirmedAt.at > 0, 'userConfirmedAt.at 必须是正数毫秒')
  assert.equal(state.userConfirmedAt.generation, state.generation)
})

test('v15.1：切回 manual 不需要手势，且 auto 关闭后自动重开仍受模式约束', async () => {
  const state = makeState()
  setGateMode(state, 'auto', { actor: 'user', viaGui: true, source: 'capsule' })
  closeAfterGo(state, { phase: 'plan', planId: 'plan-1' })
  state.journal = [{ toolName: 'write' }]

  const back = await call(makeDep(state), 'POST', '/api/advisor-toggle/gate', { session: 's1', action: 'mode', mode: 'manual' })
  assert.equal(back.statusCode, 200)
  assert.equal(gateMode(state), 'manual')

  const reopen = await call(makeDep(state), 'POST', '/api/advisor-toggle/gate', {
    session: 's1',
    action: 'open',
    done: true,
    journal_count: 1,
  })
  assert.equal(reopen.statusCode, 409)
  assert.equal(reopen.body.code, 'manual-mode', '切回 manual 后，脚本不得再自动重开')
})

test('v15.1：/state 回显 autoMode 与用户勾选证据', async () => {
  const state = makeState()
  setGateMode(state, 'auto', { actor: 'user', viaGui: true, source: 'capsule', at: 1700000000000 })
  const res = await call(makeDep(state), 'GET', '/api/advisor-toggle/state?session=s1')
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.autoMode, 'auto')
  assert.equal(res.body.userConfirmedAt.at, 1700000000000)
  // 历史记录与当前授权要能对上代际：否则"用户确认过"可能是上一次会话残留。
  assert.equal(res.body.userConfirmedAt.generation, state.generation)
  assert.equal(typeof res.body.userConfirmedAt.at, 'number')
})
