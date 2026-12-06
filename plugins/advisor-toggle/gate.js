// 开关自动控制（v15）：拿到 GO 自动关闭开关 → 执行 → 执行完成后按模式重开。
//
// 设计要点（用户 m01652 的两条需求）：
// 1. 每次拿到 GO（plan GO 或 review GO），插件立即把会话内顾问开关关掉，回执写进状态；
//    回执里钉住 generation，之后任何别的开关动作都会让「自动重开」失效（防误放行）。
// 2. 两个模式：
//    - manual（默认）：执行完成后必须**人工**把开关重新打开，助手调用 openGate 一律拒绝；
//    - auto（用户主动选择）：执行完成后助手/脚本可以打开开关，打开后状态里置 reviewDue，
//      由助手下一轮立刻送审（脚本不替助手编造评审正文）。
// 3. 开关的关闭/打开都要过条件校验：条件不满足直接返回 {ok:false, code}，
//    调用它的工具/脚本据此拒绝执行，不存在"先关再说"。
//
// 这里全是纯函数（只读写传进来的 state 对象），测试直接打这里，不走 HTTP、不碰桥。

export const GATE_MODES = ['manual', 'auto']

// 关闭原因：只有「GO 自动关闭」才允许自动重开；
// 人工关闭、连续故障保护退出、override 撤离都不满足重开条件。
export const CLOSE_BY = {
  auto: 'go-autoclose',
  manual: 'manual',
}

export function gateMode(state) {
  return state && state.autoMode === 'auto' ? 'auto' : 'manual'
}

function journalCountOf(state) {
  return Array.isArray(state && state.journal) ? state.journal.length : 0
}

function receiptOf(state) {
  const r = state && state.gateReceipt
  return r && typeof r === 'object' ? r : null
}

// 只读视图：给 advisor_state / advisor_gate status / 脚本用。
export function gateView(state) {
  const receipt = receiptOf(state)
  return {
    enabled: Boolean(state && state.enabled),
    mode: gateMode(state),
    as: 'session-switch',
    closedBy: receipt ? String(receipt.by || '') : '',
    receipt: receipt
      ? {
          by: String(receipt.by || ''),
          reason: String(receipt.reason || ''),
          phase: String(receipt.phase || ''),
          planId: String(receipt.planId || ''),
          at: Number(receipt.at || 0),
          generation: Number(receipt.generation || 0),
          journalAtClose: Number(receipt.journalAtClose || 0),
        }
      : null,
    journalCount: journalCountOf(state),
    reviewDue: Boolean(state && state.reviewDue),
    lastReopen: state && state.lastReopen ? { ...state.lastReopen } : null,
    // auto 模式的用户勾选证据：只由 GUI 写入，助手看不到也改不了（null 表示从没勾过）。
    userConfirmedAt: state && state.userConfirmedAt ? { ...state.userConfirmedAt } : null,
  }
}

// 拿到 GO 之后关闭开关。调用方保证 state 已经是「GO 之后」的状态，
// 这里再核一遍，避免把一次 HOLD 当成 GO 关掉开关。
export function closeAfterGo(state, { phase, planId = '', at = Date.now() } = {}) {
  if (!state || typeof state !== 'object') return { ok: false, code: 'bad-state', reason: '状态对象不可用' }
  if (state.enabled !== true) {
    return { ok: false, code: 'already-off', reason: '顾问开关本来就是关的，无需自动关闭' }
  }
  if (String(state.verdict || '') !== 'GO') {
    return { ok: false, code: 'no-go', reason: `当前结论不是 GO（${state.verdict || '空'}），不关闭开关` }
  }
  if (phase === 'plan') {
    const grant = state.grant
    if (!grant || !grant.planId) {
      return { ok: false, code: 'no-permit', reason: '没有执行许可（permit），不能按 GO 关闭开关' }
    }
    if (String(grant.planId) !== String(state.activePlanId || '')) {
      return { ok: false, code: 'plan-mismatch', reason: '执行许可与当前计划号不一致，拒绝关闭' }
    }
    if (String(state.phase || '') !== 'executing') {
      return { ok: false, code: 'phase-mismatch', reason: `阶段是 ${state.phase || '空'}，不在执行阶段` }
    }
  } else if (phase === 'review') {
    if (String(state.phase || '') !== 'delivering') {
      return { ok: false, code: 'phase-mismatch', reason: `阶段是 ${state.phase || '空'}，不在交付阶段` }
    }
  } else {
    return { ok: false, code: 'bad-phase', reason: `未知阶段 ${String(phase || '')}` }
  }

  state.enabled = false
  state.generation = Number(state.generation || 0) + 1
  state.stateVersion = Number(state.stateVersion || 0) + 1
  state.reviewDue = false
  state.gateReceipt = {
    by: CLOSE_BY.auto,
    reason: `${phase === 'plan' ? 'plan' : 'review'}-go`,
    phase: String(phase),
    planId: String(planId || state.activePlanId || ''),
    at,
    generation: state.generation,
    journalAtClose: journalCountOf(state),
  }
  state.updatedAt = at
  return { ok: true, code: 'closed', reason: '', receipt: { ...state.gateReceipt } }
}

