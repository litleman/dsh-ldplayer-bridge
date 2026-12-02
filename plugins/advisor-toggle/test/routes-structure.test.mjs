// 路由分层不变量（只读源码，不连网）。
// 取代原先的一次性抽取工具及其 116 行 helper：S1 之后只需要守住「谁负责构建、谁负责调用」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

test('index.js 只通过 buildRouteSpec 间接使用 routes.js', () => {
  const idx = read('index.js')
  assert.ok(idx.includes("import { registerRoutes as buildRouteSpec } from './routes.js'"), 'index.js 必须以别名导入 routes.js 的 registerRoutes')
  assert.ok(idx.includes('webServer.register(buildRouteSpec(ROUTE_DEPS))'), 'index.js 必须把 ROUTE_DEPS 交给 buildRouteSpec')
  assert.equal(idx.includes('const routeSpec ='), false, 'index.js 不应再持有 routeSpec 实现')
  assert.equal(/const\s+registerRoutes\s*=/.test(idx), false, 'index.js 不应再声明同名局部函数（S1 曾因此爆栈）')
})

test('routes.js 导出单个前缀路由规格，且不依赖顶层可变状态', () => {
  const routes = read('routes.js')
  assert.ok(routes.includes('export function registerRoutes('), 'routes.js 必须导出 registerRoutes')
  assert.ok(routes.includes("kind: 'prefix'"), '路由规格必须是 prefix 类型')
  assert.ok(routes.includes("path: '/api/advisor-toggle'"), '前缀路径固定为 /api/advisor-toggle')
  assert.equal(/^import .*index\.js/m.test(routes), false, 'routes.js 不得反向依赖 index.js（避免循环）')
  assert.equal(/export\s+(let|var)\s/.test(routes), false, 'routes.js 不得导出可变顶层绑定')
})

test('ROUTE_DEPS 覆盖 routes.js 用到的每个依赖（缺一即运行时 undefined）', () => {
  const idx = read('index.js')
  const block = idx.slice(idx.indexOf('const ROUTE_DEPS = {'), idx.indexOf('buildRouteSpec(ROUTE_DEPS)'))
  assert.ok(block.length > 0, '找不到 ROUTE_DEPS 定义')
  const provided = new Set([...block.matchAll(/^\s{2}([A-Za-z_$][\w$]*)\s*[:,]/gm)].map((m) => m[1]))
  const routes = read('routes.js')
  const consumed = new Set([...routes.matchAll(/^\s{2}([A-Za-z_$][\w$]*)[,\s]*$/gm)].map((m) => m[1]))
  const missing = [...consumed].filter((name) => !provided.has(name))
  assert.deepEqual(missing, [], `ROUTE_DEPS 缺少：${missing.join(', ')}`)
})
