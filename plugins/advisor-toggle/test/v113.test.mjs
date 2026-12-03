import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findBridgeDir, findWorkspaceRoot } from '../paths.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SELF = join(HERE, 'v113.test.mjs')

const mod = await import('../index.js')
const { shellPolicy, evaluateDecision, makeGrant, DEFAULTS } = mod.__test

// 2026-11-27（顾问 GO）：交付阶段不能把「无路径的只读工具」当成路径非法拒掉。
// 三位分类：只读白名单（READ_ONLY）／状态类白名单（DELIVERY_STATE_TOOLS）／其余失败关闭。
test('交付阶段分类：get_goal 只读放行、update_goal 仅状态放行、其余无路径工具仍拒', () => {
  const { isReadOnly, DELIVERY_STATE_TOOLS } = mod.__test
  assert.equal(isReadOnly('get_goal'), true, 'get_goal 是纯状态查询，必须进只读白名单')
  assert.equal(isReadOnly('update_goal'), false, 'update_goal 不是只读工具，只能靠显式白名单')
  assert.deepEqual([...DELIVERY_STATE_TOOLS], ['update_goal'], '状态类白名单只允许 update_goal，不许泛化')
  // 未分类的无路径工具既不在只读表也不在状态表 → 交付阶段仍然失败关闭（走 deliveryTarget 的 no-file-target）。
  for (const name of ['some_state_tool', 'task_create', 'agent_spawn']) {
    assert.equal(isReadOnly(name), false, `${name} 不该被当成只读`)
    assert.equal(DELIVERY_STATE_TOOLS.has(name), false, `${name} 不该被状态白名单放行`)
  }
})

test('deliveryTarget：无路径返回 no-file-target（不再冒充 no-target），越界仍拒', () => {
  const REPO = findWorkspaceRoot(join(HERE, '..')) || join(HERE, '..', '..', '..')
  const BRIDGE_DIR = findBridgeDir(join(HERE, '..')) || join(REPO, 'windows-bridge')
  mod.__test.setResolved({
    workspace: {
      state: 'ready',
      path: REPO,
      notesDir: join(REPO, 'gpt-notes'),
      bridgeConfigPath: join(BRIDGE_DIR, 'config.json'),
    },
    bridge: { state: 'ready', token: 'test-token', baseUrl: 'http://127.0.0.1:1' },
  })
  try {
    const { deliveryTarget } = mod.__test
    assert.equal(deliveryTarget({}).why, 'no-file-target')
    assert.equal(deliveryTarget({ path: 'C:\\Windows\\evil.md' }).why, 'outside')
    assert.equal(deliveryTarget({ path: join(REPO, 'docs', 'a.md') }).ok, true)
  } finally {
    mod.__test.setResolved(null)
  }
})

test('源码结构：delivering 分支跳过状态白名单，但文件写入仍过 deliveryTarget', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(HERE, '..', 'index.js'), 'utf8')
  assert.match(
    src,
    /if \(!DELIVERY_STATE_TOOLS\.has\(name\)(?:\s*&&\s*!GATE_STATE_TOOLS\.has\(name\))?\)\s*\{\s*const target = deliveryTarget\(/,
    '状态白名单必须先于路径校验',
  )
  assert.match(src, /'该工具不涉及文件写入，但不在交付阶段的放行白名单内'/, '无路径工具的文案不能误导成路径非法')
  assert.doesNotMatch(src, /本次目标被拒（\$\{target\.why\}）/, '旧文案已替换')
})


test('shellPolicy：允许 node --test（限定在计划目录内）且标记为未隔离的授权执行', () => {
  // 2026-11-25 的加固：node --test 必须给出落在计划目录内的真实目标，否则按未声明拒绝。
  const v = shellPolicy(`node --test "${SELF}"`, [HERE])
  assert.equal(v.allow, true, JSON.stringify(v))
  assert.equal(v.isolated, false)
  assert.equal(v.mode, 'authorized-code-execution')
})

test('shellPolicy：node --test 不给目标或目标在计划外一律拒绝', () => {
  assert.equal(shellPolicy('node --test').why, 'test-target-missing')
  assert.equal(shellPolicy(`node --test "${SELF}"`).why, 'test-target-not-declared')
  // 目标必须真实存在才会被判「在计划外」，否则先撞上 unresolved。
  assert.equal(shellPolicy('node --test "C:\\Windows\\System32\\drivers\\etc\\hosts"', [HERE]).why, 'test-target-outside-plan')
  assert.equal(shellPolicy('node --test "C:\\nope\\x.mjs"', [HERE]).why, 'test-target-unresolved')
})

test('shellPolicy：允许 npm run build / pnpm test / git status', () => {
  for (const c of ['npm run build', 'pnpm test', 'git status', 'git diff --stat', 'npx tsc --noEmit']) {
    assert.equal(shellPolicy(c).allow, true, c)
  }
})