// 人工（或受控脚本）关闭：条件只有「开关是开的」。
// 这样回执 by='manual'，auto 模式也不会自动重开——人工关的就是人工开。
export function closeManual(state, { reason = '', at = Date.now() } = {}) {
  if (!state || typeof state !== 'object') return { ok: false, code: 'bad-state', reason: '状态对象不可用' }
  if (state.enabled !== true) {
    return { ok: false, code: 'already-off', reason: '顾问开关本来就是关的' }
  }
  state.enabled = false
  state.generation = Number(state.generation || 0) + 1
  state.stateVersion = Number(state.stateVersion || 0) + 1
  state.reviewDue = false
  state.gateReceipt = {
    by: CLOSE_BY.manual,
    reason: String(reason || 'manual-close'),
    phase: String(state.phase || ''),
    planId: String(state.activePlanId || ''),
    at,
    generation: state.generation,
    journalAtClose: journalCountOf(state),
  }
  state.updatedAt = at
  return { ok: true, code: 'closed', reason: '', receipt: { ...state.gateReceipt } }
}

// 重新打开开关（auto 模式 / 人工确认后的受控调用）。
// 条件全部满足才放行；accepted 时置 reviewDue，提醒助手立刻送审。
export function openGate(state, { actor = 'assistant', done = false, journalCount = null, at = Date.now() } = {}) {
  if (!state || typeof state !== 'object') return { ok: false, code: 'bad-state', reason: '状态对象不可用' }
  if (state.enabled === true) {
    return { ok: false, code: 'already-on', reason: '顾问开关已经是开的，无需重开' }
  }
  const receipt = receiptOf(state)
  if (!receipt) {
    return { ok: false, code: 'no-receipt', reason: '没有关闭回执：这个开关不是插件关的（可能是人工关闭或故障保护退出），不自动重开' }
  }
  if (String(receipt.by || '') !== CLOSE_BY.auto) {
    return {
      ok: false,
      code: 'not-auto-closed',
      reason: `开关是 ${receipt.by || '未知原因'} 关的（原因：${receipt.reason || '无'}），只有 GO 自动关闭的开关才允许自动重开`,
    }
  }
  if (Number(receipt.generation || 0) !== Number(state.generation || 0)) {
    return { ok: false, code: 'state-changed', reason: '关闭之后开关状态又变过（generation 不一致），拒绝重开' }
  }
  if (done !== true) {
    return { ok: false, code: 'not-done', reason: '调用方没有声明「执行已完成」（done=true），不自动重开' }
  }
  const journalNow = journalCountOf(state)
  // v15 审核修正：以前允许 journalCount 省略、省略就等于「当前条数」，于是这道
  // 「执行确实发生过」的证据校验形同虚设（调用方什么都不传也能过）。现在必须显式给。
  if (journalCount === null || journalCount === undefined) {
    return {
      ok: false,
      code: 'journal-missing',
      reason: `没有提供写入日志条数（当前是 ${journalNow}）：拿不到「执行确实发生过」的证据，拒绝重开`,
    }
  }
  const expectJournal = Number(journalCount)
  if (!Number.isFinite(expectJournal) || expectJournal !== journalNow) {
    return {
      ok: false,
      code: 'journal-mismatch',
      reason: `调用方给的写入日志条数（${journalCount}）与当前（${journalNow}）不一致，拒绝重开`,
    }
  }
  if (journalNow < 1) {
    return { ok: false, code: 'no-execution-evidence', reason: '本批还没有任何被记录的改动（journal 为空），不认为"执行完成"' }
  }
  // v15 审核修正：删掉「actor === 'user' 可以绕过 manual 模式」后门。
  // 人工重开走 GUI 的 /toggle（那是真的用户手势）；工具/脚本/HTTP 一律按模式判定，
  // 别让一个可以随便填的字段决定"算不算人工"。
  if (gateMode(state) !== 'auto') {
    return {
      ok: false,
      code: 'manual-mode',
      reason: '当前是 manual 模式（默认）：开关要由人工重新打开；要改成 auto 模式需用户主动选择',
    }
  }

  state.enabled = true
  state.generation = Number(state.generation || 0) + 1
  state.stateVersion = Number(state.stateVersion || 0) + 1
  state.lastReopen = {
    by: String(actor),
    reason: String(receipt.reason || ''),
    phase: String(receipt.phase || ''),
    planId: String(receipt.planId || ''),
    at,
  }
  state.gateReceipt = null
  // 执行完成后重开 = 该送审了：阶段还是 executing 就置提醒，供 pre-step 追加提示。
  state.reviewDue = String(state.phase || '') === 'executing' || String(state.phase || '') === 'revising'
  state.updatedAt = at
  return {
    ok: true,
    code: 'opened',
    reason: '',
    reviewDue: state.reviewDue,
    next: state.reviewDue ? '开关已打开；请立刻调用 advisor_review 把本轮结果送审。' : '开关已打开。',
  }
}

