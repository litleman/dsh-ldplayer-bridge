// 从 index.js 抽出的 HTTP 路由（prefix /api/advisor-toggle）。
// 结构搬迁：判定逻辑一字未改，handler 内的 send / try-catch / 状态码全部原样保留。
// 依赖由 index.js 注入，本文件不持有任何插件状态。
export function registerRoutes(DEP) {
  const {
    DEFAULTS,
    GRANT_SNAPSHOT_LOG,
    INSTANCE_ID,
    SHELL_TOOLS,
    SHELL_VERBS,
    auditIsolation,
    bridgeState,
    bumpAuthEpoch,
    contentVersion,
    issueChallenge,
    journalAudit,
    log,
    nonceIssue,
    normalizeAllowedPaths,
    randomId,
    // 取值函数：RESOLVED 是插件内可变状态，按值注入会定格成 import 时的 null。
    resolved,
    shellPolicy,
    snapshotGrant,
    stateOf,
    toolSnapshotOf,
    verifyChallenge,
    workspacePath,
    workspaceProblem,
    writeSurface,
    gateCancel,
    gateOpen,
    gateSetMode,
    gateView,
    gateModeOf,
  } = DEP

  const routeSpec = () => ({
      kind: 'prefix',
      path: '/api/advisor-toggle',
      handler: async (req, res) => {
        const send = (status, value) => {
          res.statusCode = status
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(value))
        }
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const route = url.pathname.replace('/api/advisor-toggle', '') || '/'
        try {
          if (req.method === 'GET' && route === '/state') {
            const sessionId = url.searchParams.get('session') || 'unknown'
            const state = stateOf(sessionId)
            return send(200, {
              sessionId,
              enabled: state.enabled,
              // 胶囊的第二个控件（执行后是否自动重开）要显示当前模式；userConfirmedAt 只读回显。
              autoMode: gateModeOf(state),
              userConfirmedAt: state.userConfirmedAt || null,
              advisory: state.advisory || null,
              round: state.round,
              verdict: state.verdict,
              noGoStreak: state.noGoStreak,
              version: state.version,
              granted: state.grant ? state.grant.version : '',
              reviewVersion: state.reviewVersion,
              degraded: state.degradedAt > 0,
              deniedStreak: state.deniedStreak,
              lastError: state.lastError,
              failureStreak: state.faultStreak,
              bridgeFaults: state.bridgeFaults,
              protocolFaults: state.protocolFaults,
              autoOff: Boolean(state.autoOffReason),
              autoOffReason: state.autoOffReason,
              stateVersion: state.stateVersion,
              generation: state.generation,
              // v14：授权一致性计数（创建/替换/撤销各 +1），供「重开保留授权」的逐点断言使用。
              authEpoch: Number(state.authEpoch || 0),
              activePlanId: state.activePlanId,
              // v16：实例身份。sessionId 是签发本批授权的会话，grantSessionId 是写进 grant 的副本；
              // 两者相等才说明「当前这个实例就是发授权的那一个」。脚本据此拒绝向其它实例发 toggle。
              sessionId: String(sessionId || ''),
              // v17：实例身份（进程内随机生成，不接受请求参数）。脚本用它区分「两个 DSH 实例」。
              instanceId: INSTANCE_ID,
              grantInstanceId: state.grant ? String(state.grant.instanceId || '') : '',
              grantSessionId: state.grant ? String(state.grant.sessionId || '') : '',
              // R3 取证：快照文件位置与轮次状态（只读观测，不参与授权判定）。
              // runId/失败计数挂在 grant 上，按会话隔离，互不清零。
              snapshotLog: GRANT_SNAPSHOT_LOG,
              snapshotRunId: state.grant && state.grant.r3 ? String(state.grant.r3.runId || '') : '',
              snapshotFailures: state.grant && state.grant.r3 ? Number(state.grant.r3.failures || 0) : 0,
              // v4：把「阶段 / 执行许可 / 收尾许可 / 写入日志」显式暴露，
              // 让界面与排障都能一眼看出现在到底卡在哪一层（顾问 M1/M4 的要求）。
              phase: state.phase,
              // 模型 A：当前这批活声明了什么（有 permit 就看 permit，否则看最近一次 plan 的声明）。
              // permit 里声明的路径与计划里申报的路径分开呈现：不互相冒充，避免"回退值看起来正常"。
              permitAllowedPaths: Array.isArray(state.grant?.allowedPaths) ? [...state.grant.allowedPaths] : [],
              planDeclaredPaths: normalizeAllowedPaths(state.planPaths),
              allowedPaths: Array.isArray(state.grant?.allowedPaths) ? [...state.grant.allowedPaths] : normalizeAllowedPaths(state.planPaths),
              allowShell: state.grant ? Boolean(state.grant.allowShell) : Boolean(state.planShell),
              permit: state.grant
                ? {
                    id: state.grant.id,
                    planId: state.grant.planId,
                    used: state.grant.used,
                    maxOps: state.grant.maxOps,
                    totalUsed: state.grant.totalUsed,
                    totalOpsLimit: state.grant.totalOpsLimit,
                    renewalCount: state.grant.renewalCount,
                    maxRenewals: state.grant.maxRenewals,
                    expiresAt: state.grant.expiresAt,
                    totalDeadline: state.grant.totalDeadline,
                  }
                : null,
              // v11：插件不再签发写许可，收尾阶段纯只读；写面画像按真实工具表动态统计（P2）。
                    writeSurface: await writeSurface(state.paused ? 'paused' : state.phase === 'revising' ? 'executing' : String(state.phase || 'idle')),
      reviewVerdict: state.reviewVerdict || '',
      advisory: state.advisory || null,
      askCount: state.askCount || 0,
      revokedReason: state.revokedReason || '',
      shellPolicy: {
        mode: 'authorized-code-execution',
        isolated: false,
        note: '命令形态策略，不限制副作用；真正的文件隔离来自宿主沙箱',
        verbs: [...SHELL_VERBS.keys()],
        shellTools: [...SHELL_TOOLS],
      },
              journal: journalAudit(state),
              // 红点 = 同一版本上连续 3 次 NO-GO（版本变了要重新累积）。
              alert: state.noGoStreak >= 3 && state.noGoVersion === state.version,
              // 配置状态对外暴露：未配置 workspace 与桥不可用是两种不同的故障，不能混为一谈。
              workspace: workspacePath(),
              workspaceState: (() => {
                const r = typeof resolved === 'function' ? resolved() : null
                return (r && r.workspace && r.workspace.state) || 'unresolved'
              })(),
              configError: workspaceProblem(),
              bridgeState: bridgeState(),
            })
          }
          // 只读审计：对生产注册表全量跑门禁判定，回答「收尾阶段是不是只放行 advisor_finalize_note」。
          // 授权审计（R3/P2）：对生产工具表逐工具跑**纯判定**，返回写面画像。
          // ?state=idle|planning|executing|executing-invalid|delivering|paused（默认 executing）
          // ?scope=root|session（默认 root）；未知 scope 一律 400。
          // 审计零副作用：不签发/不续约/不消费额度/不写状态。
          if (req.method === 'GET' && route === '/isolation') {
            const q = new URL(req.url, 'http://localhost').searchParams
            const scopeName = String(q.get('scope') || 'root')
            if (scopeName !== 'root' && scopeName !== 'session') {
              return send(400, { error: 'unknown-scope', scope: scopeName, allowed: ['root', 'session'] })
            }
            const stateName = String(q.get('state') || 'executing')
            // ?detail=1 才追加 allowedNames/readOnlyNames。它只是把已经算出来的结果列出来，
            // 复用同一次判定的产物，不重跑判定、不消费额度、不改 phase/paused。
            const detail = q.get('detail') === '1'
            return send(200, await auditIsolation(stateName, scopeName, detail))
          }
          // 浏览器半注册：重启后第一个 /hello 生效（first-writer-wins），
          // 之后带别的 nonce 的页面要么是旧标签页、要么是伪造，一律 409。
          // v16：只读策略判定端点。不执行命令、不消费额度、不写状态 ——
          // 让「形态策略到底怎么判」可以被测试直接问到，而不是靠读代码猜。
          if (req.method === 'GET' && route === '/policy') {
            const sid = url.searchParams.get('session') || 'unknown'
            const st = stateOf(sid)
            const tool = String(url.searchParams.get('tool') || '')
            const command = String(url.searchParams.get('command') || '')
            if (!SHELL_TOOLS.has(tool)) {
              return send(400, { error: 'not-a-shell-tool', tool, shellTools: [...SHELL_TOOLS] })
            }
            // 2026-11-29：「拿 GO 之前问一句这条命令行不行」曾经永远问不出结果 ——
            // 有 grant 才查 grant.allowedPaths，而 grant 只能由 GO 产生，形成自指。
            // 这里改成：有 grant 就按 grant 判（scope=grant，权威）；没有 grant 就按**计划声明**判
            // （scope=plan，只是预演，不构成任何授权），让审批链条能在 GO 之前闭合。
            const hasGrant = Boolean(st.grant && Array.isArray(st.grant.allowedPaths))
            const paths = hasGrant ? st.grant.allowedPaths : normalizeAllowedPaths(st.planPaths)
            return send(200, {
              ...shellPolicy(command, paths),
              tool,
              session: sid,
              scope: hasGrant ? 'grant' : 'plan',
            })
          }
          if (req.method === 'POST' && route === '/hello') {
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            const sessionId = String(body.session || 'unknown')
            const state = stateOf(sessionId)
            const nonce = String(body.clientNonce || '') || randomId(8)
            if (state.clientNonce && body.clientNonce && state.clientNonce !== nonce) {
              await log(`host:hello-rejected session=${sessionId} reason=nonce_mismatch`)
              return send(409, { error: 'nonce_mismatch', clientNonce: state.clientNonce })
            }
            if (!state.clientNonce) {
              state.clientNonce = nonce
              state.clientHelloAt = Date.now()
              const snap = await toolSnapshotOf()
              state.toolSnapshotDigest = snap.digest
              state.toolSnapshotTrusted = snap.trusted
              await log(
                `host:hello session=${sessionId} nonce=${nonce} tools=${String(snap.digest).slice(0, 16)} trusted=${snap.trusted} reason=${snap.reason}`,
              )
            }
            return send(200, {
              sessionId,
              clientNonce: state.clientNonce,
              version: state.version,
              stateVersion: state.stateVersion,
              requireClientNonce: Boolean(DEFAULTS.requireClientNonce),
            })
          }
          if (req.method === 'POST' && route === '/gate') {
            // v15：开关自动控制的受控入口（工具 advisor_gate 与 scripts/gate.mjs 共用同一套条件校验）。
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            const sessionId = String(body.session || 'unknown')
            const state = stateOf(sessionId)
            const nonceProblem = nonceIssue(state, body)
            if (nonceProblem) {
              await log(`host:gate-rejected session=${sessionId} reason=${nonceProblem}`)
              return send(403, { error: nonceProblem })
            }
            const action = String(body.action || 'status')
            const base = { sessionId, action, mode: gateModeOf(state) }
            const deny = (code, reason) => send(409, { ok: false, ...base, code, reason, gate: gateView(state) })
            if (action === 'status') return send(200, { ok: true, ...base, gate: gateView(state) })
            if (action === 'close') {
              const res = gateCancel(state, { reason: String(body.reason || 'route-close') })
              await log(`host:gate-close session=${sessionId} ok=${res.ok} code=${res.code}`)
              if (!res.ok) return deny(res.code, res.reason || '')
              return send(200, { ok: true, ...base, code: res.code, gate: gateView(state) })
            }
            if (action === 'open') {
              const count = body.journal_count === undefined || body.journal_count === null
                ? null
                : Number(body.journal_count)
              const res = gateOpen(state, { actor: 'assistant', done: body.done === true, journalCount: count })
              await log(`host:gate-open session=${sessionId} ok=${res.ok} code=${res.code}`)
              if (!res.ok) return deny(res.code, res.reason || '')
              return send(200, {
                ok: true,
                ...base,
                code: res.code,
                reviewDue: Boolean(res.reviewDue),
                next: res.next || '',
                gate: gateView(state),
              })
            }
            if (action === 'mode') {
              // 助手/脚本这条路只允许切回 manual：auto 必须由用户在胶囊上亲手勾选，
              // 见下方 /gate/mode（浏览器专用）。以前这里信任 body.user_confirmed，
              // 而助手自己就能传 true —— 那个「用户确认」是自证，等于没有。
              const res = gateSetMode(state, String(body.mode || ''), { actor: 'assistant', viaGui: false })
              await log(`host:gate-mode session=${sessionId} ok=${res.ok} mode=${gateModeOf(state)} code=${res.code}`)
              if (!res.ok) return deny(res.code, res.reason || '')
              return send(200, { ok: true, ...base, mode: gateModeOf(state), code: res.code, gate: gateView(state) })
            }
            return send(400, { ok: false, ...base, code: 'bad-action', reason: 'action 只能是 status / close / open / mode' })
          }
          if (req.method === 'POST' && route === '/gate/mode') {
            // GUI 专用：胶囊上的「执行完成后自动重开」勾选走这里。
            // 判据是浏览器手势（confirm=user），助手工具与 gate.mjs 都没有这条通路。
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            const sessionId = String(body.session || 'unknown')
            if (body.confirm !== 'user') {
              await log(`host:gate-mode-gui-rejected session=${sessionId} reason=not-user-gesture`)
              return send(403, { ok: false, code: 'not-user-gesture', reason: '这个入口只接受用户在界面上点出来的请求' })
            }
            const state = stateOf(sessionId)
            const nonceProblem = nonceIssue(state, body)
            if (nonceProblem) {
              await log(`host:gate-mode-gui-rejected session=${sessionId} reason=${nonceProblem}`)
              return send(403, { ok: false, code: nonceProblem })
            }
            const res = gateSetMode(state, String(body.mode || ''), {
              actor: 'user',
              viaGui: true,
              source: 'capsule',
            })
            await log(`host:gate-mode-gui session=${sessionId} ok=${res.ok} mode=${gateModeOf(state)} code=${res.code}`)
            if (!res.ok) return send(409, { ok: false, code: res.code, reason: res.reason || '', gate: gateView(state) })
            return send(200, { ok: true, mode: gateModeOf(state), code: res.code, gate: gateView(state) })
          }
          if (req.method === 'POST' && route === '/toggle') {
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            const sessionId = String(body.session || 'unknown')
            const state = stateOf(sessionId)
            const nonceProblem = nonceIssue(state, body)
            if (nonceProblem) {
              await log(`host:toggle-rejected session=${sessionId} reason=${nonceProblem}`)
              return send(403, { error: nonceProblem })
            }
            // 乐观并发：客户端带上了它看到的 stateVersion 就必须对得上，
            // 否则这次点击是基于过期快照做的决定，拒绝并让前端刷新。
            if (body.expectedVersion !== undefined && body.expectedVersion !== null) {
              if (Number(body.expectedVersion) !== state.stateVersion) {
                return send(409, {
                  error: 'state_changed',
                  stateVersion: state.stateVersion,
                  enabled: state.enabled,
                })
              }
            }
            state.enabled = Boolean(body.enabled)
            state.generation += 1
            if (state.enabled) {
              const expectGen = state.generation
              const expectSv = state.stateVersion
              const expectEpoch = Number(state.authEpoch || 0)
              const prevGrant = state.grant
              const prevPlanId = state.activePlanId
              const prevVersion = state.version
              const prevPlanDigest = state.planDigest
              const snap = prevGrant ? {
                id: String(prevGrant.id || ''),
                planId: String(prevGrant.planId || ''),
                version: String(prevGrant.version || ''),
                used: Number(prevGrant.used || 0),
                totalUsed: Number(prevGrant.totalUsed || 0),
                maxOps: Number(prevGrant.maxOps || 0),
                maxRenewals: Number(prevGrant.maxRenewals || 0),
                renewalCount: Number(prevGrant.renewalCount || 0),
                totalOpsLimit: Number(prevGrant.totalOpsLimit || 0),
                totalDeadline: Number(prevGrant.totalDeadline || 0),
                expiresAt: Number(prevGrant.expiresAt || 0),
                lastActivityAt: Number(prevGrant.lastActivityAt || 0),
                digest: String(prevGrant.toolSnapshotDigest || ''),
                paths: Array.isArray(prevGrant.allowedPaths) ? [...prevGrant.allowedPaths] : null,
                shell: Boolean(prevGrant.allowShell),
              } : null
              state.plannedAt = ''
              state.reviewedAt = ''
              state.reviewVersion = ''
              state.version = await contentVersion({ maxAgeMs: 0 })
              let fresh = null
              try { fresh = await toolSnapshotOf() } catch { fresh = null }
              // 并发一致性：两次 await 期间若状态被推进（再次 toggle / 撤销 / 换计划），一律拒绝恢复。
              const live = state.grant
              const stable = state.generation === expectGen && state.stateVersion === expectSv &&
                Number(state.authEpoch || 0) === expectEpoch && live === prevGrant && state.activePlanId === prevPlanId &&
                state.version === prevVersion
              // 原地修改（对象引用不变但内容变了）也必须被识别：逐字段与快照比较。
              const unchanged = Boolean(snap && live && live === prevGrant &&
                String(live.id || '') === snap.id && String(live.planId || '') === snap.planId &&
                String(live.version || '') === snap.version &&
                Number(live.used || 0) === snap.used && Number(live.totalUsed || 0) === snap.totalUsed &&
                Number(live.maxOps || 0) === snap.maxOps && Number(live.maxRenewals || 0) === snap.maxRenewals &&
                Number(live.renewalCount || 0) === snap.renewalCount &&
                Number(live.totalOpsLimit || 0) === snap.totalOpsLimit && Number(live.totalDeadline || 0) === snap.totalDeadline &&
                Number(live.expiresAt || 0) === snap.expiresAt && Number(live.lastActivityAt || 0) === snap.lastActivityAt &&
                String(live.toolSnapshotDigest || '') === snap.digest &&
                Array.isArray(live.allowedPaths) && snap.paths && live.allowedPaths.length === snap.paths.length &&
                live.allowedPaths.every((p, i) => p === snap.paths[i]) &&
                Boolean(live.allowShell) === snap.shell &&
                String(state.planDigest || '') === String(prevPlanDigest || ''))
              const now = Date.now()
              const liveDigest = String((fresh && fresh.digest) || '')
              const keep = Boolean(stable && unchanged && live && fresh && fresh.trusted && snap &&
                snap.paths && snap.paths.length > 0 && snap.planId === prevPlanId && snap.planId !== '' &&
                snap.version === state.version && state.version === prevVersion &&
                now < snap.expiresAt && now < snap.totalDeadline &&
                snap.used < snap.maxOps && snap.totalUsed < snap.totalOpsLimit && snap.renewalCount < snap.maxRenewals &&
                snap.digest === liveDigest)
              if (keep) {
                // 同一对象原样保留：不新建、不重置额度/续期次数、不延长期限。
                state.planPaths = [...snap.paths]
                state.planShell = snap.shell
                state.activePlanId = snap.planId
                state.planDigest = prevPlanDigest
                state.toolSnapshotDigest = snap.digest
                state.toolSnapshotTrusted = true
                await log(
                  `advisor:grant-restored session=${sessionId} batch=${snap.id} plan=${snap.planId} used=${snap.used}/${snap.maxOps} epoch=${expectEpoch}`,
                )
                await snapshotGrant(state, 'restored')
              } else {
                const why = !stable ? 'state-changed'
                  : !live ? 'no-grant'
                  : !unchanged ? 'grant-mutated'
                  : !fresh || !fresh.trusted ? 'snapshot-untrusted'
                  : !snap.paths || !snap.paths.length ? 'no-paths'
                  : snap.planId !== prevPlanId ? 'plan-mismatch-state'
                  : now >= snap.expiresAt || now >= snap.totalDeadline ? 'expired'
                  : snap.used >= snap.maxOps || snap.totalUsed >= snap.totalOpsLimit ? 'quota'
                  : snap.renewalCount >= snap.maxRenewals ? 'renewals'
                  : snap.digest !== liveDigest ? 'snapshot-changed' : 'other'
                // 清空 grant 之前先抓住本轮快照上下文，否则 refused 行会丢 runId。
                const r3Ref = state.grant && state.grant.r3 ? { ...state.grant.r3 } : null
                state.grant = null
                bumpAuthEpoch(state)
                state.planPaths = []
                state.planShell = false
                state.activePlanId = ''
                state.planDigest = ''
                state.toolSnapshotDigest = liveDigest
                state.toolSnapshotTrusted = false
                await log(`advisor:grant-restore-refused session=${sessionId} why=${why}`)
                await snapshotGrant(state, 'refused', { why, r3: r3Ref })
              }
              state.degradedAt = 0
              state.deniedStreak = 0
              state.noGoStreak = 0
              state.noGoVersion = ''
            }
            state.stateVersion += 1
            state.updatedAt = Date.now()
            await log(
              `host:toggle session=${sessionId} enabled=${state.enabled} version=${state.version} generation=${state.generation} stateVersion=${state.stateVersion}`,
            )
            return send(200, {
              sessionId,
              enabled: state.enabled,
              version: state.version,
              stateVersion: state.stateVersion,
              generation: state.generation,
            })
          }
          // 应急解除第一步：界面开始长按时先领一张一次性挑战票。
          if (req.method === 'POST' && route === '/override/challenge') {
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            const sessionId = String(body.session || 'unknown')
            const state = stateOf(sessionId)
            const issued = issueChallenge(state, sessionId)
            if (!issued.ok) {
              await log(`host:challenge-rejected session=${sessionId} reason=${issued.error}`)
              return send(429, { error: issued.error })
            }
            await log(`host:challenge-issued session=${sessionId} challenge=${issued.challengeId} ttlMs=${issued.ttlMs}`)
            return send(200, {
              challengeId: issued.challengeId,
              nonce: issued.nonce,
              expiresAt: issued.expiresAt,
              ttlMs: issued.ttlMs,
            })
          }
          // 用户级应急出口：只有界面上长按 3 秒才会调到这里。
          // 必须带 challengeId + nonce（服务端 30 秒前发出的、一次性、绑会话），
          // 光有 confirm:'user' 不够——那只是"知道字段名"，不是"有人在现场"。
          if (req.method === 'POST' && route === '/override') {
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            if (body.confirm !== 'user') return send(403, { error: 'override_requires_user_confirm' })
            const sessionId = String(body.session || 'unknown')
            const state = stateOf(sessionId)
            const nonceProblem = nonceIssue(state, body)
            if (nonceProblem) {
              await log(`host:override-rejected session=${sessionId} reason=${nonceProblem}`)
              return send(403, { error: nonceProblem })
            }
            const verified = verifyChallenge(state, body)
            if (!verified.ok) {
              await log(`host:override-rejected session=${sessionId} reason=${verified.reason}`)
              return send(403, { error: verified.reason })
            }
            const before = { enabled: state.enabled, deniedStreak: state.deniedStreak, degraded: state.degradedAt > 0 }
            state.enabled = false
            state.deniedStreak = 0
            // 应急解除 = 这一轮计划结束：计划号、授权、挑战票一起清掉。
            state.grant = null
            bumpAuthEpoch(state)
            state.activePlanId = ''
            state.planDigest = ''
            state.reviewVersion = ''
            // 应急出口不做乐观并发校验（它本来就是「状态不对也要停」），
            // 但要推进代际：解除之前发出去的评审结果一律作废。
            state.generation += 1
            state.stateVersion += 1
            state.updatedAt = Date.now()
            await log(
              `host:override by=user session=${sessionId} challenge=${state.challenge ? state.challenge.id : 'consumed'} generation=${state.generation} stateVersion=${state.stateVersion} before=${JSON.stringify(before)}`,
            )
            return send(200, { sessionId, enabled: false, overridden: true })
          }
          return send(404, { error: 'not_found' })
        } catch (error) {
          await log(`host:route-error ${route} ${String(error && error.message)}`)
          return send(500, { error: String((error && error.message) || error) })
        }
      },
    })
  return routeSpec()
}
