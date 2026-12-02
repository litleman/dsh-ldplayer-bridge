// 机器无关的路径解析：插件与 bridge 放在同一个仓库/工作区里，但两种布局都要能跑。
//
//   A) 仓库布局（litleman/dsh-ldplayer-bridge）：<root>/windows-bridge/、<root>/plugins/advisor-toggle/
//   B) 工作区布局（本地开发）：<workspace>/雷电bridge/windows-bridge/、<workspace>/plugins/advisor-toggle/
//
// 规则：全部用相对位置推导，不接受任何机器绝对路径；环境变量只是覆盖，不是必需。
import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

/** 目录名候选：先仓库布局，再旧工作区布局。 */
const BRIDGE_RELATIVE_DIRS = ['windows-bridge', join('雷电bridge', 'windows-bridge')]
const BRIDGE_MARKERS = ['package.json', 'config.example.json']

export function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** 是不是 bridge 目录：看有没有 package.json / config.example.json（config.json 可能被 .gitignore 掉）。 */
export function isBridgeDir(dir) {
  if (!dir || !isDirectory(dir)) return false
  return BRIDGE_MARKERS.some((name) => existsSync(join(dir, name)))
}

/** 从 startDir 向上找 bridge 目录，找不到返回 null。 */
export function findBridgeDir(startDir = PLUGIN_DIR, depth = 6) {
  let cursor = resolve(startDir)
  for (let level = 0; level <= depth; level += 1) {
    for (const relative of BRIDGE_RELATIVE_DIRS) {
      const candidate = join(cursor, relative)
      if (isBridgeDir(candidate)) return candidate
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return null
}

/** 从 bridge 目录反推工作区根：<root>/windows-bridge 或 <root>/雷电bridge/windows-bridge。 */
export function workspaceRootOfBridge(bridgeDir) {
  if (!bridgeDir) return null
  const parent = dirname(bridgeDir)
  return parent.endsWith('雷电bridge') ? dirname(parent) : parent
}

/** 从 startDir 向上找工作区根（以能定位到 bridge 为准）。 */
export function findWorkspaceRoot(startDir = PLUGIN_DIR, depth = 6) {
  return workspaceRootOfBridge(findBridgeDir(startDir, depth))
}

/**
 * bridge 配置文件的候选路径，按优先级排列：
 *   1. env.DSH_BRIDGE_CONFIG（绝对路径，显式覆盖）
 *   2. <workspace>/windows-bridge/config.json（仓库布局）
 *   3. <workspace>/雷电bridge/windows-bridge/config.json（旧工作区布局）
 */
export function bridgeConfigCandidates(workspace, env = process.env) {
  const out = []
  const override = env && env.DSH_BRIDGE_CONFIG ? String(env.DSH_BRIDGE_CONFIG).trim() : ''
  if (override && isAbsolute(override)) out.push(override)
  if (workspace) {
    for (const relative of BRIDGE_RELATIVE_DIRS) out.push(join(workspace, relative, 'config.json'))
  }
  return [...new Set(out)]
}

/** 本地默认的 bridge 地址（与 windows-bridge 的 config.js 保持一致）。 */
export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:18765'
