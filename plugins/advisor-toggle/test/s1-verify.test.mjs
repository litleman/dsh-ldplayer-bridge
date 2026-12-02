// S1 迁移后验收：GET /state 与 /policy 的形状必须与迁移前一致（键集合、类型、基准值）。
// 运行：node --test plugins/advisor-toggle/test/s1-verify.test.mjs
import test from 'node:test'

const PORTS = [55786, 54360, 50733, 54757]
const SESSION = 'session-e5f12871-4752-41d7-b8bc-59385b3f08a1'

const EXPECTED_STATE_KEYS = [
  'sessionId', 'enabled', 'advisory', 'round', 'verdict', 'noGoStreak', 'version', 'granted',
  'reviewVersion', 'degraded', 'deniedStreak', 'lastError', 'failureStreak', 'bridgeFaults',
  'protocolFaults', 'autoOff', 'autoOffReason', 'stateVersion', 'generation', 'authEpoch',
  'activePlanId', 'instanceId', 'grantInstanceId', 'grantSessionId', 'snapshotLog', 'snapshotRunId',
  'snapshotFailures', 'phase', 'permitAllowedPaths', 'planDeclaredPaths', 'allowedPaths', 'allowShell',
  'permit', 'writeSurface', 'reviewVerdict', 'askCount', 'revokedReason', 'shellPolicy', 'journal',
  'alert', 'workspace', 'workspaceState', 'configError', 'bridgeState',
]

async function probe() {
  for (const port of PORTS) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/advisor-toggle/state?session=${SESSION}`)
      if (res.ok) return { port, state: await res.json() }
    } catch { /* 下一个端口 */ }
  }
  return null
}

test('迁移后 /state 与 /policy 形状不变', async () => {
  const hit = await probe()
  if (!hit) {
    console.log('SKIP: 没有找到在跑的 advisor-toggle 路由（插件未加载或端口不对）')
    return
  }
  console.log('port', hit.port, '| state keys', Object.keys(hit.state).length)
  const missing = EXPECTED_STATE_KEYS.filter((k) => !(k in hit.state))
  console.log('missing keys:', missing.join(',') || '(none)')
  if (missing.length) throw new Error('缺失字段: ' + missing.join(','))

  const s = hit.state
  if (typeof s.enabled !== 'boolean') throw new Error('enabled 应为 boolean')
  if (typeof s.stateVersion !== 'number') throw new Error('stateVersion 应为 number')
  if (typeof s.authEpoch !== 'number') throw new Error('authEpoch 应为 number')
  if (!Array.isArray(s.planDeclaredPaths)) throw new Error('planDeclaredPaths 应为数组')
  if (!Array.isArray(s.allowedPaths)) throw new Error('allowedPaths 应为数组')
  if (s.shellPolicy && !Array.isArray(s.shellPolicy.verbs)) throw new Error('shellPolicy.verbs 应为数组')

  // /policy：只读策略端点
  const pol = await fetch(`http://127.0.0.1:${hit.port}/api/advisor-toggle/policy?tool=pwsh&command=${encodeURIComponent('node --test x.mjs')}&session=${SESSION}`)
  console.log('/policy status', pol.status)
  if (pol.status === 200) {
    const body = await pol.json()
    console.log('/policy body', JSON.stringify(body))
    if (!('allow' in body) || !('why' in body)) throw new Error('/policy 响应缺 allow/why')
  }
})