test('shellPolicy：拒绝 git 写操作', () => {
  for (const c of ['git commit -m x', 'git add -A', 'git push origin master', 'git reset --hard']) {
    const v = shellPolicy(c)
    assert.equal(v.allow, false, c)
  }
})

test('shellPolicy：拒绝重定向/管道/分号', () => {
  for (const c of ['dir > x.txt', 'node --test a | Out-Null', 'node --check a.js; echo hi', 'node --test a && echo hi']) {
    assert.equal(shellPolicy(c).allow, false, c)
  }
})

test('shellPolicy：拒绝 node -e、Set-Content、[System.IO.、curl -o', () => {
  for (const c of ['node -e "1"', 'Set-Content x.txt 1', '[System.IO.File]::WriteAllText("a","b")', 'curl -o a.txt http://x']) {
    assert.equal(shellPolicy(c).allow, false, c)
  }
})

test('shellPolicy：未知动词一律拒绝', () => {
  for (const c of ['rm -rf x', 'del x', 'mkdir x', 'python evil.py']) {
    assert.equal(shellPolicy(c).allow, false, c)
  }
})

function stateRevising() {
  const now = Date.now()
  const state = {
    enabled: true,
    phase: 'revising',
    paused: false,
    activePlanId: 'plan-r',
    planPaths: ['C:\\ws\\docs'],
    planShell: true,
    toolSnapshotDigest: 'snap',
    toolSnapshotTrusted: true,
    reviewVerdict: 'NO-GO',
  }
  const g = makeGrant({ state, version: 'v1', planId: 'plan-r', round: 1 })
  g.planId = 'plan-r'
  g.toolSnapshotDigest = 'snap'
  g.allowedPaths = ['c:\\ws\\docs']
  g.allowShell = true
  g.expiresAt = now + 60_000
  g.totalDeadline = now + 120_000
  g.used = 0
  g.totalUsed = 0
  state.grant = g
  return state
}

test('revising 阶段：路径内写入仍放行（修正资格）', () => {
  const d = evaluateDecision(stateRevising(), 'write', 'v1', Date.now(), {
    trusted: true,
    params: { path: 'C:\\ws\\docs\\a.md', content: 'x' },
  })
  assert.equal(d.allow, true, JSON.stringify(d))
})

test('revising 阶段：合法形态的 pwsh 仍放行（能跑测试）', () => {
  const st = stateRevising()
  // 目标必须在计划目录里才放行：把计划路径换成真实的测试目录。
  st.grant.allowedPaths = [HERE]
  const d = evaluateDecision(st, 'pwsh', 'v1', Date.now(), { trusted: true, params: { command: `node --test "${SELF}"` } })
  assert.equal(d.allow, true, JSON.stringify(d))
})

test('revising 阶段：git commit 仍被拒（交付不在门禁内）', () => {
  const d = evaluateDecision(stateRevising(), 'pwsh', 'v1', Date.now(), { trusted: true, params: { command: 'git commit -m done' } })
  assert.equal(d.allow, false)
  assert.equal(d.reason, 'shell-policy')
})

test('delivering 阶段：写入一律拒绝', () => {
  const st = stateRevising()
  st.phase = 'delivering'
  const d = evaluateDecision(st, 'write', 'v1', Date.now(), { trusted: true, params: { path: 'C:\\ws\\docs\\a.md' } })
  assert.equal(d.allow, false)
})

// P0 回归（2026-11-26）：诊断日志分支曾因 `log` 未注入而抛 ReferenceError，
// 把「拒绝」变成「工具崩溃」。这里把 log 正常/缺失/抛错三种情况都钉死：
// 拒绝结果必须逐字不变，且任何情况下都不许抛异常。
test('shellPolicy：诊断日志不可用时仍返回同一条拒绝，不抛异常', async () => {
  const { makeRules } = await import('../rules.js')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const base = {
    DEFAULTS,
    realpathSync: fs.realpathSync,
    isAbsolute: path.isAbsolute,
    resolve: path.resolve,
    sep: path.sep,
    workspacePath: () => HERE,
    isReadOnly: () => false,
    pathTargets: () => [],
    targetInside: () => false,
    isDeclaredWriteTool: () => true,
    SHELL_TOOLS: new Set(['pwsh']),
    versionTrusted: () => true,
    existsSync: fs.existsSync,
    readFileSync: fs.readFileSync,
    GRANT_SNAPSHOT_LOG: '',
    evPick: () => undefined,
  }
  const cases = {
    missing: { ...base },
    syncThrows: { ...base, log: () => { throw new Error('log boom') } },
    rejected: { ...base, log: () => Promise.reject(new Error('log rejected')) },
  }
  const target = 'node --test "C:\\nope\\missing.mjs"'
  for (const [name, dep] of Object.entries(cases)) {
    const { shellPolicy: sp } = makeRules(dep)
    const v = sp(target, [HERE])
    assert.deepEqual(v, { allow: false, why: 'test-target-unresolved', isolated: false }, `${name} 的拒绝结果必须不变`)
  }
})
