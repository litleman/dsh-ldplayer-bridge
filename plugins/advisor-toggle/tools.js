// 从 index.js 抽出的顾问工具注册（S3）。
// 工具定义与 execute 一字未改，宿主能力（tools/ctx）与插件内函数由调用方注入。
export function makeTools(DEP) {
  const {
    defineTool,
    formatAdvisorResult,
    stateOf,
    sessionOf,
    normalizeAllowedPaths,
    review,
    renew,
    askAdvisor,
    collectGrantEvidence,
    stateView,
    log,
    gateCancel,
    gateOpen,
    gateSetMode,
    gateView,
    gateModeOf,
  } = DEP

  function registerAll(tools, ctx) {

      ctx.effect(() =>
        tools.register(
          defineTool({
            name: 'advisor_plan',
            description:
              '把「准备怎么做」发给 ChatGPT 顾问评审。开启顾问开关后，动手改任何东西之前必须先调用它，拿到 VERDICT: GO 才能继续；HOLD 表示资料不足、要补证据；NO-GO 表示方案有明确缺陷、按清单改。',
            parameters: {
              message: {
                type: 'string',
                required: true,
                description: '自然语言正文：要做什么、为什么这么做、当前方案、已核实的事实与出处、还没确认的点、希望顾问重点判断什么。',
              },
              allowed_paths: {
                type: 'array',
                items: { type: 'string' },
                description:
                  '（可选，模型 A）本批允许写的路径前缀，相对工作区，例如 ["plugins/advisor-toggle"]。拿到 GO 后 edit/write/apply_patch/decompress 的目标路径必须落在这些前缀之内，越界一律拒绝；不传就等于不允许任何路径写入。',
              },
              allow_shell: {
                type: 'boolean',
                description:
                  '（可选，模型 A）是否允许本批执行命令类工具（pwsh / decompress / cua_* / windows_* 等）。它只是"执行许可"，不约束这些工具写入哪些路径——那是声明不是沙箱，真实风险写在 docs/threat-model.md。默认 false。',
              },
            },
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: formatAdvisorResult(value) }],
            },
            async execute(args, exec) {
              // 声明必须在评审之前落到会话状态上：plan GO 时 makeGrant 会把它抄进 permit。
              const state = stateOf(sessionOf(exec))
              state.planPaths = normalizeAllowedPaths(args?.allowed_paths)
              state.planShell = Boolean(args?.allow_shell)
              // P1（R9）：提交计划时就预检声明能不能覆盖诊断/测试——否则 GO 之后才发现
              // 测试目标落在声明路径之外，会出现「批准了却跑不了」，白白多一轮往返。
              const precheck = typeof planPrecheck === 'function'
                ? planPrecheck(state, { allowShell: state.planShell, paths: state.planPaths })
                : null
              const result = await review(ctx, exec, 'plan', args.message)
              if (precheck && Array.isArray(precheck.warnings) && precheck.warnings.length > 0) {
                return { ...result, precheck }
              }
              return result
            },
          }),
        ),
      )

      ctx.effect(() =>
        tools.register(
          defineTool({
            name: 'advisor_review',
            description:
              '把「这次改完的结果」发给 ChatGPT 顾问验收。开启顾问开关后，交付给用户之前必须调用它；只有 VERDICT: GO 才允许收尾，HOLD/NO-GO 要按回复继续改并复问。',
            parameters: {
              message: {
                type: 'string',
                required: true,
                description: '自然语言正文：这轮改了什么、证据（文件:行号、命令输出）、自测结果、与原方案的差异、还有什么没解决。',
              },
            },
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: formatAdvisorResult(value) }],
            },
            async execute(args, exec) {
              const res = await review(ctx, exec, 'review', args.message)
              // 只读证据：把本轮授权的 created/restored/refused 生命周期附在 review 返回值里。
              try {
                res.evidence = collectGrantEvidence(stateOf(sessionOf(exec)), '')
              } catch (e) {
                res.evidence = { status: 'read-failed', reason: 'collect-error:' + String((e && e.message) || e) }
              }
              return res
            },
          }),
        ),
      )

      ctx.effect(() =>
        tools.register(
          defineTool({
            name: 'advisor_renew',
            description:
              '执行批次的授权闲置超时或额度用完时，向顾问申请续期。只能在已有执行许可（plan GO）且还有续期预算时调用；续期不会重置累计用量与总期限。顾问回 GO 才继续执行，NO-GO 则本批暂停。',
            parameters: {
              message: {
                type: 'string',
                required: true,
                description: '自然语言正文：这段时间做了什么、还剩什么、为什么需要更多执行预算。',
              },
            },
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: formatAdvisorResult(value) }],
            },
            async execute(args, exec) {
              return renew(ctx, exec, args.message)
            },
          }),
        ),
      )

      ctx.effect(() =>
        tools.register(
          defineTool({
            name: 'advisor_ask',
            description:
              '向 ChatGPT 顾问做一次自由问答（不改变计划阶段、不消耗执行许可）。适合：方案不确定时求意见、让顾问解释某条评审意见、询问技术取舍。它只给文字建议，不构成任何执行授权。',
            parameters: {
              question: {
                type: 'string',
                required: true,
                description: '要问顾问的问题。请自带上下文：我在做什么、卡在哪、想听哪几点判断。',
              },
            },
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: formatAdvisorResult(value) }],
            },
            async execute(args, exec) {
              return askAdvisor(exec, args.question)
            },
          }),
        ),
      )

      ctx.effect(() =>
        tools.register(
          defineTool({
            name: 'advisor_state',
            description:
              '只读查看本会话的门禁状态：开关、阶段、授权 permit、允许路径、journal 计数。它不写文件、不执行命令、不消耗额度，开关打开时也不会被门禁拦截——这是「读永远放行」的入口，用于回答「现在到底能不能执行」而不需要 pwsh。',
            parameters: {},
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
            },
            async execute(_args, exec) {
              return { ok: true, state: stateView(stateOf(sessionOf(exec))) }
            },
          }),
        ),
      )
      ctx.effect(() =>
        tools.register(
          defineTool({
            name: 'advisor_gate',
            description:
              '开关自动控制（v15）：拿到 GO 后开关会被自动关闭；执行完成后按模式重开。action=status 看当前开关/模式/关闭回执/是否该送审；action=close 人工关闭（写人工关闭回执，auto 模式也不会自动重开）；action=open 在执行完成后重开开关——必须带 done=true 与 journal_count（与 advisor_state.gate.journalCount 一致），manual 模式（默认）下助手调用会被拒绝，只有用户在胶囊上勾选过 auto 才允许。action=mode 只能把开关切回 manual；切到 auto 一律失败（needs-user-confirmation）——auto 只能由用户在小胶囊的「执行后自动重开」上亲手勾选，这是界面手势，助手与脚本都没有这个入口。条件不满足一律 ok:false + code，不会"先开工再补"。',
            parameters: {
              action: {
                type: 'string',
                required: true,
                description: 'status / close / open / mode',
              },
              mode: {
                type: 'string',
                description: 'action=mode 时的目标模式：只能填 manual（切回「执行完成后由用户人工重开」）。auto 无法从这里设置——它只能由用户在胶囊上的「执行后自动重开」亲手勾选。',
              },
              reason: {
                type: 'string',
                description: 'action=close 时的关闭原因（写进回执，便于追溯）。',
              },
              done: {
                type: 'boolean',
                description: 'action=open 时必须为 true：声明"本批执行已完成"。缺省或 false 会被拒绝（避免执行到一半就重开开关）。',
              },
              journal_count: {
                type: 'number',
                description: 'action=open 时的写入日志条数，必须等于 advisor_state.gate.journalCount（证明执行确实发生过、且调用方看的是当前状态）。',
              },
              user_confirmed: {
                type: 'boolean',
                description: '已废弃：v15.1 起助手侧传 true 也不再能切 auto（自证参数无效）。auto 由用户在胶囊上勾选，切换 manual 不需要它。',
              },
            },
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
            },
            async execute(args, exec) {
              const sessionId = sessionOf(exec)
              const state = stateOf(sessionId)
              const action = String(args?.action || 'status')
              const base = { sessionId, action, mode: gateModeOf(state) }
              try {
                if (action === 'status') {
                  return { ok: true, ...base, gate: gateView(state) }
                }
                if (action === 'close') {
                  const res = gateCancel(state, { reason: String(args?.reason || 'tool-close') })
                  await log(
                    `advisor:gate-close session=${sessionId} ok=${res.ok} code=${res.code} reason=${res.reason || ''}`,
                  )
                  return { ok: res.ok, ...base, code: res.code, reason: res.reason || '', gate: gateView(state) }
                }
                if (action === 'open') {
                  const count = args?.journal_count === undefined || args?.journal_count === null
                    ? null
                    : Number(args.journal_count)
                  const res = gateOpen(state, {
                    actor: 'assistant',
                    done: args?.done === true,
                    journalCount: count,
                  })
                  await log(
                    `advisor:gate-open session=${sessionId} ok=${res.ok} code=${res.code} done=${args?.done === true} journal=${count} reason=${res.reason || ''}`,
                  )
                  return {
                    ok: res.ok,
                    ...base,
                    mode: gateModeOf(state),
                    code: res.code,
                    reason: res.reason || '',
                    reviewDue: Boolean(res.reviewDue),
                    next: res.next || '',
                    gate: gateView(state),
                  }
                }
                if (action === 'mode') {
                  // 助手侧一律 viaGui=false：auto 只能由胶囊（浏览器手势）写，见 /gate/mode。
                  const res = gateSetMode(state, String(args?.mode || ''), { actor: 'assistant', viaGui: false })
                  await log(
                    `advisor:gate-mode session=${sessionId} ok=${res.ok} mode=${gateModeOf(state)} code=${res.code}`,
                  )
                  return {
                    ok: res.ok,
                    ...base,
                    mode: gateModeOf(state),
                    code: res.code,
                    reason: res.reason || '',
                    gate: gateView(state),
                  }
                }
                return {
                  ok: false,
                  ...base,
                  code: 'bad-action',
                  reason: 'action 只能是 status / close / open / mode',
                }
              } catch (error) {
                return {
                  ok: false,
                  ...base,
                  code: 'error',
                  reason: String((error && error.message) || error),
                }
              }
            },
          }),
        ),
      )
  }

  return { registerAll }
}
