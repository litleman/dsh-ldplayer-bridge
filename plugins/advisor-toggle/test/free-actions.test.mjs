// P0 回归测试（2026-12-06）：只读取证 / 记账留痕 / 跑测试 免许可；写形态仍按计划约束。
// 跑法: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const mod = await import('../index.js');
const { evaluateDecision, classifyFreeShell, isReadOnly, REMEDY, RECORD_TOOLS, setResolved } = mod.__test;

const WS = join(process.cwd(), 'test-workspace');
setResolved({ workspace: { state: 'ready', path: WS, notesDir: join(WS, 'gpt-notes'), bridgeConfigPath: join(WS, 'config.json') } });

// 最容易死锁的状态：开关开、处于修订期、**没有任何授权**。
const noGrant = { enabled: true, phase: 'revising', grant: null, degradedAt: 0, version: 'v1', activePlanId: 'plan-x' };
// 清晰对照：同样的状态，但根本没在执行/修订期。
const idle = { ...noGrant, phase: 'idle' };

const run = (state, command) =>
  evaluateDecision(state, 'pwsh', 'v1', Date.now(), { trusted: true, params: { command } });

test('只读诊断命令在无授权时也放行（死锁主因）', () => {
  for (const cmd of ['git status', 'git diff --stat', 'git log --oneline -3', 'git show HEAD', 'git rev-parse HEAD']) {
    const r = run(noGrant, cmd);
    assert.equal(r.allow, true, `${cmd} 应免许可放行`);
    assert.equal(r.why, 'read-only-shell', `${cmd} 应标记为只读形态`);
  }
});

test('跑测试/构建在无授权时也放行', () => {
  const cases = [
    ['node --test test/', 'test'],
    ['node --test test/gate.test.mjs', 'test'],
    ['node --check index.js', 'read'],
    ['npm test', 'test'],
    ['pnpm run build', 'build'],
    ['npx eslint index.js', 'build'],
    ['python -m pytest', 'test'],
    ['tsc --noEmit', 'build'],
  ];
  for (const [cmd, kind] of cases) {
    const r = run(noGrant, cmd);
    assert.equal(r.allow, true, `${cmd} 应免许可放行`);
    assert.equal(r.free, kind, `${cmd} 的分类应为 ${kind}`);
  }
});

test('写形态不外溢到免许可档', () => {
  const denied = [
    'git commit -m x',
    'git push',
    'git checkout -b x',
    'git log --output out.txt',      // 只读子命令 + 写参数
    'git diff --ext-diff',
    'git -c core.pager=calc log',     // 注入配置
    'git status > status.txt',        // 重定向
    'git status | more',              // 管道
    'rm -rf build',
    'curl http://example.com',
    'node -e "process.exit(0)"',
    'Set-Content a.txt b',
    'node index.js',
  ];
  for (const cmd of denied) {
    const r = run(noGrant, cmd);
    assert.equal(r.allow, false, `${cmd} 不该免许可放行`);
    assert.equal(r.reason, 'plan-mismatch', `${cmd} 应落到无授权的拒绝`);
  }
});

test('测试目标不许跑工作区外的绝对路径', () => {
  const outside = join(WS, '..', 'evil.test.js');
  const r = run(noGrant, `node --test ${outside}`);
  assert.equal(r.allow, false);
  assert.equal(classifyFreeShell(`node --test ${outside}`).why, 'test-target-outside-workspace');
});

test('只读白名单语义未变，记账留痕单列一档', () => {
  assert.equal(isReadOnly('memory'), false, 'memory 会写状态，不能算只读');
  assert.equal(isReadOnly('todo_write'), false);
  assert.equal(RECORD_TOOLS.has('memory'), true);
  assert.equal(RECORD_TOOLS.has('todo_write'), true);
  assert.equal(RECORD_TOOLS.has('write'), false, '产物写入不算记账');
});

test('拒绝自带出路，且文案写明「只读可用」', () => {
  const r = run(noGrant, 'git commit -m x');
  assert.equal(r.remedy, REMEDY['plan-mismatch']);
  assert.equal(r.remedy, 'plan');
  assert.match(r.message, /advisor_plan/, '保留第一条出路');
  assert.match(r.message, /只读/, '文案要告诉用户现在还能做什么');
});

test('空闲阶段与修订阶段结论一致（免许可判定不依赖阶段）', () => {
  assert.equal(run(idle, 'git status').allow, true);
  assert.equal(run(idle, 'npm test').allow, true);
  // 写形态在两个阶段都被拒；拒绝原因随阶段不同（idle 是阶段，revising 是没授权），这不算差异。
  const idleDeny = run(idle, 'git commit -m x');
  const revisingDeny = run(noGrant, 'git commit -m x');
  assert.equal(idleDeny.allow, false);
  assert.equal(revisingDeny.allow, false);
  assert.equal(revisingDeny.reason, 'plan-mismatch');
  assert.equal(idleDeny.reason, 'phase-not-executing');
});