// 自动重开（2026-12-06 修「勾了自动重开却没生效」）：
// 「GO 关了开关 → 执行 → 送审」这条链上，送审入口发现开关还关着时，如果模式是 auto、
// 回执是 GO 自动关、代次未变、本轮确有被记录的改动，就直接重开再继续评审。
// journalCount 由本函数内部按当前条数取，调用方不用（也不可能）拿到一个不变化的旧数字。
export function autoReopen(state, { at = Date.now(), reason = 'auto-before-review' } = {}) {
  if (!state || typeof state !== 'object') return { ok: false, code: 'bad-state', reason: '状态对象不可用' }
  if (state.enabled === true) return { ok: false, code: 'already-on', reason: '开关已经是开的' }
  if (gateMode(state) !== 'auto') {
    return { ok: false, code: 'manual-mode', reason: '当前是 manual 模式：开关要由人工重新打开' }
  }
  const receipt = receiptOf(state)
  if (!receipt || String(receipt.by || '') !== CLOSE_BY.auto) {
    return { ok: false, code: 'no-receipt', reason: '不是 GO 自动关闭的开关，不自动重开' }
  }
  const opened = openGate(state, { actor: 'assistant', done: true, journalCount: journalCountOf(state), at })
  if (!opened.ok) return opened
  state.lastReopen = { ...state.lastReopen, auto: true, reason: String(opened.reason || reason) }
  return { ok: true, code: 'reopened', reason: '', journalCount: journalCountOf(state), gate: gateView(state) }
}

// 模式切换：auto 只能由 GUI（胶囊上的勾选）写入，助手调用一律拒绝。
// v15.1 修掉的自证洞：以前只要求调用方传 userConfirmed=true，而助手完全能自己传这个布尔值，
// 「用户主动选择」形同虚设。现在切 auto 的唯一通道是浏览器侧的 POST /gate/mode（viaGui），
// 由胶囊按钮产生，助手工具与 gate.mjs 都没有这条路；切回 manual 不需要确认（收紧是安全方向）。
export function setGateMode(state, mode, { actor = 'assistant', viaGui = false, source = '', at = Date.now() } = {}) {
  if (!state || typeof state !== 'object') return { ok: false, code: 'bad-state', reason: '状态对象不可用' }
  const next = String(mode || '')
  if (!GATE_MODES.includes(next)) {
    return { ok: false, code: 'bad-mode', reason: `模式只能是 ${GATE_MODES.join(' / ')}` }
  }
  if (next === 'auto' && viaGui !== true) {
    return {
      ok: false,
      code: 'needs-user-confirmation',
      reason: 'auto 模式只能由你在胶囊上勾选「执行完成后自动重开」；助手与脚本都没有这个权限，不能代选',
    }
  }
  const before = gateMode(state)
  state.autoMode = next
  if (next === 'auto') {
    // 用户亲手勾选过 auto 的证据：带时间、来源与当时的 generation，供审计与 UI 复查。
    state.userConfirmedAt = { at, mode: next, viaGui: true, source: String(source || 'gui'), generation: Number(state.generation || 0) }
  }
  state.stateVersion = Number(state.stateVersion || 0) + 1
  state.updatedAt = at
  return { ok: true, code: 'mode-set', before, mode: next, actor: String(actor) }
}
