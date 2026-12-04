window.__ModuleLoader__.load({
  id: 'advisor-toggle',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const PLUGIN = 'advisor-toggle'
    const SLOT = 'conversation.input.left'
    const API = '/api/advisor-toggle'
    const STYLE_ID = 'advisor-toggle-styles'

    const C = {
      idle: 'rgba(255,255,255,0.06)',
      idleBorder: 'rgba(255,255,255,0.14)',
      idleText: 'rgba(235,238,245,0.72)',
      on: 'rgba(245,196,81,0.16)',
      onBorder: 'rgba(245,196,81,0.62)',
      onText: '#F5C66B',
      alert: '#FF6B6B',
      warn: 'rgba(255,160,120,0.85)',
    }

    function ensureStyles() {
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = `
.advisor-chip{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:999px;
  border:1px solid ${C.idleBorder};background:${C.idle};color:${C.idleText};font-size:12px;line-height:1;
  cursor:pointer;user-select:none;transition:background .18s ease,border-color .18s ease,color .18s ease,transform .12s ease}
.advisor-chip:hover{transform:translateY(-1px)}
.advisor-chip:disabled{cursor:progress;opacity:.7}
.advisor-chip[data-on="1"]{background:${C.on};border-color:${C.onBorder};color:${C.onText}}
.advisor-chip[data-stale="1"]{border-color:${C.warn};color:${C.warn}}
.advisor-chip .advisor-dot{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.55}
.advisor-chip[data-on="1"] .advisor-dot{opacity:1;box-shadow:0 0 8px currentColor}
.advisor-chip[data-alert="1"] .advisor-dot{background:${C.alert};box-shadow:0 0 8px ${C.alert}}
.advisor-chip[data-config="1"]{border-color:${C.alert};color:${C.alert};cursor:not-allowed}
.advisor-chip[data-config="1"] .advisor-dot{background:${C.alert};opacity:1}
/* 自动关闭：评审保护已退出——用告警色标出来，不能看着像"普通的关"。 */.advisor-chip[data-autooff="1"]{border-color:${C.alert};color:${C.alert}}
.advisor-chip[data-autooff="1"] .advisor-dot{background:${C.alert};opacity:1;box-shadow:0 0 8px ${C.alert}}
/* 阶段（v4）：暂停=虚线框（不是"坏了"，是"等你去改方案重审"），收尾=点线框。 */
.advisor-chip[data-phase="paused"]{border-style:dashed}
.advisor-chip[data-phase="paused"] .advisor-dot{opacity:.45}
.advisor-chip[data-phase="delivering"]{border-style:dotted}
.advisor-chip .advisor-label{font-variant-numeric:tabular-nums}
/* v15.1：模式钩子——「执行完成后自动重开」只能在这里由用户亲手勾选（浏览器手势），
   助手工具与脚本没有这个入口，所以别再给服务端加「user_confirmed=true」这种自证参数。 */
.advisor-group{display:inline-flex;align-items:center;gap:6px}
.advisor-mode{height:24px;font-size:11px;padding:0 8px}
.advisor-mode[data-auto="1"]{background:${C.on};border-color:${C.onBorder};color:${C.onText}}
.advisor-mode:disabled{cursor:not-allowed;opacity:.5}
`
      document.head.appendChild(style)
    }

    // 这个槽的 standardProps 里带 sessionId，直接用它；
    // 不再退回 useSessions 扫描 byId（多会话同时 mainView>0 时会绑错会话，且是条件调用 Hook）。
    function sessionOf(props) {
      const id = props && props.sessionId
      return id ? String(id) : ''
    }

    function AdvisorChip(props) {
      ensureStyles()
      const sessionId = sessionOf(props)
      const [state, setState] = useState({ enabled: false, noGoStreak: 0, autoMode: 'manual' })
      const [busy, setBusy] = useState(false)
      const [stale, setStale] = useState(false)
      const inflight = useRef(false)
      const seq = useRef(0)
      const abort = useRef(null)
      const pressTimer = useRef(null)
      // 乐观并发：把服务端返回的 stateVersion 带给 /toggle，过期就 409。
      const stateVersion = useRef(0)
      // 长按结束后浏览器可能还会补一个 click：吃掉它，别让 override 又触发 toggle。
      const suppressClick = useRef(false)
      // 这一次按住到底算不算「长按已触发」。短按要放行 click（正常开关），
      // 长按必须吃掉 click——否则 override 关掉后立刻被这个 click 重新打开。
      const longPressFired = useRef(false)
      // 只认真实按住的那根手指/鼠标，多指或换指不触发应急解除。
      const pressPointerId = useRef(null)

      const refresh = useCallback(async () => {
        if (!sessionId) return
        const mySeq = ++seq.current
        if (abort.current) abort.current.abort()
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abort.current = controller
        try {
          const response = await fetch(`${API}/state?session=${encodeURIComponent(sessionId)}`, {
            headers: { accept: 'application/json' },
            signal: controller ? controller.signal : undefined,
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const next = await response.json()
          if (mySeq !== seq.current) return // 迟到的旧响应不再覆盖新状态
          stateVersion.current = Number(next.stateVersion || 0)
          setState({
            enabled: Boolean(next.enabled),
            noGoStreak: Number(next.noGoStreak || 0),
            alert: Boolean(next.alert),
            // 这三个是"能不能用"的判断依据，必须真正存下来：
            // 之前只存了 enabled/alert，导致 workspaceState 永远是 undefined，
            // 「未配置」提示形同虚设（顾问验收指出）。
            workspaceState: String(next.workspaceState || ''),
            configError: String(next.configError || ''),
            bridgeState: String(next.bridgeState || ''),
            // 自动关闭 = 评审保护已退出，必须显示出来（不能当成普通"关"）。
            autoOff: Boolean(next.autoOff),
            autoOffReason: String(next.autoOffReason || ''),
            // v15.1：auto = 执行完成后由脚本自动重开；manual = 等你人工重开（默认）。
            autoMode: next.autoMode === 'auto' ? 'auto' : 'manual',
            loaded: true,
          })
          setStale(false)
        } catch (error) {
          if (error && error.name === 'AbortError') return
          if (mySeq === seq.current) setStale(true) // 拿不准就不假装一切正常
        }
      }, [sessionId])

      useEffect(() => {
        let cancelled = false
        let timer = null
        const tick = async () => {
          if (cancelled) return
          if (document.visibilityState !== 'hidden') await refresh()
          if (!cancelled) timer = setTimeout(tick, 5000)
        }
        tick()
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
          if (abort.current) abort.current.abort()
        }
      }, [refresh])

      const toggle = useCallback(async () => {
        if (!sessionId || inflight.current) return // 同步锁，防双击连发
        inflight.current = true
        setBusy(true)
        // 先作废所有在途的 GET：它们带的是点击之前的状态，不能回写覆盖这次操作。
        seq.current += 1
        if (abort.current) abort.current.abort()
        const target = !state.enabled
        try {
          const response = await fetch(`${API}/toggle`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              session: sessionId,
              enabled: target,
              expectedVersion: stateVersion.current,
            }),
          })
          if (response.status === 409) {
            // 服务端状态已经变了（别处点了开关）：不硬写，拉回来重画。
            await refresh()
            return
          }
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const next = await response.json()
          stateVersion.current = Number(next.stateVersion || stateVersion.current)
          setState((prev) => ({ ...prev, enabled: Boolean(next.enabled), noGoStreak: 0, alert: false }))
          setStale(false)
          await refresh() // 打开时服务端会重算版本，顺手同步一次
        } catch {
          await refresh() // 失败就拉回服务端真实状态，而不是自己猜
        } finally {
          inflight.current = false
          setBusy(false)
        }
      }, [refresh, sessionId, state.enabled])

      // 应急出口：只在界面上长按 3 秒才会走到 /override。
      // Agent 没有任何工具能触发它；而且服务端要求先领一张 30 秒一次性挑战票，
      // 所以盲调 curl 只会拿到 403（挡的是低成本伪造，不是"有人在现场"的证明）。
      const challengeRef = useRef(null)

      const fetchChallenge = useCallback(async () => {
        if (!sessionId) return null
        try {
          const response = await fetch(`${API}/override/challenge`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session: sessionId }),
          })
          if (!response.ok) return null
          const ticket = await response.json()
          challengeRef.current = ticket
          return ticket
        } catch {
          return null
        }
      }, [sessionId])

      const clearPress = useCallback((event) => {
        // 只清理发起本次长按的那根手指；别的手指松开不应打断本次长按。
        if (event && pressPointerId.current !== null && event.pointerId !== pressPointerId.current) return
        pressPointerId.current = null
        if (pressTimer.current) {
          clearTimeout(pressTimer.current)
          pressTimer.current = null
        }
      }, [])

      const startOverridePress = useCallback(
        (event) => {
          if (!sessionId || !state.enabled) return
          clearPress()
          pressPointerId.current = event ? event.pointerId : null
          // 无论长按成功与否，随后的 click 都不该再触发普通 toggle。
          suppressClick.current = true
          longPressFired.current = false
          // 按下就去领票：等 3 秒结束再领，票的有效期会被长按吃掉。
          void fetchChallenge()
          pressTimer.current = setTimeout(async () => {
            pressTimer.current = null
            pressPointerId.current = null
            longPressFired.current = true
            seq.current += 1 // 使在途 GET 作废
            try {
              let ticket = challengeRef.current
              if (!ticket || (ticket.expiresAt && ticket.expiresAt < Date.now())) ticket = await fetchChallenge()
              const response = await fetch(`${API}/override`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  session: sessionId,
                  confirm: 'user',
                  challengeId: ticket ? ticket.challengeId : '',
                  nonce: ticket ? ticket.nonce : '',
                }),
              })
              challengeRef.current = null
              if (response.ok) {
                setState({ enabled: false, noGoStreak: 0, alert: false })
                setStale(false)
                await refresh()
              } else {
                await refresh()
              }
            } catch {
              await refresh()
            }
          }, 3000)
        },
        [clearPress, fetchChallenge, refresh, sessionId, state.enabled],
      )

      // 短按（没到 3 秒就抬手）要放行随后的 click，否则正常点开关会被吃掉一次；
      // 长按已经触发 override 时绝不放行——那一次 click 必须由 onClick 吃掉，
      // 这就是 2026-11-18 现场「override 后 0.5 秒被 toggle 重新打开」的根因。
      useEffect(() => {
        const release = () => {
          if (!longPressFired.current) suppressClick.current = false
        }
        window.addEventListener('pointerup', release)
        window.addEventListener('pointercancel', release)
        return () => {
          window.removeEventListener('pointerup', release)
          window.removeEventListener('pointercancel', release)
        }
      }, [])

      useEffect(
        () => () => {
          if (pressTimer.current) clearTimeout(pressTimer.current)
        },
        [],
      )

      if (!sessionId) return null

      // 未配置 workspace 时开关没有意义：必须把"配置缺失"直接摆在按钮上，
      // 而不是让用户点了一下才发现没反应（顾问验收要求：不许静默失效）。
      // 三态必须分清：还没读到服务端状态（unknown/loading）≠ 已确认可用（ready）。
      const loaded = Boolean(state.loaded)
      const workspaceState = String(state.workspaceState || '')
      const pending = !loaded || !workspaceState
      const misconfigured = !pending && workspaceState !== 'ready'
      const configHint = state.configError ? `（${state.configError}）` : ''
      // 自动关闭 = 评审保护已退出（写工具不再被拦），必须显式标出来，
      // 不能让人以为"开关自己关掉只是个小故障、保护还在"。
      const autoOff = Boolean(state.autoOff) && !state.enabled
      // 阶段（顾问 v4 M1）：开关是"要不要评审"，阶段是"当前走到哪一步"，
      // 许可（permit）是"现在能写什么"。v11 起收尾阶段是纯只读（插件不再写文件），
      // paused 也改成了独立布尔字段（不再是 phase 的取值）。
      const phase = String(state.phase || '')
      const paused = Boolean(state.paused)
      const phaseHint = state.enabled
        ? paused
          ? '（待修订：按评审意见改完方案后重新 advisor_plan）'
          : phase === 'delivering'
            ? '（收尾：只读，提交请关掉开关后自己做）'
            : phase === 'executing'
              ? '（执行中）'
              : ''
        : ''

      const label = state.enabled ? `顾问已开启${phaseHint}` : autoOff ? '评审保护已退出' : '顾问开关'
      const autoMode = state.autoMode === 'auto'
      const chip = h(
        'button',
        {
          type: 'button',
          className: 'advisor-chip',
          'data-on': state.enabled ? '1' : '0',
          'data-alert': misconfigured ? 'config' : state.alert || state.noGoStreak >= 3 ? '1' : '0',
          'data-config': pending ? 'loading' : misconfigured ? '1' : '0',
          'data-autooff': autoOff ? '1' : '0',
          'data-phase': paused ? 'paused' : phase || 'idle',
          'data-stale': stale ? '1' : '0',
          title: stale
            ? '顾问开关：状态同步失败，显示可能不是最新的'
            : pending
              ? '顾问开关：正在确认配置…（还没拿到服务端状态前，不会显示成可用）'
              : misconfigured
                ? `顾问开关不可用：未配置 workspace${configHint}。请在 profile 的 cordis.patch.yml 里给 advisor-toggle 设置 workspace，或设置环境变量 DSH_WORKSPACE。`
                : autoOff
                  ? `顾问已自动关闭：${state.autoOffReason || '连续故障'}。注意评审保护**已退出**，写工具不再被拦；要恢复保护请你自己点一下重新开启。`
                  : state.enabled
                    ? `顾问已开启${phaseHint}：方案与交付都会先交给 ChatGPT 评审，拿到 GO 才继续。长按 3 秒可应急解除（写审计日志）。`
                    : '顾问开关：打开后，方案与交付先交给 ChatGPT 评审',
          onClick: () => {
            // 长按刚结束时浏览器会补一个 click，这一次不当作开关切换。
            if (suppressClick.current) {
              suppressClick.current = false
              longPressFired.current = false
              return
            }
            // 配置不可用 / 状态未就绪时点了也不会生效，直接不切（按钮上已标出原因）。
            if (pending || misconfigured) return
            toggle()
          },
          onPointerDown: startOverridePress,
          onPointerUp: clearPress,
          onPointerLeave: clearPress,
          onPointerCancel: clearPress,
          disabled: busy,
        },
        h('span', { className: 'advisor-dot' }),
        h('span', { className: 'advisor-label' }, label),
      )
      return chip
    }

    // 独立的小胶囊：执行完成后是「等人工重开」（默认）还是「自动重开继续送审」。
    // 只有这个组件（浏览器手势，confirm='user'）能切 auto；服务端 /gate/mode 只认它。
    // 助手工具走 /gate 的 action=mode，那条路切 auto 一律 needs-user-confirmation —— v15.1 堵掉的自证洞。
    function AdvisorModeChip(props) {
      ensureStyles()
      const sessionId = sessionOf(props)
      const [mode, setMode] = useState('')
      const [busy, setBusy] = useState(false)
      const [stale, setStale] = useState(false)
      const inflight = useRef(false)

      const refresh = useCallback(async () => {
        if (!sessionId) return
        try {
          const response = await fetch(`${API}/state?session=${encodeURIComponent(sessionId)}`, {
            headers: { accept: 'application/json' },
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const next = await response.json()
          setMode(next.autoMode === 'auto' ? 'auto' : 'manual')
          setStale(false)
        } catch {
          setStale(true)
        }
      }, [sessionId])

      useEffect(() => {
        let cancelled = false
        let timer = null
        const tick = async () => {
          if (cancelled) return
          if (document.visibilityState !== 'hidden') await refresh()
          if (!cancelled) timer = setTimeout(tick, 5000)
        }
        tick()
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
        }
      }, [refresh])

      const flip = useCallback(async () => {
        if (!sessionId || inflight.current || !mode) return
        inflight.current = true
        setBusy(true)
        const target = mode === 'auto' ? 'manual' : 'auto'
        try {
          const response = await fetch(`${API}/gate/mode`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session: sessionId, mode: target, confirm: 'user' }),
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const next = await response.json()
          setMode(next.mode === 'auto' ? 'auto' : 'manual')
          setStale(false)
        } catch {
          await refresh()
        } finally {
          inflight.current = false
          setBusy(false)
        }
      }, [mode, refresh, sessionId])

      if (!sessionId || !mode) return null
      const auto = mode === 'auto'
      return h(
        'button',
        {
          type: 'button',
          className: 'advisor-chip advisor-mode',
          'data-auto': auto ? '1' : '0',
          'data-stale': stale ? '1' : '0',
          title: stale
            ? '执行后行为：状态同步失败，显示可能不是最新的'
            : auto
              ? '执行完成后自动重开开关并提醒送审（你在界面上亲手选的）。点一下改回「等你人工重开」。'
              : '默认：执行完成后等你人工重开开关。点一下改为「执行完成后自动重开」——只有你能改，助手改不了。',
          onClick: flip,
          disabled: busy,
        },
        h('span', { className: 'advisor-label' }, auto ? '执行后自动重开' : '执行后手动重开'),
      )
    }

    return {
      name: PLUGIN,
      inject: ['slots'],
      apply(ctx) {
        ensureStyles()
        ctx.slots.inject(SLOT, () =>
          ctx.slots.register({ name: SLOT, id: PLUGIN, order: 30, label: '顾问' }, AdvisorChip),
        )
        // 模式胶囊独立注册：开关胶囊必须保持单一 <button> 根节点（长按 3 秒的测试盯着根节点的
        // onPointerDown），所以不能把第二个按钮塞进同一个组件里。
        ctx.slots.inject(SLOT, () =>
          ctx.slots.register({ name: SLOT, id: `${PLUGIN}-mode`, order: 31, label: '执行后自动重开' }, AdvisorModeChip),
        )
      },
    }
  },
})
