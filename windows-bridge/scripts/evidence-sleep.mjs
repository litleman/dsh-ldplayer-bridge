#!/usr/bin/env node
/**
 * 休眠/唤醒逻辑的确定性取证（不依赖模拟器，可在任意机器跑）。
 *
 * 覆盖 2026-12-04 事故：
 *  1) 状态说"醒着"但页面心跳已经死了时，ensureAwake 必须走复活流程，
 *     不能直接返回 already_awake（否则任务入队无人领取、静默超时）。
 *  2) 从来没有客户端连过（age=null）时不能阻塞等待——全新部署/selftest 场景。
 *  3) 心跳新鲜时保持 already_awake（不要平白无故重开页面）。
 *
 * 用法：node scripts/evidence-sleep.mjs
 */
import { SleepController } from '../src/sleep.js';

let failed = 0;

function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✖ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function makeController({ sleeping = false, lastSeenAt = null, wakeImpl } = {}) {
  const events = [];
  const store = {
    listClients() {
      return lastSeenAt ? [{ client_id: 'fake', ready: true, last_seen_at: lastSeenAt }] : [];
    },
    log(level, event, data) {
      events.push({ level, event, data });
    }
  };
  const config = {
    host: '127.0.0.1',
    port: 18765,
    token: 'test-token-00000000000000000000000000000000',
    sleeping,
    sleeping_since: sleeping ? new Date().toISOString() : null,
    last_active_at: new Date().toISOString(),
    sleep: { enabled: true, idleMinutes: 10, wakeTimeoutSeconds: 90 }
  };
  const controller = new SleepController({ config, store, log: () => {} });
  controller.persist = async () => {};
  const calls = [];
  controller.wake = async (args) => {
    calls.push(args);
    return wakeImpl ? wakeImpl(args) : { ok: true, already_awake: false, self_healed: true, stale_heartbeat: true };
  };
  return { controller, calls, events };
}

console.log('evidence-sleep: 陈旧心跳 → 复活');

// 1) 心跳死了 30 分钟，状态却是醒着 —— 必须走复活
{
  const { controller, calls } = makeController({
    sleeping: false,
    lastSeenAt: new Date(Date.now() - 30 * 60 * 1000).toISOString()
  });
  const result = await controller.ensureAwake('test-stale');
  check('陈旧心跳不返回 already_awake', result.already_awake !== true, JSON.stringify(result));
  check('陈旧心跳调用了 wake()', calls.length === 1 && calls[0].reason === 'test-stale', JSON.stringify(calls));
}

// 2) 从未有心跳（age=null）—— 不能阻塞等待
{
  const { controller, calls } = makeController({ sleeping: false, lastSeenAt: null });
  const result = await controller.ensureAwake('test-noclients');
  check('无客户端时立即返回 already_awake', result.already_awake === true, JSON.stringify(result));
  check('无客户端时不调用 wake()', calls.length === 0, JSON.stringify(calls));
}

// 3) 心跳新鲜 —— 保持 already_awake，不重开页面
{
  const { controller, calls } = makeController({
    sleeping: false,
    lastSeenAt: new Date(Date.now() - 2000).toISOString()
  });
  const result = await controller.ensureAwake('test-fresh');
  check('新鲜心跳返回 already_awake', result.already_awake === true, JSON.stringify(result));
  check('新鲜心跳不调用 wake()', calls.length === 0, JSON.stringify(calls));
}

// 4) 标记 sleeping 时无论如何都走 wake()
{
  const { controller, calls } = makeController({ sleeping: true, lastSeenAt: new Date().toISOString() });
  const result = await controller.ensureAwake('test-sleeping');
  check('sleeping=true 必唤醒', calls.length === 1 && result.already_awake !== true, JSON.stringify(result));
}

// 5) wake 失败时 ensureAwake 必须抛 503（不静默重试）
{
  const { controller } = makeController({ sleeping: true });
  controller.wake = async () => ({ ok: false, error: 'boom', steps: [] });
  let thrown = null;
  try {
    await controller.ensureAwake('test-fail');
  } catch (error) {
    thrown = error;
  }
  check('wake 失败抛错（不静默）', Boolean(thrown) && thrown.status === 503, thrown ? String(thrown.message) : 'no throw');
}

console.log(failed === 0 ? '\n全部通过。' : `\n失败 ${failed} 项。`);
process.exit(failed === 0 ? 0 : 1);
