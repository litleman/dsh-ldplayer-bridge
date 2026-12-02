// rules.js 的 collectGrantEvidence：五态判定（S2 抽取后的纯逻辑覆盖）。
// 用内存文件替身，不碰真实快照日志。
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeRules } from '../rules.js'

const FIELDS = ['activePlanId', 'allowShell', 'permit.used']
const ID_FIELDS = ['instanceId', 'grantInstanceId', 'grantSessionId', 'sessionId']
const pick = (o, path) => path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o)

function harness(initial) {
  const box = { text: initial }
  const { collectGrantEvidence } = makeRules({
    existsSync: () => box.text !== null,
    readFileSync: () => {
      if (box.text === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return box.text
    },
    GRANT_SNAPSHOT_LOG: 'mem://snapshots',
    EVIDENCE_FIELDS: FIELDS,
    EV_ID_FIELDS: ID_FIELDS,
    evPick: pick,
    log: () => {},
  })
  return { box, collect: collectGrantEvidence }
}

const RUN = '0123456789abcdef0123456789abcdef'
const IDS = {
  instanceId: 'inst-a',
  grantInstanceId: 'inst-a',
  grantSessionId: 'session-1',
  sessionId: 'session-1',
}

function row(point, extra = {}) {
  return JSON.stringify({
    runId: RUN,
    point,
    batch: 'batch-1',
    invalid: [],
    failures: 0,
    activePlanId: 'plan-1',
    allowShell: false,
    permit: { used: 3 },
    ...IDS,
    ...extra,
  })
}

test('runId 非法格式 → read-failed', () => {
  const { collect } = harness('')
  assert.equal(collect({}, 'zzz').status, 'read-failed')
  assert.equal(collect({}, {}).reason, 'invalid-run-id:not-string')
})

test('没有 runId 且 grant 里也没有 → no-run-id', () => {
  const { collect } = harness('')
  assert.equal(collect({}, '').reason, 'no-run-id')
})

test('日志不存在 → no-records / log-missing', () => {
  const { collect } = harness(null)
  assert.equal(collect({}, RUN).reason, 'log-missing')
  assert.equal(collect({}, RUN).status, 'no-records')
})

test('尾部半条 → truncated', () => {
  const { collect } = harness(row('grant-created').slice(0, 20))
  const out = collect({}, RUN)
  assert.equal(out.status, 'truncated')
  assert.equal(out.reason, 'partial-tail')
})

test('坏行 → read-failed', () => {
  const { collect } = harness('{not json}\n')
  assert.equal(collect({}, RUN).status, 'read-failed')
  assert.equal(collect({}, RUN).reason, 'corrupt-line')
})

test('出现 refused → mismatch', () => {
  const { collect } = harness([row('grant-created'), row('refused')].join('\n') + '\n')
  const out = collect({}, RUN)
  assert.equal(out.status, 'mismatch')
  assert.equal(out.reason, 'refused-present:1')
})

test('created 与 restored 完全一致 → complete', () => {
  const { collect } = harness([row('grant-created'), row('restored')].join('\n') + '\n')
  const out = collect({}, RUN)
  assert.equal(out.status, 'complete')
  assert.equal(out.checks.all, true)
  assert.equal(out.checks.covered, FIELDS.length)
  assert.deepEqual(out.diffs, [])
})

test('字段漂移 → mismatch + diffs 指名', () => {
  const { collect } = harness([row('grant-created'), row('restored', { allowShell: true })].join('\n') + '\n')
  const out = collect({}, RUN)
  assert.equal(out.status, 'mismatch')
  assert.equal(out.checks.fieldsEqual, false)
  assert.deepEqual(out.diffs.map((d) => d.field), ['allowShell'])
})

test('两次 created → truncated', () => {
  const { collect } = harness([row('grant-created'), row('grant-created'), row('restored')].join('\n') + '\n')
  assert.equal(collect({}, RUN).status, 'truncated')
})

test('身份字段缺失 → identityComplete 失败', () => {
  const { collect } = harness([row('grant-created', { sessionId: '' }), row('restored', { sessionId: '' })].join('\n') + '\n')
  const out = collect({}, RUN)
  assert.equal(out.checks.identityComplete, false)
  assert.equal(out.status, 'mismatch')
})
