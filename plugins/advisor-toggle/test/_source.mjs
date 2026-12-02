// 源码扫描测试的共用工具（不是测试文件：文件名不以 .test.mjs 结尾，不会被 node --test 加载）。
//
// 为什么需要 codeOnly()：多数结构回归要断言「代码里有没有某个模式」，但注释与字符串会误伤
// （例如注释里写了一段示例代码，或者脱敏正则里带引号把后半段代码整片吞掉）。
// 做法是先按字符扫描把注释 / 字符串 / 正则字面量的内容抹成空格（保留长度与换行，
// 因此行号与偏移不变），再在「纯代码」上做断言。
//
// 已知取舍（宁可漏检，也不误报）：
// - 模板字符串里的 ${…} 会被当成字符串内容一起抹掉；
// - 正则字面量靠「前一个非空白字符是否属于值位置」判断，`a / b / c` 这种连除不会误判为正则。

/** 把注释、'…'、"…"、`…`、正则字面量的内容替换成空格（保留长度与换行）。 */
export function codeOnly(src) {
  const out = src.split('')
  let i = 0
  const n = src.length
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k += 1) if (out[k] !== '\n') out[k] = ' '
  }
  while (i < n) {
    const c = src[i]
    const d = src[i + 1]
    if (c === '/' && d === '/') {
      let j = i
      while (j < n && src[j] !== '\n') j += 1
      blank(i, j)
      i = j
      continue
    }
    if (c === '/' && d === '*') {
      let j = i + 2
      while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j += 1
      blank(i, Math.min(j + 2, n))
      i = Math.min(j + 2, n)
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === c) break
        j += 1
      }
      blank(i, Math.min(j + 1, n))
      i = Math.min(j + 1, n)
      continue
    }
    // 正则字面量：不处理它，后面 `[^"'<]` 之类的引号就会把「字符串」错位配到文件尾，
    // 把后半段代码整片抹掉（2026-11-26 实际踩到：webServer.register 被抹成 0 次）。
    if (c === '/' && isRegexStart(src, i)) {
      let j = i + 1
      let inClass = false
      while (j < n) {
        const ch = src[j]
        if (ch === '\\') { j += 2; continue }
        if (ch === '\n') break
        if (ch === '[') inClass = true
        else if (ch === ']') inClass = false
        else if (ch === '/' && !inClass) { j += 1; break }
        j += 1
      }
      while (j < n && /[a-z]/i.test(src[j])) j += 1
      blank(i, Math.min(j, n))
      i = Math.min(j, n)
      continue
    }
    i += 1
  }
  return out.join('')
}

/** 判断 src[at] 处的 `/` 是正则起点还是除号：往回找第一个非空白字符。 */
export function isRegexStart(src, at) {
  for (let k = at - 1; k >= 0; k -= 1) {
    const ch = src[k]
    if (ch === '\n' || ch === '\r') return true
    if (/\s/.test(ch)) continue
    return '(,=:[!&|?{};+-*%~^'.includes(ch)
  }
  return true
}

/** 取「切开的大括号块」的纯代码文本：先用原文定位与配对，再只对切出来的片段跑 codeOnly。 */
export function braceBlockOnly(raw, startIndex) {
  const open = raw.indexOf('{', startIndex)
  if (open < 0) throw new Error('定位处没有 {')
  let depth = 0
  for (let i = open; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return codeOnly(raw.slice(open, i + 1))
    }
  }
  throw new Error('大括号块没有闭合')
}
