/**
 * 「已经点了发送、但无法确认这一轮回复归谁」时的留痕模块。
 *
 * 为什么要留痕：0.7.0 起遇到 sent-but-unattributed / not-submitted 一律失败关闭
 * （不自动重发），任务会直接以失败返回给调用方。失败的任务如果只留一句错误，
 * 人工复核时既看不到当时发出去的正文，也不知道是哪一轮，等于把「不确定」变成
 * 「无从查证」。所以把正文与判定细节落成一份文件，供人工核对。
 *
 * 安全边界（advisor 复核要求，逐条对应实现）：
 *   1. 只写进固定的 DSH workspace 目录，任务参数不能指定目录；
 *   2. 逐级 lstat，拒绝符号链接 / junction / 重定向的 reparse point；
 *   3. 用 realpathSync.native 与实际路径比对，路径被重定向即拒绝；
 *   4. 写前再校验一次目录，写完再校验一次，变了就删掉文件并报失败；
 *   5. 独占创建（'wx'），已存在不覆盖；幂等键是原始 taskId 的 sha1 前 8 位；
 *   6. 任何失败都只返回 {ok:false}，绝不抛给调用方、绝不改任务状态。
 *
 * 残余风险（已知且接受，写进 README）：校验与 openSync 之间存在极短的 TOCTOU
 * 窗口，写后复检 + 回滚只能把结果收敛成「要么写对、要么删掉」，不能证明写入
 * 期间路径从未被替换。前提是该目录及父目录的 ACL 只允许可信账户修改。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));      // <bridge>/scripts
const BRIDGE_DIR = path.resolve(HERE, '..');                    // <bridge>

/**
 * 笔记目录的固定根：只允许写进 bridge 目录的同级 state 目录，任务参数不能指定别处。
 * 两种布局都要能定位（不再硬编码本机绝对路径）：
 *   - 仓库布局：<repo>/windows-bridge → <repo>/windows-bridge-state
 *   - 工作区布局：<ws>/雷电bridge/windows-bridge → <ws>/雷电bridge/windows-bridge-state
 * 显式覆盖：环境变量 DSH_BRIDGE_NOTES_ROOT（绝对路径）。
 */
function resolveAllowedRoot() {
  const override = String(process.env.DSH_BRIDGE_NOTES_ROOT || '').trim();
  if (override && path.isAbsolute(override)) return path.resolve(override);
  const candidates = [
    path.resolve(BRIDGE_DIR, '..', 'windows-bridge-state'),
    path.resolve(BRIDGE_DIR, '..', '雷电bridge', 'windows-bridge-state'),
  ];
  return candidates.find((dir) => {
    try {
      return fs.existsSync(dir);
    } catch {
      return false;
    }
  }) || candidates[0];
}

export const ALLOWED_ROOT = resolveAllowedRoot();
export const DEFAULT_NOTES_DIR = path.join(ALLOWED_ROOT, 'notes');

function fail(reason, extra = {}) {
  return { ok: false, reason, ...extra };
}

/** 幂等键：原始 taskId 的 sha1 前 8 位（不依赖清洗后的文件名，避免碰撞）。 */
export function idToken(taskId) {
  return crypto.createHash('sha1').update(String(taskId), 'utf8').digest('hex').slice(0, 8);
}

function safeName(taskId) {
  const raw = String(taskId || '').trim();
  if (!raw) return '';
  const filtered = raw.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);
  if (!filtered) return '';
  if (filtered.includes('..')) return '';
  return filtered;
}

