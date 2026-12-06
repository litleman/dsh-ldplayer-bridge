// P1 回归（2026-12-06）：单一动作分类、送审冻结、计划预检、关闭态口径。
import test from 'node:test'
import assert from 'node:assert/strict'

const mod = await import('../index.js')
const { evaluateDecision, classifyTool, planPrecheck } = mod.__test
const { stateView, stateOf } = mod.__test

const NOW = 1_700_000_000_000
const V = 'abcdef123456'

function grantState(extra = {}) {
  return {
    enabled: true,
    paused: false,
    phase: 'executing',
    activePlanId: 'p1',
    activePlanVersion: V,
    toolSnapshotDigest: 'snap',
    toolSnapshotTrusted: true,
    planPaths: ['plugins/advisor-toggle'],
    planShell: true,
    grant: {
      id: 'g1',
      sessionId: 's1',
      planId: 'p1',
      version: V,
      digest: V,
      toolSnapshotDigest: 'snap',
      at: NOW,
      expiresAt: NOW + 60_000,
      totalDeadline: NOW + 10 * 60_000,
      maxOps: 10,
      used: 0,
      totalOpsLimit: 50,
      totalUsed: 0,
      renewalCount: 0,
      maxRenewals: 3,
      idleTimeout: 30 * 60_000,
      lastActivityAt: NOW,
      allowedPaths: ['plugins/advisor-toggle'],
      allowShell: true,
    },
    ...extra,
  }
}

const WRITE = { path: 'plugins/advisor-toggle/x.txt', content: 'x' }

test('P1：动作分类只有一张表（read / record / exec / write），未知工具按 write 处理', () => {
  assert.equal(classifyTool('read'), 'read')
  assert.equal(classifyTool('memory'), 'record')
  assert.equal(classifyTool('pwsh'), 'exec')
  assert.equal(classifyTool('write'), 'write')
  assert.equal(classifyTool('某个没见过的工具'), 'write')
})

test('P1：评审在飞时冻结写入（permit-frozen），只读与诊断不受影响', () => {
  const state = grantState({ grantFrozen: { at: NOW, planId: 'p1' } })
  const frozen = evaluateDecision(state, 'write', V, NOW + 1000, { trusted: true, params: WRITE })
  assert.equal(frozen.allow, false)
  assert.equal(frozen.reason, 'permit-frozen')
  assert.equal(frozen.remedy, 'wait', '拒绝必须带出路：等评审结论')
  // 只读取证和跑测试在冻结期照常
  assert.equal(evaluateDecision(state, 'read', V, NOW + 1000, { trusted: true, params: {} }).allow, true)
  assert.equal(
    evaluateDecision(state, 'pwsh', V, NOW + 1000, { trusted: true, params: { command: 'git status' } }).allow,
    true,
  )
})

test('P1：冻结超时（>10 分钟）自动失效，避免评审卡死把执行也卡死', () => {
  const state = grantState({ grantFrozen: { at: NOW, planId: 'p1' } })
  state.grant = { ...state.grant, expiresAt: NOW + 30 * 60_000, totalDeadline: NOW + 60 * 60_000 }
  const stale = evaluateDecision(state, 'write', V, NOW + 11 * 60_000, { trusted: true, params: WRITE })
  // 测试环境没有真实工作区，走完冻结判定后会撞上路径解析失败——这里只钉"不再因冻结被拒"。
  assert.notEqual(stale.reason, 'permit-frozen', '陈旧冻结不得永久锁死会话')
})

test('P1：计划预检——声明了命令却没写路径、没覆盖测试目录、写了绝对路径，都要提前提示', () => {
  const none = planPrecheck(null, { allowShell: true, paths: [] })
  assert.ok(none.warnings.some((w) => w.includes('可写路径')))
  const noTest = planPrecheck(null, { allowShell: true, paths: ['plugins/advisor-toggle'] })
  assert.ok(noTest.warnings.some((w) => w.includes('test')))
  const withTest = planPrecheck(null, { allowShell: true, paths: ['plugins/advisor-toggle', 'test'] })
  assert.equal(withTest.ok, true, '覆盖了测试目录就不该再提示')
  const abs = planPrecheck(null, { allowShell: false, paths: ['C:/absolute/path'] })
  assert.ok(abs.warnings.some((w) => w.includes('绝对路径')))
})

test('P1：关闭态口径写进状态里（不检查、不记账、不占额度）', () => {
  const off = stateView({ enabled: false, journal: [] })
  assert.match(String(off.scope), /不检查/)
  const on = stateView({ enabled: true, journal: [] })
  assert.match(String(on.scope), /都按动作分档判定/)
  assert.ok(stateOf('p1-scope-pure').enabled === false, '新会话默认关闭')
})
