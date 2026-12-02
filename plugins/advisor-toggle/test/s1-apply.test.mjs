// S1 迁移的一次性写盘测试已退役（迁移只做一次，重复跑会去改已经改好的文件）。
// 这里保留迁移后的**结构不变量**，防止有人手工把路由搬回 index.js 或改坏调用点。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const index = readFileSync(join(ROOT, 'index.js'), 'utf8')
const routes = readFileSync(join(ROOT, 'routes.js'), 'utf8')

test('S1：路由定义在 routes.js，index.js 只管注册', () => {
  assert.equal(/const routeSpec = \(\) => \(\{/.test(index), false, 'index.js 里不该再有 routeSpec 定义')
  assert.ok(/const routeSpec = \(\) => \(\{/.test(routes), 'routes.js 必须定义 routeSpec')
  assert.ok(/export function registerRoutes/.test(routes), 'routes.js 必须导出 registerRoutes')
  assert.ok(
    /import \{ registerRoutes as buildRouteSpec \} from '\.\/routes\.js'/.test(index),
    'index.js 要用别名导入，避免与本地 registerRoutes 同名遮蔽（曾导致无限递归）',
  )
  assert.ok(/buildRouteSpec\(ROUTE_DEPS\)/.test(index), 'index.js 必须调用别名函数')
})

test('S1：依赖表覆盖 routes.js 用到的注入项', () => {
  const block = index.slice(index.indexOf('const ROUTE_DEPS'), index.indexOf('webServer') > 0 ? index.length : index.length)
  for (const key of ['stateOf', 'shellPolicy', 'snapshotGrant', 'resolved', 'writeSurface']) {
    assert.ok(block.includes(key), `ROUTE_DEPS 缺少 ${key}`)
  }
})
