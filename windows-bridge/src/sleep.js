/**
 * 休眠 / 唤醒控制器（跑在 Bridge 进程里，不是插件里）。
 *
 * 为什么放在 Bridge：用户可能把 DSH 关掉、或者换会话，休眠计时与状态必须照常；
 * 插件只转发 gpt_sleep / gpt_wake 并读 sleeping 字段。
 *
 * 休眠怎么"省资源又不掉登录"：
 *   1. 页面脚本（ChatGPT 标签页里的用户脚本）收到 {action:'sleep'} 后
 *      清掉自己的轮询定时器，并 location.replace() 到 Bridge 提供的空白页
 *      `/sleep/<token>` —— ChatGPT 的 JS 整个卸载，CPU 掉下来；
 *   2. 空白页用一个 25s 的长轮询（不是 1.8s 的定时器）等唤醒信号，
 *      所以"轮询/心跳定时器"确实停了，只剩一个挂起的 HTTP 连接；
 *   3. 不碰 cookie、不清站点数据、不 force-stop mark.via、不动 adb reverse。
 *
 * 唤醒失败不静默：先等 wakeTimeoutSeconds，再自愈一次（adb reverse → 重开页面 →
 * 心跳确认），仍失败就把失败原因和每一步结果交回去，sleeping 保持 false。
 */
import { DEFAULT_SLEEP, baseUrl, patchConfigState } from './config.js';
import { HttpError, clampInt, nowIso } from './util.js';
import { findAdb, reverseSetup, shell } from './adb.js';

const PERSIST_MIN_GAP_MS = 15000;
const READY_POLL_MS = 500;

export class SleepController {
  /**
   * @param {object} opts
   * @param {object} opts.config  loadConfig() 的结果
   * @param {import('./store.js').TaskStore} opts.store
   * @param {(level: string, event: string, data?: object) => void} [opts.log]
   */
  constructor({ config, store, log }) {
    this.config = config;
    this.store = store;
    this.log = log || (() => {});
    this.sleeping = Boolean(config.sleeping);
    this.sleepingSince = config.sleeping_since || null;
    this.lastActiveAt = config.last_active_at || null;
    this.lastError = null;
    this.wakeWaiters = new Set();
    this.lastPersistAt = 0;
    this.timer = null;
    this.busy = false;
    // 发出"去休眠页"指令的时刻。这之后的几秒里仍会收到 1~2 次心跳（页面还没导航走），
    // 那些不是"用户醒过来了"，必须忽略，否则刚睡下就被自己的心跳叫醒。
    this.sleepCommandedAt = 0;
  }

  get cfg() {
    return { ...DEFAULT_SLEEP, ...(this.config.sleep || {}) };
  }

  get wakeUrl() {
    return this.cfg.wakeUrl;
  }

  /** 空白休眠页地址（token 走 path，和 /install 一致，避免出现在 query 里）。 */
  sleepUrl() {
    return `${baseUrl(this.config)}/sleep/${encodeURIComponent(this.config.token)}`;
  }

  summary() {
    const clients = this.store.listClients();
    const newest = clients.reduce((acc, c) => {
      const t = c.last_seen_at ? Date.parse(c.last_seen_at) : 0;
      return t > acc ? t : acc;
    }, 0);
    return {
      sleeping: this.sleeping,
      sleeping_since: this.sleepingSince,
      last_active_at: this.lastActiveAt,
      idle_seconds: this.idleSeconds(),
      idle_minutes: this.cfg.idleMinutes,
      enabled: Boolean(this.cfg.enabled) && this.cfg.idleMinutes > 0,
      wake_timeout_seconds: this.cfg.wakeTimeoutSeconds,
      hold_seconds: this.cfg.holdSeconds,
      wake_url: this.wakeUrl,
      sleep_url: this.sleepUrl(),
      heartbeat_age_seconds: newest ? Math.round((Date.now() - newest) / 1000) : null,
      busy: this.busy,
      last_error: this.lastError
    };
  }

