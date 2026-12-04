// A 类回归：跨模块注入的「可变状态」必须是取值函数，不能是按值快照。
//
// 真实故障（2026-11-26）：S1 把 `RESOLVED` 按值注入 routes.js，而它在 `apply()`
// 之后才由 `resolveConfig().then(...)` 异步填充 —— import 那一刻是 null，于是
// `/state.workspaceState` 恒为 `unresolved`，胶囊显示「顾问开关不可用：未配置
// workspace」并禁用点击。修法是注入 `resolved: () => RESOLVED`。
//
// 这个文件锁两件事：
//   1. 结构：ROUTE_DEPS 里 `resolved` 的实际表达式就是 `() => RESOLVED`；
//   2. 行为：同一个 handler 先后两次调用，第二次必须读到新状态（不是快照）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { registerRoutes } from '../routes.js'
import { braceBlockOnly } from './_source.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const INDEX = join(here, '..', 'index.js')

function routeDepsBlock() {
  // 取块用**原文**：锚点本身是代码字面量，先跑整份文件的 codeOnly() 反而会被
  // 近似扫描器误判正则、把块起点一起抹掉（2026-11-26 实际发生：找不到 ROUTE_DEPS）。
  // 抹注释/字符串只作用于「已经切出来的这一小段」，脆弱面从 2200+ 行缩到 ~30 行。
  const raw = readFileSync(INDEX, 'utf8')
  const start = raw.indexOf('const ROUTE_DEPS = {')
  assert.ok(start > 0, 'index.js 里找不到 ROUTE_DEPS')
  return braceBlockOnly(raw, start)
}

test('结构：ROUTE_DEPS.resolved 直接读取 RESOLVED（不是按值、不是静态值）', () => {
  const block = routeDepsBlock()
  assert.match(block, /resolved\s*:\s*\(\s*\)\s*=>\s*RESOLVED\s*(?=[,}\n])/,
    'ROUTE_DEPS.resolved 必须是 `() => RESOLVED`：按值注入会把异步填充前的 null 冻结下来')
  const pairs = [...block.matchAll(/resolved\s*:\s*([^,\n}]+)/g)].map((m) => m[1].trim())
  assert.deepEqual(pairs, ['() => RESOLVED'],
    'ROUTE_DEPS.resolved 必须恰好一处、且写作 () => RESOLVED（按值注入会把异步填充前的 null 冻结下来）')
})

// —— 用真实 routes.js 工厂跑两次，验证读的是动态值 ——
function makeRes(state) {
  const chunks = []
  return {
    statusCode: 0,
    headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    end(body) { chunks.push(body); this.body = body },
    get json() { return JSON.parse(chunks.join('') || 'null') },
    state,
  }
}

function stubDep(box) {
  const baseState = {
    enabled: true, advisory: null, round: 0, verdict: '', noGoStreak: 0, version: 'v',
    grant: null, reviewedAt: '', reviewVersion: '', degradedAt: 0, deniedStreak: 0,
    lastError: '', faultStreak: 0, bridgeFaults: 0, protocolFaults: 0, autoOffReason: '',
    stateVersion: 1, generation: 1, authEpoch: 0, activePlanId: '', sessionId: 's',
    instanceId: 'i', grantInstanceId: '', grantSessionId: '', permittedPaths: [],
    permitAllowedPaths: [], planDeclaredPaths: [], allowedPaths: [], allowShell: false,
    permit: null, phase: 'idle', journal: [], plannedAt: '', pauseReason: '',
  }
  return {
    DEFAULTS: {}, GRANT_SNAPSHOT_LOG: join(here, 'no-such.jsonl'), INSTANCE_ID: 'i',
    SHELL_TOOLS: new Set(), SHELL_VERBS: new Map(),
    auditIsolation: () => ({ tools: [] }),
    bridgeState: () => 'ready',
    bumpAuthEpoch: () => 1,
    contentVersion: async () => 'v',
    issueChallenge: () => ({}),
    journalAudit: () => ({ entries: [] }),
    log: () => {},
    nonceIssue: () => true,
    normalizeAllowedPaths: (p) => (Array.isArray(p) ? p : []),
    randomId: () => 'id',
    resolved: () => box.resolved,
    shellPolicy: () => ({ allow: true, why: 'ok' }),
    snapshotGrant: () => {},
    stateOf: () => baseState,
    toolSnapshotOf: async () => 'snap',
    verifyChallenge: () => true,
    workspacePath: () => box.workspace,
    workspaceProblem: () => '',
    writeSurface: () => ({}),
    // v15：/state 会读开关模式（gateModeOf），/gate 系列依赖这五个函数——夹具必须给全，
    // 少一个就是 500（这里曾经就漏了，测试抓到的是「/state 挂掉」而不是「workspace 没刷新」）。
    gateView: () => ({ enabled: Boolean(baseState.enabled), mode: 'manual' }),
    gateModeOf: () => 'manual',
    gateCancel: () => ({ ok: true, code: 'closed' }),
    gateOpen: () => ({ ok: false, code: 'no-receipt' }),
    gateSetMode: () => ({ ok: false, code: 'needs-user-confirmation' }),
  }
}

