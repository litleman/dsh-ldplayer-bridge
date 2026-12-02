// R4-3 的判定顺序必须由代码结构保证：会话检查要排在路径检查（gateDecision）之前。
// 为什么要有这条：如果顺序反了，冒用会话 B 写计划外路径会先拿到 `outside` 的拒绝，
// 等于告诉 B「这条路径合不合法」，而正确的行为是不泄露任何路径信息、直接按会话拒绝。
// 这条断言只读源码、不连网、不需要 grant。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SRC = readFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf8')

// 只抹注释，不抹字符串：本测试要找的标识符都不会出现在字符串里。
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

const CODE = stripComments(SRC)

function indexOfOrFail(needle) {
  const at = CODE.indexOf(needle)
  assert.notEqual(at, -1, `源码里找不到：${needle}`)
  return at
}

test('会话检查出现在 gateDecision 之前（R4-3 不泄露路径信息）', () => {
  const sessionCheck = indexOfOrFail("reason=grant-session-unverified")
  const pathGate = indexOfOrFail('const decision = gateDecision(state, name')
  assert.ok(
    sessionCheck < pathGate,
    `会话检查必须在路径判定之前：grant-session-unverified@${sessionCheck} 应 < gateDecision@${pathGate}`,
  )
})

test('会话检查是失败关闭：owner / caller 任一为空即拒绝', () => {
  const at = indexOfOrFail("reason=grant-session-unverified")
  // 取判定语句附近的代码窗口，确认三个否条件都在（不是只比 owner !== caller）
  const window = CODE.slice(Math.max(0, at - 400), at)
  assert.match(window, /const owner = String\(state\.grant\.sessionId \|\| ''\)/, '缺少 owner 取值')
  assert.match(window, /const caller = String\(sessionId \|\| ''\)/, '缺少 caller 取值')
  assert.match(window, /!owner \|\| !caller \|\| owner !== caller/, '必须是「任一为空或不等」三条件，不能只比不相等')
})

test('两种回执文案都在（另一种会话 / 没有绑定会话）', () => {
  assert.match(SRC, /这份授权属于另一个会话/, '缺少「属于另一个会话」的回执')
  assert.match(SRC, /这份授权没有绑定会话/, '缺少「没有绑定会话」的回执')
})

test('v18 的旧原因词已退役（避免有人照着旧日志排查）', () => {
  assert.doesNotMatch(CODE, /grant-session-mismatch/, 'index.js 里不应再出现 grant-session-mismatch')
})