function stamp(at) {
  const d = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 逐级检查 + realpath 比对；返回绝对路径，不安全则抛错。 */
function assertSafeDir(dir) {
  const abs = path.resolve(String(dir || ''));
  const rootLower = ALLOWED_ROOT.toLowerCase();
  const absLower = abs.toLowerCase();
  if (!(absLower === rootLower || absLower.startsWith(rootLower + path.sep))) {
    throw new Error(`notes 目录不在允许范围内：${abs}`);
  }

  const parts = abs.split(path.sep).filter(Boolean); // ['D:', 'Administrator', ...]
  let cur = parts[0].endsWith(':') ? parts[0] + path.sep : path.sep;
  for (const part of parts.slice(1)) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (e && e.code === 'ENOENT') throw new Error(`notes 目录不存在：${cur}`);
      throw e;
    }
    if (st.isSymbolicLink()) throw new Error(`notes 路径含符号链接/联接：${cur}`);
    if (!st.isDirectory()) throw new Error(`notes 路径不是目录：${cur}`);
  }

  const real = fs.realpathSync.native(abs);
  if (path.resolve(real).toLowerCase() !== absLower) {
    throw new Error(`notes 目录被重定向：${abs} → ${real}`);
  }
  return abs;
}

function findExisting(dir, token) {
  const marker = `-${token}-`;
  const hits = fs.readdirSync(dir).filter((name) => name.includes(marker) && name.endsWith('.md'));
  return hits.length ? hits.sort()[0] : '';
}

/**
 * 写一份「未归因发送」笔记。
 *
 * @param {object} input
 * @param {string} input.taskId    原始任务 id（幂等键）
 * @param {string} input.text      发出去的正文
 * @param {string} [input.dir]     notes 目录，默认 DEFAULT_NOTES_DIR，不允许跳出 ALLOWED_ROOT
 * @param {string} [input.error]   任务失败时的错误文本
 * @param {object} [input.detail]  三态判定的 detail（conv/users/生成态等）
 * @param {Date|string} [input.at] 时间
 * @returns {{ok:boolean, reason?:string, file?:string, skipped?:boolean}}
 */
export function writeRawNote(input = {}) {
  try {
    const taskId = String(input.taskId || '').trim();
    const name = safeName(taskId);
    if (!name) return fail('invalid_task_id');
    const token = idToken(taskId);

    const dir = assertSafeDir(input.dir || DEFAULT_NOTES_DIR);

    const existing = findExisting(dir, token);
    if (existing) return { ok: true, skipped: true, file: path.join(dir, existing) };

    const at = input.at ? new Date(input.at) : new Date();
    const file = path.join(dir, `${name}-${token}-${stamp(at)}.md`);
    const body = [
      '# 未归因发送记录',
      '',
      `- 任务：${taskId}`,
      `- 时间：${Number.isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString()}`,
      `- 失败信息：${String(input.error || '').trim() || '（未提供）'}`,
      `- 判定细节：${JSON.stringify(input.detail || {}, null, 0)}`,
      '',
      '## 当时发出去的正文',
      '',
      '```text',
      String(input.text || ''),
      '```',
      '',
      '> 这份记录由 note-unattributed.js 生成：该任务已经点过发送，但无法确认回复归属；',
      '> 为避免重复提问，系统没有自动重发。请人工核对上面这段正文是否已经在会话里。',
      ''
    ].join('\n');

    // 写前再校验一次（不是复用上面的结果）
    assertSafeDir(dir);

    let fd;
    try {
      fd = fs.openSync(file, 'wx');
    } catch (e) {
      if (e && e.code === 'EEXIST') return { ok: true, skipped: true, file };
      return fail(`open_failed:${e && e.code ? e.code : 'unknown'}`);
    }
    try {
      fs.writeFileSync(fd, body, 'utf8');
    } finally {
      fs.closeSync(fd);
    }

    // 写后复检：目录若被替换，删掉刚写的文件并报失败。
    try {
      assertSafeDir(dir);
    } catch (e) {
      try {
        fs.unlinkSync(file);
      } catch (unlinkError) {
        // 回滚也失败：这属于严重错误，必须单独记录，不能静默。
        console.error('[note-unattributed] 严重错误：写后目录校验失败且回滚失败', {
          file,
          verify_error: e && e.message,
          unlink_error: unlinkError && unlinkError.message
        });
        return fail('dir_changed_rollback_failed', { file });
      }
      return fail('dir_changed', { file: '' });
    }

    return { ok: true, file };
  } catch (e) {
    return fail(String((e && e.message) || e));
  }
}

export default { writeRawNote, idToken, ALLOWED_ROOT, DEFAULT_NOTES_DIR };