async function getState(dep) {
  const spec = registerRoutes(dep)
  const res = makeRes()
  await spec.handler({ method: 'GET', url: '/api/advisor-toggle/state?session=s' }, res)
  assert.equal(res.statusCode, 200)
  return res.json
}

test('行为：同一个 handler 两次调用，第二次读到刚填充的 workspace（不是快照）', async () => {
  const box = { resolved: null, workspace: '' }
  const dep = stubDep(box)
  const spec = registerRoutes(dep)

  const first = makeRes()
  await spec.handler({ method: 'GET', url: '/api/advisor-toggle/state?session=s' }, first)
  assert.notEqual(first.json.workspaceState, 'ready', 'RESOLVED 还未填充时不能报 ready')

  // 模拟 resolveConfig() 晚到：不重建 handler，只改状态盒子。
  box.workspace = 'D:\\work\\ws'
  box.resolved = { workspace: { state: 'ready', path: box.workspace } }

  const second = makeRes()
  await spec.handler({ method: 'GET', url: '/api/advisor-toggle/state?session=s' }, second)
  assert.equal(second.json.workspaceState, 'ready', '同一个 handler 第二次调用必须读到新状态')
  assert.equal(second.json.workspace, 'D:\\work\\ws')
})

test('反向：按值快照写法会让第二次调用仍读不到新状态（测试能抓住这类回退）', async () => {
  const box = { resolved: null, workspace: '' }
  const dep = stubDep(box)
  const snapshotAtImport = box.resolved // 模拟 `resolved: RESOLVED` 按值注入
  dep.resolved = () => snapshotAtImport
  const spec = registerRoutes(dep)

  box.resolved = { workspace: { state: 'ready', path: 'D:\\x' } }
  const res = makeRes()
  await spec.handler({ method: 'GET', url: '/api/advisor-toggle/state?session=s' }, res)
  assert.notEqual(res.json.workspaceState, 'ready', '按值快照不应读到后来填充的状态')
})

test('反向：静态 null（resolved: () => null）同样读不到状态', async () => {
  const box = { resolved: null, workspace: '' }
  const dep = stubDep(box)
  dep.resolved = () => null
  const spec = registerRoutes(dep)
  box.resolved = { workspace: { state: 'ready', path: 'D:\\x' } }
  const res = makeRes()
  await spec.handler({ method: 'GET', url: '/api/advisor-toggle/state?session=s' }, res)
  assert.notEqual(res.json.workspaceState, 'ready')
})

// 让 getState 不被 lint 认为未使用（同时给未来用例留入口）。
test('getState 辅助函数可用', async () => {
  const box = { resolved: { workspace: { state: 'ready' } }, workspace: 'D:\\w' }
  const json = await getState(stubDep(box))
  assert.equal(json.workspaceState, 'ready')
})
