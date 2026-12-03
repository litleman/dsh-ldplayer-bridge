/**
 * In-memory task queue with JSON snapshot persistence.
 *
 * State machine (protocol v1):
 *   queued -> leased -> succeeded | failed
 *          -> timed_out | cancelled
 *   leased -> queued   (lease expired, retry budget left)
 *
 * Invariants:
 *  - a task is leased to at most one client at a time (single-threaded mutation,
 *    check-and-set in one tick);
 *  - terminal results are idempotent (same payload again = 200 duplicate);
 *  - a task never disappears silently: restart re-queues unfinished work.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ensureDir, nowIso, writeFileAtomic } from './util.js';

const TERMINAL = new Set(['succeeded', 'failed', 'timed_out', 'cancelled']);

export class TaskStore {
  constructor({ stateFile, logFile = null, limits, logging = {}, logger = null }) {
    this.stateFile = stateFile;
    this.logFile = logFile;
    this.limits = limits;
    this.logging = logging;
    this.logger = logger; // (level, message, fields) => void
    this.seq = 0;
    this.tasks = new Map(); // id -> task
    this.clients = new Map(); // client_id -> client record
    // 会话隔离：session_id -> { id, url, updated_at }。同一个 Via 页面会被多个 DSH
    // 会话共用，如果不记"这个会话上次在哪个对话里"，任务就会被塞进别人的对话里。
    this.conversations = new Map();
    // 页面当前对话属于哪个 DSH 会话。null = 还没归属（兼容旧行为：任何会话都能用当前页面）。
    this.pageSessions = new Map();
    this.saveTimer = null;
    this.saveChain = Promise.resolve();
    this.startedAt = nowIso();
  }

  // ---------- lifecycle ----------

  async load() {
    try {
      const raw = await fs.readFile(this.stateFile, 'utf8');
      const snapshot = JSON.parse(raw);
      this.seq = Number.isInteger(snapshot.seq) ? snapshot.seq : 0;
      for (const task of snapshot.tasks || []) {
        if (!task || !task.id) continue;
        this.tasks.set(task.id, task);
      }
      for (const client of snapshot.clients || []) {
        if (client && client.client_id) this.clients.set(client.client_id, client);
      }
      for (const conv of snapshot.conversations || []) {
        if (conv && conv.session_id) this.conversations.set(conv.session_id, conv);
      }
      for (const entry of snapshot.page_sessions || []) {
        if (entry && entry.client_id) this.pageSessions.set(entry.client_id, entry.session_id || null);
      }
      const recovered = this._requeueUnfinished('bridge_restarted');
      this.log('info', 'state_loaded', { tasks: this.tasks.size, clients: this.clients.size, requeued: recovered });
      return { loaded: true, tasks: this.tasks.size, recovered };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.log('warn', 'state_load_failed', { error: String(err.message || err) });
      }
      return { loaded: false, tasks: 0, recovered: 0 };
    }
  }

  _requeueUnfinished(reason) {
    let recovered = 0;
    for (const task of this.tasks.values()) {
      if (TERMINAL.has(task.status)) continue;
      if (task.status === 'queued') continue;
      task.status = 'queued';
      task.client_id = null;
      task.leased_at = null;
      task.lease_expires_at = null;
      task.requeued_at = nowIso();
      task.notes = [...(task.notes || []), reason];
      recovered += 1;
    }
    if (recovered) this.scheduleSave();
    return recovered;
  }

  async flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this._writeSnapshot();
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this._writeSnapshot().catch(() => {});
    }, 120);
    if (typeof this.saveTimer.unref === 'function') this.saveTimer.unref();
  }

  _writeSnapshot() {
    const snapshot = {
      version: 1,
      saved_at: nowIso(),
      seq: this.seq,
      tasks: [...this.tasks.values()],
      clients: [...this.clients.values()],
      conversations: [...this.conversations.values()],
      page_sessions: [...this.pageSessions.entries()].map(([client_id, session_id]) => ({ client_id, session_id }))
    };
    const data = `${JSON.stringify(snapshot, null, 2)}\n`;
    this.saveChain = this.saveChain
      .then(async () => {
        await ensureDir(path.dirname(this.stateFile));
        await writeFileAtomic(this.stateFile, data);
      })
      .catch((err) => this.log('warn', 'state_save_failed', { error: String(err.message || err) }));
    return this.saveChain;
  }

  // ---------- logging ----------

  log(level, event, fields = {}) {
    const entry = { at: nowIso(), level, event, ...fields };
    // Task text and replies are only logged when explicitly enabled.
    if (this.logger) this.logger(level, event, fields);
    if (!this.logFile) return;
    this._appendLog(`${JSON.stringify(entry)}\n`);
  }

  _appendLog(line) {
    ensureDir(path.dirname(this.logFile))
      .then(() => fs.appendFile(this.logFile, line, 'utf8'))
      .catch(() => {});
  }

  // ---------- task creation ----------

  nextId() {
    this.seq += 1;
    return `req-${String(this.seq).padStart(6, '0')}`;
  }

  createTask({ text, action = 'send', session_id = 'chatgpt-main', timeout_seconds, client_id = null, meta = null }) {
    // `new-chat` opens a fresh conversation in the page and sends nothing, so it
    // needs no prompt text; `probe` reports page statistics; `send` (the default)
    // still requires a prompt.
    const kind = action === 'new-chat' || action === 'probe' ? action : 'send';
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (kind === 'send' && !trimmed) {
      return { error: { status: 400, code: 'empty_text', message: 'text 不能为空。' } };
    }
    if (trimmed.length > this.limits.maxTextChars) {
      return {
        error: {
          status: 400,
          code: 'text_too_long',
          message: `text 超过 ${this.limits.maxTextChars} 字符上限（当前 ${trimmed.length}）。`
        }
      };
    }
    const queued = [...this.tasks.values()].filter((t) => t.status === 'queued' || t.status === 'leased' || t.status === 'running').length;
    if (queued >= this.limits.maxQueuedTasks) {
      return { error: { status: 503, code: 'queue_full', message: `未完成任务已达上限 ${this.limits.maxQueuedTasks}。` } };
    }
    const timeout = Number.isFinite(Number(timeout_seconds))
      ? Math.min(this.limits.maxTimeoutSeconds, Math.max(5, Math.round(Number(timeout_seconds))))
      : this.limits.defaultTimeoutSeconds;

    const created = nowIso();
    const task = {
      id: this.nextId(),
      action: kind,
      text: trimmed,
      session_id: String(session_id || 'chatgpt-main').slice(0, 64),
      created_at: created,
      timeout_seconds: timeout,
      deadline_at: new Date(Date.parse(created) + timeout * 1000).toISOString(),
      target_client: client_id ? String(client_id).slice(0, 64) : null,
      status: 'queued',
      client_id: null,
      attempts: 0,
      leased_at: null,
      lease_expires_at: null,
      completed_at: null,
      reply: null,
      error: null,
      meta,
      notes: []
    };
    this.tasks.set(task.id, task);
    this._pruneFinished();
    this.scheduleSave();
    this.log('info', 'task_created', {
      task_id: task.id,
      action: kind,
      timeout_seconds: timeout,
      text_chars: trimmed.length,
      ...(this.logging.taskText ? { text: trimmed } : {})
    });
    return { task };
  }

  _pruneFinished() {
    const finished = [...this.tasks.values()]
      .filter((t) => TERMINAL.has(t.status))
      .sort((a, b) => Date.parse(a.completed_at || a.created_at) - Date.parse(b.completed_at || b.created_at));
    const excess = finished.length - this.limits.maxRetainedTasks;
    if (excess <= 0) return;
    for (const task of finished.slice(0, excess)) this.tasks.delete(task.id);
  }

  // ---------- conversations (会话隔离) ----------

  /**
   * 取某个 DSH 会话上次所在对话。没有记录时返回 null：这时候沿用页面当前对话，
   * 第一次使用不会强行跳转，行为与旧版一致。
   */
  conversationFor(sessionId) {
    const record = this.conversations.get(String(sessionId || ''));
    return record && record.id ? record : null;
  }

  /**
   * 记录会话所在对话。只在真的变化时落盘：心跳每次都会带 conv，
   * 不做去重会变成每 1.8 秒写一次状态文件。
   */
  setConversation(sessionId, { id, url = '', source = 'page' }) {
    const key = String(sessionId || '');
    const convId = String(id || '').trim();
    if (!key || !convId) return { ok: false, reason: 'missing' };
    const before = this.conversations.get(key) || null;
    const nextUrl = String(url || '').trim() || (convId.startsWith('c-') || convId.startsWith('p-') ? '' : `/c/${convId}`);
    if (before && before.id === convId && before.url === nextUrl) return { ok: true, changed: false, conversation: before };
    const record = { session_id: key, id: convId, url: nextUrl, source, updated_at: nowIso() };
    this.conversations.set(key, record);
    this.scheduleSave();
    this.log('info', before ? 'conversation_changed' : 'conversation_bound', {
      session_id: key,
      from: before ? before.id : null,
      to: convId,
      source
    });
    return { ok: true, changed: true, conversation: record };
  }

  clearConversation(sessionId) {
    const key = String(sessionId || '');
    if (!this.conversations.delete(key)) return { ok: true, cleared: false };
    this.scheduleSave();
    this.log('info', 'conversation_cleared', { session_id: key });
    return { ok: true, cleared: true };
  }

  // 记录"页面当前这份对话是谁的"。任务成功后由 submitResult 更新，
  // 之后别的会话的任务会被先要求新建对话，从根本上避免两个会话共用一份上下文。
  setPageSession(clientId, sessionId) {
    const client = String(clientId || '');
    const key = String(sessionId || '') || null;
    if (!client) return { ok: false, reason: 'missing-client' };
    const before = this.pageSessions.get(client) || null;
    if (before === key) return { ok: true, changed: false, page_session: key };
    this.pageSessions.set(client, key);
    this.scheduleSave();
    this.log('info', 'page_session_changed', { from: before, to: key });
    return { ok: true, changed: true, page_session: key };
  }

  listConversations() {
    return [...this.conversations.values()].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  }

  // ---------- leasing ----------

  leaseNext(clientId, heartbeat = {}, options = {}) {
    this.touchClient(clientId, heartbeat);
    this.sweep();
    const now = Date.now();
    const pageConv = String((options && options.conversationId) || '').trim();
    const queue = [...this.tasks.values()]
      .filter((t) => t.status === 'queued')
      .filter((t) => !t.target_client || t.target_client === clientId)
      .filter((t) => Date.parse(t.deadline_at) > now)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

    // 会话隔离：任务只能发给"页面当前对话属于它自己"的会话。
    // new-chat 例外（它本来就要新建对话）；页面还没有归属（null）时沿用当前页面（兼容旧行为）。
    //
    // 为什么用"页面归属会话"而不是对话 URL：ChatGPT 项目里的新对话 URL 仍停在 /g/<id>/project，
    // 拿不到 /c/<id>（2026-12-03 实测），所以以"这个页面当前是谁的对话"为准，
    // 会话一换就强制新建对话，比 URL 比对更可靠，也不依赖页面结构。
    const fits = (t) => {
      if ((t.action || 'send') === 'new-chat') return true;
      const conv = this.conversationFor(t.session_id);
      if (conv && pageConv) return conv.id === pageConv;
      // 明确指定了目标客户端的任务：调用方已经接受"就用这个页面"，不再被页面归属拦下。
      if (t.target_client && t.target_client === clientId) return true;
      const pageSession = this.pageSessions.get(clientId) || null;
      return !pageSession || pageSession === String(t.session_id || '');
    };
    const candidate = queue.find(fits) || null;

    if (!candidate) {
      // 队列里有任务，但页面属于别的会话：先让脚本新建一个对话，下一轮再领。
      const blocked = queue.find((t) => (t.action || 'send') !== 'new-chat');
      if (blocked) {
        const conv = this.conversationFor(blocked.session_id);
        if (conv && conv.id) {
          return {
            task: null,
            switch_conversation: {
              task_id: blocked.id,
              session_id: blocked.session_id,
              id: conv.id,
              url: conv.url || `/c/${conv.id}`,
              note: '页面停在其他会话的对话里：先跳回本会话绑定过的对话，再领取任务。'
            }
          };
        }
        return {
          task: null,
          switch_conversation: {
            mode: 'new-chat',
            task_id: blocked.id,
            session_id: blocked.session_id,
            note: '页面当前对话属于其他会话：先新建对话，再领取任务。'
          }
        };
      }
      return { task: null };
    }

    candidate.status = 'leased';
    candidate.client_id = clientId;
    candidate.attempts += 1;
    candidate.leased_at = nowIso();
    candidate.lease_expires_at = new Date(now + this.limits.leaseSeconds * 1000).toISOString();

    const client = this.clients.get(clientId);
    if (client) client.lease_count = (client.lease_count || 0) + 1;
    this.scheduleSave();
    this.log('info', 'task_leased', {
      task_id: candidate.id,
      client_id: clientId,
      attempt: candidate.attempts,
      ...(this.logging.taskText ? { text: candidate.text } : {})
    });
    return {
      task: {
        id: candidate.id,
        action: candidate.action || 'send',
        text: candidate.text,
        session_id: candidate.session_id,
        conversation_id: (this.conversationFor(candidate.session_id) || {}).id || '',
        created_at: candidate.created_at,
        timeout_seconds: candidate.timeout_seconds
      }
    };
  }

  // ---------- results ----------

  submitResult({ taskId, clientId, status, reply, error, completed = true }) {
    const task = this.tasks.get(taskId);
    if (!task) return { error: { status: 404, code: 'task_not_found', message: `任务 ${taskId} 不存在。` } };

    const normalized = status === 'success' ? 'success' : 'error';
    if (TERMINAL.has(task.status)) {
      const sameOutcome =
        (normalized === 'success' && task.status === 'succeeded' && task.reply === (reply || '').slice(0, this.limits.maxReplyChars)) ||
        (normalized === 'error' && task.status === 'failed' && task.error === (error || '').slice(0, 2000));
      if (sameOutcome) {
        return { task: this.publicTask(task), duplicate: true };
      }
      return {
        error: {
          status: 409,
          code: 'already_finished',
          message: `任务 ${taskId} 已处于终态 ${task.status}，拒绝覆盖。`,
          extra: { current_status: task.status }
        }
      };
    }

    if (task.status !== 'leased' && task.status !== 'running') {
      return {
        error: {
          status: 409,
          code: 'not_leased',
          message: `任务 ${taskId} 当前状态为 ${task.status}，没有交给任何客户端。`,
          extra: { current_status: task.status }
        }
      };
    }
    if (task.client_id && clientId && task.client_id !== clientId) {
      return {
        error: {
          status: 409,
          code: 'not_lease_owner',
          message: `任务 ${taskId} 由 ${task.client_id} 领取，${clientId} 不能提交结果。`
        }
      };
    }

    task.completed_at = nowIso();
    task.lease_expires_at = null;
    if (normalized === 'success') {
      const text = typeof reply === 'string' ? reply : '';
      if (!text.trim()) {
        task.status = 'failed';
        task.error = '客户端报告成功，但 reply 为空。';
      } else {
        task.status = 'succeeded';
        task.reply = text.slice(0, this.limits.maxReplyChars);
      }
    } else {
      task.status = 'failed';
      task.error = String(error || '客户端报告未知错误。').slice(0, 2000);
    }
    // 这份对话现在归这个会话：即使任务失败，页面也确实停在了它的对话里。
    if (task.session_id && (clientId || task.client_id)) this.setPageSession(clientId || task.client_id, task.session_id);
    this.scheduleSave();
    this.log('info', 'task_result', {
      task_id: task.id,
      client_id: clientId || task.client_id,
      status: task.status,
      reply_chars: task.reply ? task.reply.length : 0,
      ...(this.logging.taskText ? { reply: task.reply, error: task.error } : {}),
      completed: Boolean(completed)
    });
    return { task: this.publicTask(task) };
  }

  // ---------- reads & control ----------

  get(taskId) {
    const task = this.tasks.get(taskId);
    return task ? this.publicTask(task) : null;
  }

  /** Full record for the DSH side: includes the prompt text. */
  publicTask(task) {
    return {
      id: task.id,
      action: task.action || 'send',
      status: task.status,
      session_id: task.session_id,
      created_at: task.created_at,
      timeout_seconds: task.timeout_seconds,
      deadline_at: task.deadline_at,
      client_id: task.client_id,
      attempts: task.attempts,
      leased_at: task.leased_at,
      lease_expires_at: task.lease_expires_at,
      completed_at: task.completed_at,
      reply: task.reply,
      error: task.error,
      text: task.text,
      notes: task.notes || []
    };
  }

  list({ limit = 50, status = null } = {}) {
    let rows = [...this.tasks.values()];
    if (status) rows = rows.filter((t) => t.status === status);
    rows.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return rows.slice(0, limit).map((t) => this.publicTask(t));
  }

  cancel(taskId, reason = 'cancelled_by_dsh') {
    const task = this.tasks.get(taskId);
    if (!task) return { error: { status: 404, code: 'task_not_found', message: `任务 ${taskId} 不存在。` } };
    if (TERMINAL.has(task.status)) {
      return { error: { status: 409, code: 'already_finished', message: `任务 ${taskId} 已是终态 ${task.status}。` } };
    }
    task.status = 'cancelled';
    task.completed_at = nowIso();
    task.lease_expires_at = null;
    task.error = `已取消（${reason}）。`;
    task.notes = [...(task.notes || []), reason];
    this.scheduleSave();
    this.log('info', 'task_cancelled', { task_id: task.id, reason });
    return { task: this.publicTask(task) };
  }

  // ---------- expiry sweep ----------

  sweep() {
    const now = Date.now();
    let changed = 0;
    for (const task of this.tasks.values()) {
      if (TERMINAL.has(task.status)) continue;
      const deadline = Date.parse(task.deadline_at);
      if (Number.isFinite(deadline) && now >= deadline) {
        task.status = 'timed_out';
        task.completed_at = nowIso();
        task.lease_expires_at = null;
        task.error = `任务超时（${task.timeout_seconds}s）未完成。`;
        changed += 1;
        this.log('info', 'task_timed_out', { task_id: task.id, client_id: task.client_id });
        continue;
      }
      if (task.status === 'leased' && task.lease_expires_at && now >= Date.parse(task.lease_expires_at)) {
        if (task.attempts < this.limits.maxLeaseAttempts) {
          task.status = 'queued';
          task.client_id = null;
          task.leased_at = null;
          task.lease_expires_at = null;
          task.requeued_at = nowIso();
          task.notes = [...(task.notes || []), 'lease_expired_requeued'];
          changed += 1;
          this.log('warn', 'task_requeued', { task_id: task.id, attempts: task.attempts });
        } else {
          task.status = 'failed';
          task.completed_at = nowIso();
          task.lease_expires_at = null;
          task.error = 'Via 领取任务后未回传结果（lease 过期，重试次数用尽）。';
          changed += 1;
          this.log('warn', 'task_lease_dead', { task_id: task.id, attempts: task.attempts });
        }
      }
    }
    if (changed) this.scheduleSave();
    return changed;
  }

  // ---------- clients ----------

  touchClient(clientId, heartbeat = {}) {
    if (!clientId) return null;
    const now = nowIso();
    const client = this.clients.get(clientId) || {
      client_id: clientId,
      first_seen_at: now,
      last_seen_at: null,
      last_poll_at: null,
      lease_count: 0,
      last_error: null,
      page: null,
      script_version: null,
      build: null
    };
    client.last_seen_at = now;
    client.last_poll_at = now;
    if (heartbeat.page) client.page = String(heartbeat.page).slice(0, 512);
    if (heartbeat.ready !== undefined) client.ready = heartbeat.ready === true || heartbeat.ready === '1' || heartbeat.ready === 'true';
    if (heartbeat.generating !== undefined) {
      client.generating = heartbeat.generating === true || heartbeat.generating === '1' || heartbeat.generating === 'true';
    }
    if (heartbeat.script_version) client.script_version = String(heartbeat.script_version).slice(0, 32);
    if (heartbeat.build) client.build = String(heartbeat.build).slice(0, 32);
    if (heartbeat.error) client.last_error = String(heartbeat.error).slice(0, 500);
    this.clients.set(clientId, client);
    this.scheduleSave();
    return client;
  }

  listClients() {
    return [...this.clients.values()].sort((a, b) => String(b.last_seen_at).localeCompare(String(a.last_seen_at)));
  }

  stats() {
    const counts = { queued: 0, leased: 0, running: 0, succeeded: 0, failed: 0, timed_out: 0, cancelled: 0 };
    for (const task of this.tasks.values()) {
      if (counts[task.status] !== undefined) counts[task.status] += 1;
    }
    return { total: this.tasks.size, ...counts, started_at: this.startedAt };
  }
}