  /** 最近一次心跳距今多少毫秒；没有任何客户端时返回 null。 */
  heartbeatAgeMs() {
    const clients = this.store.listClients();
    const newest = clients.reduce((acc, c) => {
      const t = c.last_seen_at ? Date.parse(c.last_seen_at) : 0;
      return t > acc ? t : acc;
    }, 0);
    if (!newest) return null;
    return Math.max(0, Date.now() - newest);
  }

  idleSeconds() {    const base = this.lastActiveAt ? Date.parse(this.lastActiveAt) : Date.parse(this.sleepingSince || nowIso());
    if (!Number.isFinite(base)) return 0;
    return Math.max(0, Math.round((Date.now() - base) / 1000));
  }

  /** 排队 / 已领取 / 运行中的任务数：>0 时绝不自动休眠。 */
  pendingWork() {
    const stats = this.store.stats();
    return stats.queued + stats.leased + stats.running;
  }

  /** 记为"有活动"：只在醒着的时候记账，休眠中收到调用要先唤醒。 */
  touch(_reason = 'activity') {
    if (this.sleeping) return;
    this.lastActiveAt = nowIso();
    this.persist(false);
  }

  start() {
    if (this.timer) return;
    const tickMs = clampInt(this.cfg.tickMs, 1000, 60000, 5000);
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.log('warn', 'sleep_tick_failed', { error: String(err && err.message ? err.message : err) }));
    }, tickMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    this.log('info', 'sleep_controller_started', { sleeping: this.sleeping, idle_minutes: this.cfg.idleMinutes });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (this.sleeping) return;
    if (this.busy) return;
    if (!this.cfg.enabled || this.cfg.idleMinutes <= 0) return;
    if (this.pendingWork() > 0) {
      this.lastActiveAt = nowIso();
      return;
    }
    if (this.idleSeconds() >= this.cfg.idleMinutes * 60) {
      await this.beginSleep('idle_timeout');
    }
  }

  /** 最近 seconds 秒内有心跳的客户端（用于"页面其实醒着"的判定）。 */
  roundTripFresh(seconds) {
    const since = Date.now() - seconds * 1000;
    return this.store.listClients().find((c) => c.last_seen_at && Date.parse(c.last_seen_at) >= since) || null;
  }

  /**
   * 休眠中收到 Via 心跳（/v1/tasks/next）。
   * - 指令下达后 10s 宽限期内的心跳：页面还没导航走，忽略；
   * - 宽限期后还有心跳：页面自己回来了（用户手动点开 ChatGPT，或导航失败），
   *   把状态纠正成醒着并按正常流程领任务，避免在休眠页与首页之间来回跳。
   * @returns {'ignored'|'cleared'|'awake'}
   */
  async onSleepingHeartbeat(clientId, heartbeat = null) {
    if (!this.sleeping) return 'awake';
    this.store.touchClient(clientId, heartbeat || {});
    const graceMs = 10000;
    if (!this.sleepCommandedAt || Date.now() - this.sleepCommandedAt < graceMs) return 'ignored';
    this.sleeping = false;
    this.sleepingSince = null;
    this.lastActiveAt = nowIso();
    this.lastError = null;
    this.sleepCommandedAt = 0;
    await this.persist(true);
    this.log('info', 'sleep_cleared_by_heartbeat', { client_id: clientId });
    return 'cleared';
  }

  /**
   * 进入休眠。返回 {ok, ...}；失败时 sleeping 保持 false 并把原因写进 last_error。
   * @param {string} reason idle_timeout | manual
   * @param {{force?: boolean}} [opts]
   */
  async beginSleep(reason = 'manual', { force = false } = {}) {
    if (this.sleeping) return { ok: true, already_sleeping: true, sleep: this.summary() };
    if (this.pendingWork() > 0 && !force) {
      return { ok: false, error: '有排队中/运行中的任务，拒绝休眠。', sleep: this.summary() };
    }
    if (!this.cfg.enabled) {
      return { ok: false, error: 'config.json 里 sleep.enabled=false 或 idleMinutes=0，休眠被关闭。', sleep: this.summary() };
    }
    if (this.busy) return { ok: false, error: '另一条休眠/唤醒流程进行中。', sleep: this.summary() };

    this.busy = true;
    try {
      this.sleeping = true;
      this.sleepingSince = nowIso();
      this.sleepCommandedAt = Date.now();
      this.lastError = null;
      await this.persist(true);
      this.log('info', 'sleep_begin', { reason, sleep_url: this.sleepUrl() });

      // 页面最多 1.8s 后取到 {action:'sleep'} 并导航走；给 verifyMs 的窗口确认
      // 心跳确实停了。没停就如实回滚，不假装睡着。
      const verifyMs = clampInt(this.cfg.verifyMs, 2000, 60000, 12000);
      const deadline = Date.now() + verifyMs;
      let last = this.newestHeartbeatMs();
      while (Date.now() < deadline) {
        await this.wait(500);
        last = this.newestHeartbeatMs();
        if (last && Date.now() - last >= 6000) break;
      }
      const age = last ? Math.round((Date.now() - last) / 1000) : null;
      if (age !== null && age < 6) {
        this.sleeping = false;
        this.sleepingSince = null;
        this.sleepCommandedAt = 0;
        this.lastError = `页面脚本没有进入休眠页（最后一次心跳 ${age}s 前）；可能是 Via 用户脚本版本过旧或不支持 sleep 指令。`;
        await this.persist(true);
        this.log('warn', 'sleep_verify_failed', { heartbeat_age_seconds: age });
        return { ok: false, error: this.lastError, sleep: this.summary() };
      }
      this.log('info', 'sleep_verified', { heartbeat_age_seconds: age });
      return { ok: true, sleep: this.summary() };
    } finally {
      this.busy = false;
    }
  }

  /**
   * 唤醒：放行长轮询 → 等页面可交互；超时自愈一次（reverse → 重开页面 → 心跳确认）。
   */
  async wake({ reason = 'manual', timeoutSeconds } = {}) {
    // 2026-12-04 实测（gpt_wake 报「本来就是醒着的，最近心跳 7702s 前」）：
    // 状态说醒着、心跳却早就死了时，直接返回 already_awake 会让调用方以为页面可用，
    // 后续发消息必然等到超时。心跳陈旧就当作「假醒」，照常走复活流程。
    const staleLimitMs = Math.max(15000, Number(this.cfg.tickMs || 0) * 3);
    let reviving = false;
    if (!this.sleeping) {
      const age = this.heartbeatAgeMs();
      if (age !== null && age <= staleLimitMs) {
        this.touch('wake_noop');
        return { ok: true, already_awake: true, self_healed: false, stale_heartbeat: false, steps: [], sleep: this.summary() };
      }
      reviving = true;
      this.log('warn', 'wake_stale_heartbeat', { heartbeat_age_ms: age, stale_limit_ms: staleLimitMs, reason });
    }
    if (this.busy) return { ok: false, error: '另一条休眠/唤醒流程进行中。', steps: [], sleep: this.summary() };

    this.busy = true;
    const timeout = clampInt(timeoutSeconds, 10, 900, this.cfg.wakeTimeoutSeconds);
    const steps = [];
    try {
      const startedAt = nowIso();
      this.sleeping = false;
      this.sleepingSince = null;
      this.sleepCommandedAt = 0;
      this.lastActiveAt = startedAt;
      this.lastError = null;
      await this.persist(true);
      this.notifyWake();
      steps.push({ step: '放行长轮询', ok: true });
      this.log('info', 'wake_begin', { reason, timeout_seconds: timeout });

      const first = await this.waitForReady(startedAt, timeout * 1000);
      steps.push({ step: `等待页面可交互（≤${timeout}s）`, ok: first.ok, detail: first.detail });
      if (first.ok) {
        const elapsed = Date.now() - Date.parse(startedAt);
        this.log('info', 'wake_ok', { self_healed: false, elapsed_ms: elapsed });
        return { ok: true, already_awake: false, self_healed: false, stale_heartbeat: reviving, elapsed_ms: elapsed, steps, sleep: this.summary() };
      }

      // 超时 → 完整自愈一次：adb reverse → 重开页面 → 再等一轮。
      const heal = await this.selfHeal();
      steps.push(...heal.steps);
      const healStart = heal.startedAt || nowIso();
      const second = await this.waitForReady(healStart, timeout * 1000);
      steps.push({ step: `自愈后等待页面可交互（≤${timeout}s）`, ok: second.ok, detail: second.detail });
      if (second.ok) {
        this.log('info', 'wake_ok', { self_healed: true });
        return { ok: true, already_awake: false, self_healed: true, stale_heartbeat: reviving, elapsed_ms: Date.now() - Date.parse(startedAt), steps, sleep: this.summary() };
      }
      this.lastError = `唤醒失败：${timeout}s 内页面未就绪，自愈一次后仍未就绪。${heal.error ? `自愈问题：${heal.error}` : ''}`;
      await this.persist(true);
      this.log('warn', 'wake_failed', { steps });
      return { ok: false, error: this.lastError, self_healed: true, stale_heartbeat: reviving, steps, sleep: this.summary() };
    } finally {
      this.busy = false;
    }
  }

  /** adb 自愈：补 reverse → 重开 wakeUrl；失败再 force-stop 后重开。 */
  async selfHeal() {
    const steps = [];
    const { adbPath } = findAdb(this.config.adbPath);
    if (!adbPath) {
      return { steps: [{ step: '查找 adb', ok: false, detail: '未找到 adb.exe' }], error: '未找到 adb.exe', startedAt: nowIso() };
    }
    const serial = this.config.deviceSerial || 'emulator-5554';
    const reverse = reverseSetup(adbPath, serial, this.config.port);
    steps.push({ step: 'adb reverse 复查/补映射', ok: reverse.ok, detail: reverse.list.mappings.join(', ') || '无映射' });
    if (!reverse.ok) return { steps, error: 'adb reverse 失败', startedAt: nowIso() };

    const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`;
    const cmd = `am start -a android.intent.action.VIEW -d ${quote(this.wakeUrl)} -p mark.via`;
    let open = shell(adbPath, serial, cmd);
    steps.push({ step: '重开 ChatGPT 页面', ok: open.ok, detail: firstLine(open.stderr || open.stdout) });
    if (!open.ok) {
      const stop = shell(adbPath, serial, 'am force-stop mark.via');
      steps.push({ step: 'force-stop mark.via', ok: stop.ok, detail: firstLine(stop.stderr) });
      await this.wait(800);
      open = shell(adbPath, serial, cmd);
      steps.push({ step: '再次重开页面', ok: open.ok, detail: firstLine(open.stderr || open.stdout) });
    }
    return { steps, error: open.ok ? null : firstLine(open.stderr), startedAt: nowIso() };
  }

  /**
   * 等某个客户端在这之后的心跳且 ready=true。
   * @returns {Promise<{ok: boolean, detail?: string}>}
   */
  async waitForReady(sinceIso, timeoutMs) {
    const since = Date.parse(sinceIso);
    const deadline = Date.now() + Math.max(1000, timeoutMs);
    let lastDetail = '还没有新心跳';
    while (Date.now() < deadline) {
      const hit = this.store
        .listClients()
        .find((c) => c.last_seen_at && Date.parse(c.last_seen_at) >= since && c.ready === true && /^https?:/i.test(String(c.page || '')));
      if (hit) return { ok: true, detail: `${hit.client_id} ready @ ${hit.page}` };
      if (this.sleeping) return { ok: false, detail: '等待期间被重新置为休眠' };
      const c = this.store.listClients()[0];
      if (c) lastDetail = `心跳 ${c.last_seen_at || '无'} / page=${c.page || '无'} / ready=${c.ready}`;
      await this.wait(READY_POLL_MS);
    }
    return { ok: false, detail: lastDetail };
  }

  /**
   * 休眠页的长轮询：睡着就挂起到唤醒（或 holdSeconds 到期），醒着立刻放行。
   * @returns {Promise<{wake: boolean, url?: string, sleeping: boolean, hold_seconds: number}>}
   */
  async hold(holdSeconds) {
    const secs = clampInt(holdSeconds, 1, 60, this.cfg.holdSeconds);
    if (!this.sleeping) return { wake: true, url: this.wakeUrl, sleeping: false, hold_seconds: secs };
    return new Promise((resolve) => {
      let done = false;
      const finish = (payload) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.wakeWaiters.delete(finish);
        resolve({ hold_seconds: secs, ...payload });
      };
      const timer = setTimeout(() => finish({ wake: false, sleeping: true, since: this.sleepingSince }), secs * 1000);
      if (typeof timer.unref === 'function') timer.unref();
      this.wakeWaiters.add(finish);
    });
  }

  notifyWake() {
    for (const finish of [...this.wakeWaiters]) {
      try {
        finish({ wake: true, url: this.wakeUrl, sleeping: false });
      } catch {
        /* waiter already gone */
      }
    }
    this.wakeWaiters.clear();
  }

  /** 新任务前调用：睡着就先唤醒，唤醒失败抛 503（不静默重试）。 */
  async ensureAwake(reason = 'task') {
    // 2026-12-04 实测（req-000899）：没标 sleeping、但页面早就没了心跳时，这里直接
    // touch 返回 already_awake，任务落在队列里没人取，240s 后静默超时。
    // 所以「醒着」也必须用心跳证明：心跳新鲜才算醒，陈旧就走复活流程。
    if (!this.sleeping) {
      const staleLimitMs = Math.max(15000, Number(this.cfg.tickMs || 0) * 3);
      const age = this.heartbeatAgeMs();
      // age === null = 从来没有客户端连过（全新部署 / selftest 内嵌服务）。
      // 这种情况没有「页面已死」可言，不能为此阻塞 90s 等一个不存在的页面。
      if (age === null || age <= staleLimitMs) {
        this.touch(reason);
        return { ok: true, already_awake: true, stale_heartbeat: false };
      }
      this.log('warn', 'wake_stale_heartbeat_from_awake', { reason, heartbeat_age_ms: age, stale_limit_ms: staleLimitMs });
    }
    const result = await this.wake({ reason });
    if (!result.ok) {
      throw new HttpError(503, 'wake_failed', result.error || '唤醒失败', { steps: result.steps, sleep: result.sleep });
    }
    return result;
  }

  newestHeartbeatMs() {
    return this.store.listClients().reduce((acc, c) => {
      const t = c.last_seen_at ? Date.parse(c.last_seen_at) : 0;
      return t > acc ? t : acc;
    }, 0);
  }

  async persist(force = false) {
    const now = Date.now();
    if (!force && now - this.lastPersistAt < PERSIST_MIN_GAP_MS) return;
    this.lastPersistAt = now;
    try {
      const saved = await patchConfigState(
        { sleeping: this.sleeping, sleeping_since: this.sleepingSince, last_active_at: this.lastActiveAt },
        this.config.configPath
      );
      if (saved && saved.ok === false && saved.reason === 'config-missing') {
        // fresh clone / 未初始化：没有 config.json 就不落盘，也不反复刷日志。
        if (!this.persistSkipLogged) {
          this.persistSkipLogged = true;
          this.log('info', 'sleep_persist_skipped_config_missing', { path: saved.path });
        }
      }
    } catch (err) {
      // 落盘失败不能把 Bridge 打挂：记日志，内存状态继续用，下次再写。
      this.log('warn', 'sleep_persist_failed', { error: String(err && err.message ? err.message : err) });
    }
  }

  wait(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      if (typeof t.unref === 'function') t.unref();
    });
  }
}

function firstLine(text) {
  const line = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0];
  return line ? line.slice(0, 160) : '';
}
