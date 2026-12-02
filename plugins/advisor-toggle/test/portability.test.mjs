// 移植性回归测试：这个仓库 clone 到任何机器、任何目录名都要能跑。
//
// 覆盖三件事：
//   1. 产品源码里不允许出现机器绝对路径（C:\... / D:\...）或本机工作区名字（allWorkFiles）；
//   2. 目录布局推导：<root>/windows-bridge 与 <ws>/雷电bridge/windows-bridge 两种都要认；
//   3. bridge 配置候选顺序：env 覆盖 > 仓库布局 > 旧工作区布局。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { PLUGIN_DIR, bridgeConfigCandidates, findBridgeDir, findWorkspaceRoot, isBridgeDir } from '../paths.js'
import { workspaceConfig } from '../config.js'

const PRODUCT_FILES = ['index.js', 'config.js', 'client.js', 'routes.js', 'rules.js', 'tools.js', join('tools', 'audit.mjs')]

test('产品源码不含机器绝对路径与本机目录名', async () => {
  for (const relative of PRODUCT_FILES) {
    const text = await readFile(join(PLUGIN_DIR, relative), 'utf8')
    assert.doesNotMatch(text, /[A-Za-z]:[\\/]{1,2}(?:Administrator|Users|DeepSeekHarness|leidian)/i, `${relative} 里出现了机器绝对路径`)
    assert.doesNotMatch(text, /allWorkFiles/i, `${relative} 里出现了本机工作区名`)
  }
})

test('paths.js 之外不硬编码「雷电bridge」目录名', async () => {
  for (const relative of PRODUCT_FILES) {
    if (relative.endsWith('paths.js')) continue
    const text = await readFile(join(PLUGIN_DIR, relative), 'utf8')
    assert.doesNotMatch(text, /['"]雷电bridge['"]/, `${relative} 不应硬编码旧工作区目录名，改用 paths.js`)
  }
})

test('bridgeConfigCandidates：env 覆盖优先，其次仓库布局，最后旧工作区布局', () => {
  const env = { DSH_BRIDGE_CONFIG: join(tmpdir(), 'custom', 'bridge.json') }
  const list = bridgeConfigCandidates(join(tmpdir(), 'ws'), env)
  assert.equal(list[0], join(tmpdir(), 'custom', 'bridge.json'))
  assert.equal(list[1], join(tmpdir(), 'ws', 'windows-bridge', 'config.json'))
  assert.equal(list[2], join(tmpdir(), 'ws', '雷电bridge', 'windows-bridge', 'config.json'))
})

test('findBridgeDir 认仓库布局；findWorkspaceRoot 反推正确根目录', async () => {
  const base = await mkdtemp(join(tmpdir(), 'portability-repo-'))
  try {
    await mkdir(join(base, 'windows-bridge', 'src'), { recursive: true })
    await mkdir(join(base, 'plugins', 'advisor-toggle'), { recursive: true })
    await writeFile(join(base, 'windows-bridge', 'package.json'), '{"name":"x"}')
    const bridge = findBridgeDir(join(base, 'plugins', 'advisor-toggle'))
    assert.equal(bridge, join(base, 'windows-bridge'))
    assert.equal(findWorkspaceRoot(join(base, 'plugins', 'advisor-toggle')), base)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('findBridgeDir 认旧工作区布局（<ws>/雷电bridge/windows-bridge）', async () => {
  const base = await mkdtemp(join(tmpdir(), 'portability-ws-'))
  try {
    await mkdir(join(base, '雷电bridge', 'windows-bridge'), { recursive: true })
    await writeFile(join(base, '雷电bridge', 'windows-bridge', 'config.example.json'), '{}')
    assert.equal(isBridgeDir(join(base, '雷电bridge', 'windows-bridge')), true)
    assert.equal(findBridgeDir(base), join(base, '雷电bridge', 'windows-bridge'))
    assert.equal(findWorkspaceRoot(base), base)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('workspaceConfig 在仓库布局下解析出 <ws>/windows-bridge/config.json', async () => {
  const base = await mkdtemp(join(tmpdir(), 'portability-cfg-'))
  try {
    const ws = join(base, 'ws')
    await mkdir(join(ws, 'windows-bridge'), { recursive: true })
    await writeFile(join(ws, 'windows-bridge', 'config.json'), JSON.stringify({ token: 't' }))
    const resolved = await workspaceConfig({ workspace: ws }, {})
    assert.equal(resolved.state, 'ready')
    assert.equal(resolved.bridgeConfigPath, join(await realpath(ws), 'windows-bridge', 'config.json'))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('本仓库自身能被推导：插件目录 → bridge 目录存在', () => {
  const bridge = findBridgeDir(PLUGIN_DIR)
  assert.ok(bridge, '从 plugins/advisor-toggle 向上应能找到 windows-bridge（或 雷电bridge/windows-bridge）')
  assert.equal(isBridgeDir(bridge), true)
  assert.ok(fileURLToPath(new URL('../paths.js', import.meta.url)).endsWith('paths.js'))
})
