import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SELF = join(HERE, 'shell-policy-env.test.mjs')

const mod = await import('../index.js')
const { shellPolicy } = mod.__test

// v20（2026-11-27）：R3 取证需要在同一条命令里给测试进程注入 R3_GO=1。
// 允许形态恰好是 `$env:R3_GO='1'; node --test <计划内文件>`；其余一律拒绝。
const PREFIX = "$env:R3_GO='1'; "

test("v20：恰好一个 $env:R3_GO='1'; 前缀 + 计划内 node --test → 放行", () => {
  const v = shellPolicy(`${PREFIX}node --test "${SELF}"`, [HERE])
  assert.equal(v.allow, true, JSON.stringify(v))
  assert.equal(v.why, 'form-policy-passed')
  assert.equal(v.isolated, false)
})

test('v20：前缀 + node --test 但目标不在计划内 → 仍按 realpath 拒绝', () => {
  const v = shellPolicy(`${PREFIX}node --test "C:\\Windows\\System32\\drivers\\etc\\hosts"`, [HERE])
  assert.equal(v.allow, false)
  assert.equal(v.why, 'test-target-outside-plan')
})

test('v20：前缀 + node --test 但不给目标 → test-target-missing', () => {
  const v = shellPolicy(`${PREFIX}node --test`, [HERE])
  assert.equal(v.allow, false)
  assert.equal(v.why, 'test-target-missing')
})

test('v20：前缀 + node --test 但没有计划路径 → test-target-not-declared', () => {
  const v = shellPolicy(`${PREFIX}node --test "${SELF}"`)
  assert.equal(v.allow, false)
  assert.equal(v.why, 'test-target-not-declared')
})

test('v20：前缀只能配 node --test，其它动词一律拒', () => {
  for (const tail of ['npm test', 'git status', 'git add -A', 'powershell -c x', 'node --eval 1', 'git commit -m x']) {
    const v = shellPolicy(`${PREFIX}${tail}`)
    assert.equal(v.allow, false, tail)
    assert.ok(
      ['env-prefix-only-for-node-test', 'shell-subcommand-not-allowed', 'shell-verb-not-allowed', 'node-eval', 'git-write-not-allowed'].includes(v.why),
      `${tail} → ${v.why}`,
    )
  }
})

test('v20：不允许在限制动词前就通过（前缀 + npm test 的拒绝原因必须可解释）', () => {
  const v = shellPolicy(`${PREFIX}npm test`)
  assert.equal(v.allow, false)
  assert.equal(v.why, 'env-prefix-only-for-node-test')
})

test('v20：变量名不是 R3_GO → 不剥前缀，`;` 规则拒绝', () => {
  for (const bad of ["$env:FOO='1'; node --test \"x\"", "$env:R3_GO=1; node --test \"x\"", '$env:R3_GO="1"; node --test "x"', "$env:R3_GO='0'; node --test \"x\""]) {
    const v = shellPolicy(bad, [HERE])
    assert.equal(v.allow, false, bad)
    assert.equal(v.why, 'shell-separator', bad)
  }
})

test('v20：两个前缀叠加 → 只剥一个，剩下的 `;` 触发 shell-separator', () => {
  const v = shellPolicy(`${PREFIX}${PREFIX}node --test "${SELF}"`, [HERE])
  assert.equal(v.allow, false)
  assert.equal(v.why, 'shell-separator')
})

test('v20：前缀后面再接第二个命令 → 拒绝（不能借前缀夹带）', () => {
  for (const bad of [
    `${PREFIX}node --test "${SELF}"; whoami`,
    `${PREFIX}node --test "${SELF}" && whoami`,
    `${PREFIX}node --test "${SELF}" | Out-File x`,
    `${PREFIX}node --test "${SELF}" > out.txt`,
  ]) {
    const v = shellPolicy(bad, [HERE])
    assert.equal(v.allow, false, bad)
    assert.ok(v.why.startsWith('shell-'), `${bad} → ${v.why}`)
  }
})

test('v20：前缀值必须用单引号包住（双引号/无引号都拒）', () => {
  for (const bad of ['$env:R3_GO=\'1\'; node --test "x"'.replace("'1'", '"1"'), "$env:R3_GO='1';node --test \"x\""]) {
    const v = shellPolicy(bad, [HERE])
    assert.equal(v.allow, false, bad)
  }
})

test('v20：没有前缀时行为完全不变（回归）', () => {
  assert.equal(shellPolicy(`node --test "${SELF}"`, [HERE]).allow, true)
  assert.equal(shellPolicy('npm test').allow, true)
  assert.equal(shellPolicy('git status').allow, true)
  assert.equal(shellPolicy('git commit -m x').why, 'git-write-not-allowed')
})

test('v20：前缀本身不能单独成命令（空体 → empty-command）', () => {
  const v = shellPolicy(PREFIX.trim())
  assert.equal(v.allow, false)
  assert.ok(['empty-command', 'shell-separator'].includes(v.why), v.why)
})
