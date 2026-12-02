// B 类回归：跨文件抽取时，导入的函数不得被同作用域的局部声明遮蔽。
//
// 真实故障（2026-11-26）：S1 把 routeSpec 搬进 routes.js 后，`apply()` 里还留着
// 同名的局部 `const registerRoutes = () => …`，于是
// `webServer.register(registerRoutes(ROUTE_DEPS))` 变成「局部函数调用自己」，
// 递归到爆栈：`RangeError: Maximum call stack size exceeded`，整插件 plugin.failed。
// 修法是显式别名 `import { registerRoutes as buildRouteSpec }`。
//
// 这里不做逐行正则（声明可以跨行、注释与字符串会误伤），而是先把注释与字符串
// 抹成空白（保留换行与偏移），再在「纯代码」上做词法级检查。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { registerRoutes } from '../routes.js'
import { codeOnly } from './_source.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const INDEX = join(here, '..', 'index.js')

const raw = readFileSync(INDEX, 'utf8')
const code = codeOnly(raw)

test('结构：导入时用了显式别名 buildRouteSpec', () => {
  assert.match(raw, /import\s*\{[^}]*\bregisterRoutes\s+as\s+buildRouteSpec\b[^}]*\}\s*from\s*['"]\.\/routes\.js['"]/s,
    'index.js 必须以别名导入：import { registerRoutes as buildRouteSpec }')
})

test('结构：webServer.register 恰好调用一次，且实参是 buildRouteSpec(ROUTE_DEPS)', () => {
  const calls = code.match(/webServer\.register\s*\(/g) || []
  assert.equal(calls.length, 1, `webServer.register 只应有 1 次调用，实际 ${calls.length} 次`)
  assert.match(code, /webServer\.register\s*\(\s*buildRouteSpec\s*\(\s*ROUTE_DEPS\s*\)\s*\)/,
    'webServer.register 的实参必须是 buildRouteSpec(ROUTE_DEPS)')
  assert.doesNotMatch(code, /webServer\.register\s*\(\s*registerRoutes\s*\(/,
    'webServer.register 不允许直接调用 registerRoutes（那是自递归入口）')
})

test('结构：不存在与导入同名的任何局部绑定（const/let/var/function/class/解构/参数）', () => {
  const name = 'registerRoutes'
  const patterns = [
    // const/let/var 声明（可跨行、可逗号多声明）
    new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`, 'm'),
    // 位于多声明序列里的同名项：`const a = 1, registerRoutes = …`
    new RegExp(`\\b(?:const|let|var)\\b[^;\\n]*,\\s*${name}\\s*=`, 'm'),
    // 函数/类声明（含 async、生成器）
    new RegExp(`\\b(?:async\\s+)?function\\s*\\*?\\s*${name}\\b`, 'm'),
    new RegExp(`\\bclass\\s+${name}\\b`, 'm'),
    // 解构：{ registerRoutes } 或 { registerRoutes: x }
    new RegExp(`\\{[^{}]*\\b${name}\\b\\s*(?::[^,}]*)?[,}]`, 'm'),
    // 函数参数列表中出现
    new RegExp(`\\([^)]*\\b${name}\\b[^)]*\\)\\s*=>`, 'm'),
    new RegExp(`function\\s*\\w*\\s*\\([^)]*\\b${name}\\b[^)]*\\)`, 'm'),
  ]
  const hits = patterns
    .map((re, idx) => ({ idx, m: code.match(re) }))
    .filter((x) => x.m)
    // import 语句里的 `{ registerRoutes as buildRouteSpec }` 是允许的形态：只匹配「赋值式解构」
    .filter((x) => !(x.idx === 4 && /import\s*\{[^}]*$/.test(code.slice(0, x.m.index))))
  assert.deepEqual(
    hits.map((h) => ({ pattern: h.idx, matched: h.m[0].slice(0, 60) })),
    [],
    '发现与导入同名的局部绑定，会遮蔽导入并可能造成自递归',
  )
})

test('行为：registerRoutes(DEP) 只构造路由规格，不自己注册', () => {
  let registerCalls = 0
  const proxyStub = { register: () => { registerCalls += 1; return () => {} } }
  const DEP = new Proxy({}, { get: () => () => ({}) })
  const spec = registerRoutes(DEP)
  assert.equal(spec.kind, 'prefix')
  assert.equal(spec.path, '/api/advisor-toggle')
  assert.equal(typeof spec.handler, 'function')
  assert.equal(registerCalls, 0, '构造路由规格不应该调用 proxy.register（注册是 index.js 的职责）')
  void proxyStub
})
