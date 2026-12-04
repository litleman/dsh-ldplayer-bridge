/**
 * Bridge HTTP server (protocol v1.1).
 *
 * Two faces, one process:
 *   Via userscript  -> GET /v1/tasks/next, POST /v1/tasks/{id}/result
 *   DSH tool layer  -> POST /v1/tasks, GET /v1/tasks/{id}, POST /v1/tasks/{id}/cancel,
 *                      GET /v1/status, GET /v1/clients
 *
 * Safety rails: loopback-only bind, loopback-only peers, constant-time token
 * compare, hard body cap, task text cap, queue cap, per-client poll throttle.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { TaskStore } from './store.js';
import { SleepController } from './sleep.js';
import { HttpError, PROTOCOL, SERVER_NAME, SERVER_VERSION, clampInt, isLoopback, nowIso, readJsonBody, sendJson, tokenMatches } from './util.js';

const TASK_ID_RE = /^req-\d{6,}$/;

export async function createBridgeServer({ config, stateFile, logFile, logger = null }) {
  const limits = config.limits;
  const store = new TaskStore({
    stateFile: stateFile || config.stateFile,
    logFile: logFile || config.logFile,
    limits,
    logging: config.logging,
    logger
  });
  await store.load();

  // 休眠控制器跑在 Bridge 进程里（用户关掉 DSH 也照常计时），状态落盘到 config.json。
  const sleep = new SleepController({ config, store, log: (level, event, data) => store.log(level, event, data) });
  sleep.start();

  const lastPollByClient = new Map();
  const startedAt = nowIso();

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) {
        try { res.destroy(); } catch { /* already gone */ }
        return;
      }
      const status = err instanceof HttpError ? err.status : 500;
      const code = err instanceof HttpError ? err.code : 'internal_error';
      if (!(err instanceof HttpError)) {
        store.log('warn', 'request_failed', { error: String(err && err.message ? err.message : err) });
      }
      if (status === 413) res.setHeader('Connection', 'close');
      sendJson(res, status, { error: code, message: String(err && err.message ? err.message : err), ...(err && err.extra ? err.extra : {}) });
    });
  });

  server.headersTimeout = 15000;
  server.requestTimeout = 20000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 50;

  const sweeper = setInterval(() => {
    try { store.sweep(); } catch { /* sweep must never take the server down */ }
  }, 1000);
  if (typeof sweeper.unref === 'function') sweeper.unref();

  async function handle(req, res) {
    const peer = req.socket.remoteAddress;
    if (!isLoopback(peer)) {
      store.log('warn', 'peer_rejected', { peer: String(peer || 'unknown') });
      return sendJson(res, 403, { error: 'forbidden_peer', message: 'Bridge 只接受来自回环地址的请求。' });
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const segments = url.pathname.split('/').filter(Boolean);

    if (req.method === 'GET' && url.pathname === '/v1/health') {
      requireToken(req);
      return sendJson(res, 200, {
        status: 'ok',
        protocol: PROTOCOL,
        server: SERVER_NAME,
        version: SERVER_VERSION,
        server_time: nowIso(),
        uptime_seconds: Math.round((Date.now() - Date.parse(startedAt)) / 1000),
        // 休眠时 Bridge 仍然在线：health 必须继续 200，不能因为页面睡下就报"不在线"。
        sleeping: sleep.sleeping
      });
    }

    if (req.method === 'GET' && url.pathname === '/v1/status') {
      requireToken(req);
      return sendJson(res, 200, statusPayload());
    }

    if (req.method === 'GET' && url.pathname === '/v1/clients') {
      requireToken(req);
      return sendJson(res, 200, { clients: store.listClients() });
    }

    // ---- one-tap userscript install ----
    // The token rides in the path (not the query) so the URL still ends in
    // `.user.js`; Via only offers its install prompt for that suffix.
    if (req.method === 'GET' && segments[0] === 'install' && segments.length === 3) {
      const supplied = segments[1] || url.searchParams.get('token') || '';
      if (!tokenMatches(supplied, config.token)) {
        throw new HttpError(401, 'unauthorized', '安装链接的 token 不匹配。');
      }
      const scriptName = segments[2];
      const scriptFile = {
        'bridge.user.js': config.userscriptPath,
        'diagnostic.user.js': config.diagnosticPath
      }[scriptName];
      if (!scriptFile) throw new HttpError(404, 'not_found', `未知脚本 ${scriptName}`);
      const source = fs
        .readFileSync(scriptFile, 'utf8')
        .replaceAll('__BRIDGE_BASE__', `http://${config.host}:${config.port}`)
        .replaceAll('__BRIDGE_TOKEN__', config.token)
        .replaceAll('__CLIENT_ID__', config.clientId);
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Disposition': `inline; filename="${scriptName}"`
      });
      return res.end(source);
    }

    // ---- page DOM snapshot reported by the in-page script ----
    // Reply detection depends on ChatGPT's DOM, which changes often. The
    // diagnostic script POSTs what it sees here so the host side can adjust
    // selectors without guesswork.
    if (req.method === 'POST' && url.pathname === '/v1/diag/page') {
      requireToken(req);
      const body = await readJsonBody(req, 262144);
      const reportPath = path.join(path.dirname(config.stateFile), 'page-report.json');
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, JSON.stringify({ received_at: nowIso(), ...body }, null, 2), 'utf8');
      return sendJson(res, 200, { ok: true, saved_to: reportPath });
    }

    // ---- 休眠页：ChatGPT 标签页导航到这里，页面脚本的轮询定时器随之停止 ----
    // 这是一个近乎空白的页面，只保留一个 25s 的长轮询等唤醒信号；不碰 cookie，
    // 也不 force-stop mark.via，所以登录态原样保留。
    if (req.method === 'GET' && segments[0] === 'sleep' && segments.length === 2) {
      currentToken(); // 轮换后旧的 /sleep 链接必须立即失效，与 API 口径一致
      if (!tokenMatches(segments[1] || '', config.token)) {
        throw new HttpError(401, 'unauthorized', '休眠页链接的 token 不匹配。');
      }
      return sendHtml(res, sleepPageHtml());
    }

    if (req.method === 'GET' && url.pathname === '/v1/sleep') {
      requireToken(req);
      return sendJson(res, 200, { ok: true, status: 'ok', ...sleep.summary() });
    }

    if (req.method === 'GET' && url.pathname === '/v1/sleep/wait') {
      requireToken(req);
      const hold = clampInt(url.searchParams.get('hold'), 1, 60, null);
      const payload = await sleep.hold(hold || undefined);
      return sendJson(res, 200, payload);
    }

    if (req.method === 'POST' && url.pathname === '/v1/sleep') {
      requireToken(req);
      const body = await readJsonBody(req, limits.maxBodyBytes);
      const reason = typeof body.reason === 'string' && body.reason ? body.reason.slice(0, 120) : 'manual';
      const result = await sleep.beginSleep(reason, { force: body.force === true });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/v1/wake') {
      requireToken(req);
      const body = await readJsonBody(req, limits.maxBodyBytes);
      const reason = typeof body.reason === 'string' && body.reason ? body.reason.slice(0, 120) : 'manual';
      const result = await sleep.wake({ reason, timeoutSeconds: body.timeout_seconds });
      return sendJson(res, 200, result);
    }

    // ---- Via side ----
    if (req.method === 'GET' && url.pathname === '/v1/tasks/next') {
      requireToken(req);
      const clientId = (url.searchParams.get('client_id') || '').trim();
      if (!clientId) throw new HttpError(400, 'missing_client_id', '缺少 client_id。');
      throttlePoll(clientId);
      // Missing query parameters must stay `undefined` (not null): a null
      // would be recorded as a heartbeat and reset ready/generating to false.
      const param = (name) => {
        const value = url.searchParams.get(name);
        return value === null ? undefined : value;
      };
      const heartbeat = {
        page: param('page') || null,
        ready: param('ready'),
        generating: param('generating'),
        script_version: param('v') || null,
        // 构建标识：可选。旧版脚本不带这个参数时必须保持 null（而不是变成心跳，
        // 否则会把 ready/generating 重置掉），所以只在真的传了值时才填。
        build: param('build') || null,
        error: param('err') || null
      };
      // 休眠中：让页面导航到休眠页（脚本收到后清掉轮询定时器）。
      // 宽限期后的心跳视为"页面自己醒来了"，直接恢复成醒着并按正常流程领任务。
      if (sleep.sleeping) {
        const decision = await sleep.onSleepingHeartbeat(clientId, heartbeat);
        if (decision !== 'cleared') {
          return sendJson(res, 200, {
            task: null,
            action: 'sleep',
            sleep_url: sleep.sleepUrl(),
            since: sleep.sleepingSince,
            note: 'Bridge 在休眠：脚本应 location.replace(sleep_url) 并停止轮询定时器。'
          });
        }
      }
      const result = store.leaseNext(clientId, heartbeat, { conversationId: param('conv') || '' });
      if (result && result.task) sleep.touch('task_leased');
      return sendJson(res, 200, result);
    }

    if (segments[1] === 'tasks' && segments[3] === 'result' && req.method === 'POST') {
      requireToken(req);
      const taskId = decodeURIComponent(segments[2]);
      assertTaskId(taskId);
      const body = await readJsonBody(req, limits.maxBodyBytes);
      const clientId = typeof body.client_id === 'string' ? body.client_id.trim() : '';
      if (!clientId) throw new HttpError(400, 'missing_client_id', 'result 必须带 client_id。');
      if (body.status !== 'success' && body.status !== 'error') {
        throw new HttpError(400, 'invalid_status', 'result.status 只能是 success 或 error。');
      }
      const outcome = store.submitResult({
        taskId,
        clientId,
        status: body.status,
        reply: typeof body.reply === 'string' ? body.reply : '',
        error: typeof body.error === 'string' ? body.error : '',
        completed: body.completed !== false
      });
      if (outcome.error) throw new HttpError(outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.extra);
      // 会话隔离：脚本回传它实际所在的对话。新建对话（new-chat 或页面自己换会话）
      // 时这里就把绑定更新掉，下次任务才能被送到正确的地方。
      const convId = typeof body.conversation_id === 'string' ? body.conversation_id.trim() : '';
      if (convId && outcome.task) {
        store.setConversation(outcome.task.session_id, {
          id: convId,
          url: typeof body.conversation_url === 'string' ? body.conversation_url.trim() : '',
          source: body.status === 'success' ? 'result' : 'result_failed'
        });
      }
      sleep.touch('task_result');
      return sendJson(res, 200, { ok: true, duplicate: Boolean(outcome.duplicate), task: outcome.task });
    }

    // ---- DSH side ----
    if (req.method === 'POST' && url.pathname === '/v1/tasks') {
      requireToken(req);
      const body = await readJsonBody(req, limits.maxBodyBytes);
      // 探活先行：睡着就先唤醒；唤醒失败直接 503 并附带每一步的结果，不静默排队。
      await sleep.ensureAwake('task_created');
      sleep.touch('task_created');
      const created = store.createTask({
        text: body.text,
        action: body.action,
        session_id: body.session_id,
        timeout_seconds: body.timeout_seconds,
        client_id: body.client_id || null,
        meta: body.meta || null
      });
      if (created.error) throw new HttpError(created.error.status, created.error.code, created.error.message);
      // 新建对话会换会话：先把旧绑定清掉，否则同一会话的后续任务会被拉回旧对话。
      // 新对话的 id 由脚本在 result 里回传，届时再写回绑定。
      if ((created.task.action || 'send') === 'new-chat') store.clearConversation(created.task.session_id);
      return sendJson(res, 201, { ok: true, task: store.get(created.task.id) });
    }

    if (req.method === 'GET' && url.pathname === '/v1/tasks') {
      requireToken(req);
      const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
      const status = url.searchParams.get('status');
      return sendJson(res, 200, { tasks: store.list({ limit, status }) });
    }

    if (segments[1] === 'tasks' && segments.length === 3 && req.method === 'GET') {
      requireToken(req);
      const taskId = decodeURIComponent(segments[2]);
      assertTaskId(taskId);
      const task = store.get(taskId);
      if (!task) throw new HttpError(404, 'task_not_found', `任务 ${taskId} 不存在。`);
      return sendJson(res, 200, { task });
    }

    if (segments[1] === 'tasks' && segments[3] === 'cancel' && req.method === 'POST') {
      requireToken(req);
      const taskId = decodeURIComponent(segments[2]);
      assertTaskId(taskId);
      const body = await readJsonBody(req, limits.maxBodyBytes);
      const outcome = store.cancel(taskId, typeof body.reason === 'string' ? body.reason : 'cancelled_by_dsh');
      if (outcome.error) throw new HttpError(outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.extra);
      return sendJson(res, 200, { ok: true, task: outcome.task });
    }

    throw new HttpError(404, 'not_found', `未知端点 ${req.method} ${url.pathname}`);
  }

  function statusPayload() {
    store.sweep();
    const stats = store.stats();
    const clients = store.listClients();
    return {
      status: 'ok',
      protocol: PROTOCOL,
      server: SERVER_NAME,
      version: SERVER_VERSION,
      server_time: nowIso(),
      uptime_seconds: Math.round((Date.now() - Date.parse(startedAt)) / 1000),
      listen: `${config.host}:${config.port}`,
      sleeping: sleep.sleeping,
      sleep: sleep.summary(),
      tasks: stats,
      // 会话隔离：每个 DSH 会话当前绑定的对话（最近更新在前）。
      conversations: store.listConversations(),
    page_sessions: store.pageSessions ? [...store.pageSessions.entries()].map(([client_id, session_id]) => ({ client_id, session_id })) : [],
      clients: clients.map((c) => ({
        client_id: c.client_id,
        last_seen_at: c.last_seen_at,
        page: c.page || null,
        ready: c.ready ?? null,
        generating: c.generating ?? null,
        script_version: c.script_version || null,
        build: c.build || null,
        lease_count: c.lease_count || 0,
        last_error: c.last_error || null
      }))
    };
  }

  /** 休眠页：近乎空白，只有一个长轮询等唤醒；唤醒后原地导航回 wakeUrl。 */
  function sleepPageHtml() {
    const hold = clampInt(sleep.cfg.holdSeconds, 1, 60, 25);
    return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>休眠中</title>
<style>html,body{margin:0;padding:0;height:100%;background:#ffffff}</style>
</head><body>
<script>
(function () {
  var token = ${JSON.stringify(config.token)};
  var hold = ${hold};
  var wakeUrl = ${JSON.stringify(sleep.wakeUrl)};
  document.title = '休眠中';
  function back(url) { document.title = '唤醒中'; location.replace(url || wakeUrl); }
  function tick() {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, (hold + 8) * 1000);
    fetch('/v1/sleep/wait?hold=' + hold, { cache: 'no-store', headers: { 'X-DSH-Token': token }, signal: ctl.signal })
      .then(function (r) { clearTimeout(timer); return r.json(); })
      .then(function (j) { if (j && j.wake) { back(j.url); return; } setTimeout(tick, 500); })
      .catch(function () { clearTimeout(timer); setTimeout(tick, 3000); });
  }
  tick();
})();
</script>
</body></html>`;
  }

  // token 热更新（2026-12-04 实测 401）：config.json 被 dsh-bridge token --rotate 改过之后，
  // 已经在跑的 serve 进程仍拿着启动时的旧 token，客户端怎么都 401。这里在内存值与请求头
  // 不匹配时按 mtime 重读一次配置文件；读不到就沿用内存值，绝不因此拒绝服务。
  let tokenFileMtime = 0;
  function currentToken() {
    const file = config.configPath;
    if (!file) return config.token;
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs !== tokenFileMtime) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const next = typeof parsed.token === 'string' ? parsed.token.trim() : '';
        if (next && next.length >= 32 && next !== config.token) {
          config.token = next;
          store.log('info', 'token_reloaded', { config_path: file, mtime_ms: Math.round(stat.mtimeMs) });
        }
        tokenFileMtime = stat.mtimeMs;
      }
    } catch { /* 读不到就沿用内存里的 token */ }
    return config.token;
  }

  function requireToken(req) {
    const supplied = typeof req.headers['x-dsh-token'] === 'string' ? req.headers['x-dsh-token'] : '';
    // 2026-12-04 实测：先比对内存值再读文件，会让轮换后的「旧 token」一直有效到重启。
    // 轮换的语义就是旧凭据立即失效，所以这里必须先按 mtime 热更新，再比。
    currentToken();
    if (!tokenMatches(supplied, config.token)) {
      throw new HttpError(401, 'unauthorized', 'X-DSH-Token 缺失或不匹配。');
    }
  }
  function throttlePoll(clientId) {
    const now = Date.now();
    const prev = lastPollByClient.get(clientId) || 0;
    const gap = now - prev;
    if (gap < limits.minPollIntervalMs) {
      throw new HttpError(429, 'poll_too_fast', `轮询过快：最小间隔 ${limits.minPollIntervalMs}ms。`, {
        retry_after_ms: limits.minPollIntervalMs - gap
      });
    }
    lastPollByClient.set(clientId, now);
    if (lastPollByClient.size > 200) lastPollByClient.clear();
  }

  return {
    server,
    store,
    sleep,
    startedAt,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          const address = server.address();
          resolve(address);
        });
      });
    },
    async close() {
      clearInterval(sweeper);
      sleep.stop();
      await new Promise((resolve) => server.close(() => resolve()));
      await store.flush();
    },
    status: statusPayload
  };
}

function assertTaskId(taskId) {
  if (!TASK_ID_RE.test(taskId)) throw new HttpError(400, 'invalid_task_id', `任务 ID 格式无效：${taskId}`);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(html)
  });
  res.end(html);
}

export function statePathsFor(config, overrides = {}) {
  return {
    stateFile: overrides.stateFile || config.stateFile,
    logFile: overrides.logFile || config.logFile
  };
}

export function defaultStateDir(config) {
  return path.dirname(config.stateFile);
}
