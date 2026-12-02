// v11.2 修复：相对路径归一 + permit 路径声明完整性（顾问 2026-11-24 GO）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')
const T = mod.__test

const WS = await mkdtemp(join(tmpdir(), 'advisor-pathnorm-'))
await mkdir(join(WS, 'plugins', 'advisor-toggle'), { recursive: true })
await writeFile(join(WS, 'plugins', 'advisor-toggle', 'index.js'), '// probe\n')
T.setResolved({ workspace: { state: 'ready', path: WS }, bridge: { state: 'unconfigured' } })

const allowed = T.normalizeAllowedPaths(['plugins/advisor-toggle'])

function stateWith(grantOverrides = {}) {
  const now = Date.now()
  return {
    enabled: true,
    paused: false,
    phase: 'executing',
    activePlanId: 'plan-1',
    planPaths: allowed,
    planShell: true,
    toolSnapshotDigest: 'snap-1',
    deniedStreak: 0,
    grant: {
      id: 'b1',
      planId: 'plan-1',
      version: 'v1',
      digest: 'd1',
      toolSnapshotDigest: 'snap-1',
      at: now,
      expiresAt: now + 600000,
      totalDeadline: now + 3600000,
      maxOps: 100,
      used: 0,
      totalOpsLimit: 600,
      totalUsed: 0,
      renewalCount: 0,
      maxRenewals: 3,
      allowedPaths: allowed,
      allowShell: true,
      ...grantOverrides,
    },
  }
}

const decide = (state, params) => T.evaluateDecision(state, 'edit', 'v1', Date.now(), { trusted: true, params })

test('相对路径一律拒绝（宿主按会话工作目录解析，与授权 workspace 不同基准）', () => {
  const d = decide(stateWith(), { file_path: 'plugins/advisor-toggle/index.js', old_string: 'a', new_string: 'b' })
  assert.equal(d.allow, false)
  assert.equal(d.why, 'relative-path')
})

test('相对路径用 .. 也先按歧义拒绝（不给宿主任意解析的机会）', () => {
  const d = decide(stateWith(), { file_path: 'plugins/advisor-toggle/../../secret.txt' })
  assert.equal(d.allow, false)
  assert.equal(d.why, 'relative-path')
})

test('绝对路径：根内放行、根外拒绝', () => {
  const inside = decide(stateWith(), { file_path: join(WS, 'plugins', 'advisor-toggle', 'index.js') })
  assert.equal(inside.allow, true, JSON.stringify(inside))
  const outside = decide(stateWith(), { file_path: join(WS, 'plugins', 'other', 'x.js') })
  assert.equal(outside.allow, false)
  assert.equal(outside.why, 'outside')
})

test('makeGrant：planPaths 非数组必须抛错，正常时把声明抄进 permit', () => {
  const base = {
    state: { toolSnapshotDigest: 'snap-1', toolSnapshotTrusted: true, planPaths: allowed, planShell: true },
    version: 'v1',
    planId: 'plan-1',
    round: 1,
  }
  assert.throws(() => T.makeGrant({ ...base, state: { ...base.state, planPaths: null } }))
  const g = T.makeGrant(base)
  assert.deepEqual(g.allowedPaths, allowed)
  assert.equal(g.allowShell, true)
})

test('/state 把 permit 声明与计划申报分开呈现（源码结构断言）', async () => {
  // S1 之后 /state 的组装在 routes.js：结构断言跟着搬，否则会误报回退。
  const src = await readFile(new URL('../routes.js', import.meta.url), 'utf8')
  assert.match(src, /permitAllowedPaths: Array\.isArray\(state\.grant\?\.allowedPaths\)/)
  assert.match(src, /planDeclaredPaths: normalizeAllowedPaths\(state\.planPaths\)/)
  assert.doesNotMatch(src, /allowedPaths: state\.grant\?\.allowedPaths \|\| normalizeAllowedPaths\(state\.planPaths\)/)
})

test('realpathEscape 对相对 target 也生效（junction 指向根外 → true）', async () => {
  const outsideDir = await mkdtemp(join(tmpdir(), 'advisor-outside-'))
  await writeFile(join(outsideDir, 'x.js'), '// outside\n')
  const linkPath = join(WS, 'plugins', 'advisor-toggle', 'link-outside')
  await symlink(outsideDir, linkPath, 'junction')
  const hit = await T.realpathEscape('plugins/advisor-toggle/link-outside/x.js', allowed)
  assert.equal(hit, true)
  const ok = await T.realpathEscape('plugins/advisor-toggle/index.js', allowed)
  assert.equal(ok, false)
})

test('paramsOfExec：宿主把参数放在 arguments 而不是 params 时也要取到（真机回归）', () => {
  assert.deepEqual(T.paramsOfExec({ params: null, arguments: { file_path: 'a/b.js' } }), { file_path: 'a/b.js' })
  assert.deepEqual(T.paramsOfExec({ params: { path: 'x' }, arguments: { path: 'y' } }), { path: 'x' })
  assert.equal(T.paramsOfExec({ params: null }), null)
  assert.equal(T.paramsOfExec(undefined), null)
})
