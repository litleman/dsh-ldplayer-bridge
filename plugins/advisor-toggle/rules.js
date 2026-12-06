// 规则层（S2 完整版）：门禁判定 + shell 形态策略 + 授权证据校验。
//
// 这一层只做纯计算：不读插件会话状态、不写文件、不打日志。
// 需要的外部能力（node:path 的函数、workspacePath()、工具集常量、版本可信度、
// 日志路径…）全部由 index.js 通过 DEP 显式注入，所以可以脱离 DSH 宿主用
// node --test 直接覆盖，也让 index.js 只剩状态机与生命周期。
//
// 注入约定（18 项）：
//   DEFAULTS, realpathSync, isAbsolute, resolve, sep, workspacePath, isReadOnly,
//   PATH_BOUNDED_TOOLS, PATH_OPTION_TOOLS, pathTargets, targetInside,
//   isDeclaredWriteTool, SHELL_TOOLS, versionTrusted(取值函数),
//   existsSync, readFileSync, GRANT_SNAPSHOT_LOG, evPick
//
// `versionTrusted` 是模块级可变状态（index.js:510 `let versionTrusted = false`），
// 必须注入**取值函数**而不是当时的布尔值 —— 按值注入会把它冻结在 import 那一刻，
// 正是 S1 里 `RESOLVED` 被冻结成 null、导致胶囊报「未配置 workspace」的同类错误。
export function makeRules(DEP) {
  const {
    DEFAULTS,
    realpathSync,
    isAbsolute,
    resolve,
    sep,
    workspacePath,
    isReadOnly,
    classifyTool,
    PATH_BOUNDED_TOOLS,
    PATH_OPTION_TOOLS,
    pathTargets,
    targetInside,
    isDeclaredWriteTool,
    SHELL_TOOLS,
    versionTrusted,
    existsSync,
    readFileSync,
    GRANT_SNAPSHOT_LOG,
    evPick,
    log,
  } = DEP

  // 诊断日志的「失败关闭」入口：拿不到 log、log 同步抛错、log 返回 rejected promise/thenable，
  // 三种情况都只丢日志、绝不改变 allow/deny（2026-11-26 踩过：log 未注入时这里直接 ReferenceError，
  // 把「拒绝」变成了「工具崩溃」）。
  const safeDiagnose = (line) => {
    try {
      if (typeof log !== 'function') return
      const r = log(line)
      if (r && typeof r.then === 'function') Promise.resolve(r).catch(() => {})
    } catch { /* 诊断失败不影响判定 */ }
  }

  // —— shell 形态策略的数据表（v11.3）——
  const SHELL_VERBS = new Map([
    ['node', { subs: ['--test', '--check'], note: 'node --test / --check' }],
    ['npm', { subs: ['test', 'run', 'exec'], note: 'npm test / run build|lint|check / exec tsc' }],
    ['pnpm', { subs: ['test', 'run', 'exec'], note: 'pnpm test / run build|lint|check' }],
    ['npx', { subs: ['tsc', 'eslint'], note: 'npx tsc | npx eslint' }],
    ['git', { subs: ['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'grep', 'check-ignore', 'merge-base'], note: 'git 只读子命令' }],
    ['python', { subs: ['-m'], note: 'python -m pytest | -m py_compile' }],
    ['py', { subs: ['-m'], note: 'py -m pytest | -m py_compile' }],
    ['tsc', { subs: [], note: 'tsc' }],
    ['eslint', { subs: [], note: 'eslint' }],
  ])
  const SHELL_DENY_PATTERNS = [
    [/>/, 'shell-redirect'],
    [/\|/, 'shell-pipe'],
    [/;/, 'shell-separator'],
    [/&&/, 'shell-separator'],
    [new RegExp(String.fromCharCode(96)), 'shell-subshell'],
    [/\$\(/, 'shell-subshell'],
    [/\bSet-Content\b/i, 'ps-write-cmdlet'],
    [/\bAdd-Content\b/i, 'ps-write-cmdlet'],
    [/\bOut-File\b/i, 'ps-write-cmdlet'],
    [/\bNew-Item\b/i, 'ps-write-cmdlet'],
    [/\bRemove-Item\b/i, 'ps-write-cmdlet'],
    [/\bCopy-Item\b/i, 'ps-write-cmdlet'],
    [/\bMove-Item\b/i, 'ps-write-cmdlet'],
    [/\bRename-Item\b/i, 'ps-write-cmdlet'],
    [/\bInvoke-Expression\b/i, 'ps-iex'],
    [/\bInvoke-WebRequest\b/i, 'ps-download'],
    [/\bStart-Process\b/i, 'ps-spawn'],
    [/\bcurl\b/i, 'download'],
    [/\bwget\b/i, 'download'],
    [/\[System\.IO\./i, 'dotnet-io'],
    [/\bnode\s+(-e|--eval)\b/i, 'node-eval'],
  ]
  const SHELL_GIT_WRITE = /^git\s+(add|commit|push|reset|checkout|clean|rm|stash|tag|branch\s+-[fFdD]|restore|switch)\b/i

  function shellPolicy(command, allowedPaths = null) {
    const text = String(command || '').trim()
    if (!text) return { allow: false, why: 'empty-command', isolated: false }
    // v20：R3 取证需要在**同一条命令**里给测试进程注入 R3_GO=1（`;` 链式写法）。
    // DSH 的 pwsh 每次调用都是独立进程（app.asar:2248627「Each call runs in a fresh pwsh
    // process」），前缀不会跨调用残留。这里只剥掉**恰好一个** `$env:R3_GO='1'; `，
    // 之后所有检查（含 shell-separator）都跑在剩余命令上 —— 多写一个前缀必然留下 `;`，被拒。
    let scopedEnv = false
    let body = text
    const ENV_PREFIX = "$env:R3_GO='1'; "
    if (body.startsWith(ENV_PREFIX)) {
      scopedEnv = true
      body = body.slice(ENV_PREFIX.length)
      if (!body) return { allow: false, why: 'empty-command', isolated: false }
    }
    for (const [re, why] of SHELL_DENY_PATTERNS) {
      if (re.test(body)) return { allow: false, why, isolated: false }
    }
    if (SHELL_GIT_WRITE.test(body)) return { allow: false, why: 'git-write-not-allowed', isolated: false }
    const verb = (/^\s*([A-Za-z0-9_.-]+)/.exec(body) || [])[1]
    if (!verb) return { allow: false, why: 'empty-command', isolated: false }
    const spec = SHELL_VERBS.get(verb.toLowerCase())
    if (!spec) return { allow: false, why: 'shell-verb-not-allowed', isolated: false }
    let second = ''
    if (spec.subs.length > 0) {
      second = (/^\s*[A-Za-z0-9_.-]+\s+([A-Za-z0-9_.-]+)/.exec(body) || [])[1]
      if (!second || !spec.subs.includes(second)) return { allow: false, why: 'shell-subcommand-not-allowed', isolated: false }
      if (verb.toLowerCase() === 'node' && second === '--eval') return { allow: false, why: 'node-eval', isolated: false }
    }
    // v20：前缀只服务 R3 取证，别处一律拒绝（否则等于给任意命令加了一层环境注入）。
    if (scopedEnv && !(verb.toLowerCase() === 'node' && second === '--test')) {
      return { allow: false, why: 'env-prefix-only-for-node-test', isolated: false }
    }
      // v16：`node --test <file> [<file>…]` 只允许跑「本批计划声明过的路径」里的脚本。
      // 形态策略此前放行 node --test 却不看目标文件，等于允许执行任一本机脚本（顾问指出）。
      if (verb.toLowerCase() === 'node' && second === '--test') {
        // 引号是 PowerShell 里传带空格路径的常规写法，必须剥掉再解析（2026-11-26 踩到：
        // 带引号的目标被当成字面量路径，realpath 失败 → 一律 test-target-unresolved）。
        const targets = body
          .split(/\s+/)
          .slice(2)
          .filter((t) => t && !t.startsWith('-'))
          .map((t) => t.replace(/^["']|["']$/g, ''))
          .filter(Boolean)
        if (targets.length === 0) return { allow: false, why: 'test-target-missing', isolated: false }
        if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) {
          return { allow: false, why: 'test-target-not-declared', isolated: false }
        }
        // v17：真实路径校验。词法 relative() 不够 —— evidence/ 里放一个指向外部的
        // 符号链接或目录联接（junction），词法检查会放行、实际执行的是目录外的脚本。
        // 这里对「目标文件」与「每个允许目录」都取 realpath（解析链接后的规范路径），
        // 任一方不存在或解析失败一律拒绝（无法确认就不放行）。
        // 诊断：把「失败阶段/原始 token/解析后的 abs/错误码」序列化成单行 JSON 写日志。
        // 用 JSON.stringify 而不是模板拼接：token 来自命令文本，含换行或控制字符时可以伪造日志行。
        // 不返回给客户端，拒绝原因与之前完全一致。
        const trunc = (v, n) => String(v == null ? '' : v).slice(0, n)
        const realOrNull = (p, dbg) => {
          try { return realpathSync.native(p) } catch (err) {
            if (dbg) { dbg.stage = 'realpath'; dbg.errorCode = (err && err.code) || 'UNKNOWN' }
            return null
          }
        }
        const realRoots = []
        for (const root of allowedPaths) {
          const real = realOrNull(String(root))
          if (!real) return { allow: false, why: 'test-target-root-unresolved', isolated: false }
          realRoots.push(real.toLowerCase())
        }
        for (const target of targets) {
          const isAbs = isAbsolute(target)
          const abs = isAbs ? resolve(target) : resolve(workspacePath(), target)
          const dbg = { stage: 'resolve', token: trunc(target, 512), isAbs, abs: trunc(abs, 1024), errorCode: '' }
          const real = realOrNull(abs, dbg)
          if (!real) {
            safeDiagnose(`advisor:shell-policy-debug ${JSON.stringify({
              why: 'test-target-unresolved', stage: dbg.stage, token: dbg.token, isAbs: dbg.isAbs,
              abs: dbg.abs, errorCode: dbg.errorCode || 'UNKNOWN', roots: realRoots.map((r) => trunc(r, 512)),
            })}`)
            return { allow: false, why: 'test-target-unresolved', isolated: false }
          }
          const lower = real.toLowerCase()
          const inside = realRoots.some((root) => lower === root || lower.startsWith(root.endsWith(sep) ? root : root + sep))
          if (!inside) return { allow: false, why: 'test-target-outside-plan', isolated: false }
        }
      }
    return {
      allow: true,
      why: 'form-policy-passed',
      isolated: false,
      mode: 'authorized-code-execution',
      note: '命令形态策略，不限制副作用',
    }
  }

  // —— P0（2026-12-06 用户裁决）：免许可的「只读 / 跑测试」命令 ——
  // 只回答一个问题：这条命令是不是纯只读取证，或跑测试/构建。
  // 形态表复用 SHELL_DENY_PATTERNS（带重定向、管道、分号、PowerShell 写 cmdlet、下载、node -e 的一律不算），
  // git 的写参数再单独拦一道（`--output` 这类能让只读子命令写盘的参数）。
  // 定位：这是**免许可档**的判断，不是沙箱；doc 里如实写「形态策略，不限制副作用」。
  const GIT_READ_SUBS = new Set(SHELL_VERBS.get('git').subs)
  const GIT_WRITE_FLAGS = /(^|\s)(--output|--ext-diff|--textconv|--config-env|-c|-O|-o)(\s|=|$)/
  function classifyFreeShell(command) {
    const text = String(command || '').trim()
    if (!text) return { free: false, why: 'empty-command' }
    let body = text
    // 与 shellPolicy 保持一致：允许恰好一个 R3 取证前缀（剥掉后再判，避免分号把自己判死）。
    const ENV_PREFIX = "$env:R3_GO='1'; "
    if (body.startsWith(ENV_PREFIX)) body = body.slice(ENV_PREFIX.length)
    for (const [re, why] of SHELL_DENY_PATTERNS) {
      if (re.test(body)) return { free: false, why }
    }
    if (SHELL_GIT_WRITE.test(body)) return { free: false, why: 'git-write' }
    const tokens = body.split(/\s+/)
    const verb = String(tokens[0] || '').toLowerCase()
    if (verb === 'git') {
      const sub = String(tokens[1] || '').toLowerCase()
      if (!GIT_READ_SUBS.has(sub)) return { free: false, why: 'git-subcommand-not-allowed' }
      if (GIT_WRITE_FLAGS.test(body)) return { free: false, why: 'git-write-flag' }
      return { free: true, kind: 'read' }
    }
    if (verb === 'node') {
      const isTest = tokens.includes('--test')
      const isCheck = tokens.includes('--check')
      if (!isTest && !isCheck) return { free: false, why: 'node-not-test' }
      // 测试目标只允许落在工作区内：`node --test C:\任意\文件` 相当于执行任意代码。
      const ws = workspacePath()
      for (const t of tokens.slice(1)) {
        if (t.startsWith('-')) continue
        const raw = t.replace(/^['"]|['"]$/g, '')
        if (!raw || !isAbsolute(raw)) continue
        if (!ws || !targetInside(resolve(raw), [ws])) return { free: false, why: 'test-target-outside-workspace' }
      }
      return { free: true, kind: isTest ? 'test' : 'read' }
    }
    if (verb === 'npm' || verb === 'pnpm') {
      const sub = String(tokens[1] || '').toLowerCase()
      if (sub === 'test' || sub === 'run') return { free: true, kind: sub === 'test' ? 'test' : 'build' }
      return { free: false, why: 'npm-subcommand-not-allowed' }
    }
    if (verb === 'npx') return { free: true, kind: 'build' }
    if (verb === 'python' || verb === 'py') {
      if (String(tokens[1] || '').toLowerCase() === '-m') return { free: true, kind: 'test' }
      return { free: false, why: 'python-not-m' }
    }
    if (verb === 'tsc' || verb === 'eslint') return { free: true, kind: 'build' }
    return { free: false, why: 'verb-not-allowed' }
  }

  // —— 门禁判定的拒绝文案与构造器 ——
  const DENY_TEXT = {
    disabled: '顾问开关没有打开。',
    'unknown-session': '顾问门禁：识别不出当前会话，无法确认授权，已拒绝。',
    paused: '顾问门禁：顾问开关处于暂停（上一轮评审未通过或续期被拒）。只读取证、记账留痕与跑测试仍可用；按评审意见改完方案后重新 advisor_plan 提交修订版，交付前仍需一次 advisor_review 的 GO。',
    'shell-policy': '顾问门禁：这条 shell 命令不符合受限形态策略（只允许 node --test、npm/pnpm test|run build、git 只读子命令等）。注意：形态策略不限制副作用，测试与构建属“经授权的任意代码执行”。',
    'phase-not-executing': '顾问门禁：当前阶段没有执行授权（需要先 advisor_plan 拿到 GO；收尾阶段只读）。只读取证、记账留痕、只读诊断命令与跑测试不受此限制，现在就能用。',
    'plan-mismatch': '顾问门禁：授权不属于当前计划（或计划号缺失）。只读取证、记账留痕、只读诊断命令（git status/diff/log 等）与跑测试现在就能用；要写文件请在 advisor_plan 里声明 allowed_paths 与 allow_shell，或由你关闭开关（关闭态＝按已批准的计划自由执行）。',
    'version-mismatch': '顾问门禁：版本不可信（git 不可用或内容摘要对不上），不允许复用旧授权。只读取证与跑测试不受影响；要写请重新 advisor_plan。',
    'grant-expired': '顾问门禁：本批授权已过期（或期限字段不可信），需要重新 advisor_plan。只读取证与跑测试不受影响。',
    'quota-exhausted': '顾问门禁：本批授权的额度/续期次数已用完，需要 advisor_renew 或重新 advisor_plan。只读取证与跑测试不受影响。',
    'tool-snapshot-mismatch': '顾问门禁：工具集变化（插件重载/新装工具），上一批授权已作废，请重新 advisor_plan。只读取证与跑测试不受影响。',
    'path-not-allowed': '顾问门禁：这次写入的目标路径不在这批计划的 allowedPaths 里（或计划没声明路径）。若确实需要，请在 advisor_plan 里用 allowed_paths 声明；只读取证与跑测试不受影响。',
    'shell-not-declared': '顾问门禁：命令类工具没有在计划里声明 allow_shell=true。只读诊断命令与跑测试不在此列（免许可）；真需要执行写盘类命令时，请在 advisor_plan 里声明 allow_shell。',
    'permit-frozen': '顾问门禁：这一轮评审还在进行（本批许可临时冻结），为避免"评审看到的一版"和"实际交付的一版"对不上，写入暂缓。只读取证、记账与跑测试不受影响；等评审结论回来后即可继续。',
  }

  // 拒绝自带出路（P0）：每个 reason 给出「下一步该做什么」，模型不必靠猜。
  // 文案见 DENY_TEXT，这里的 kind 是给调用方/工具回执用的结构化字段。
  const REMEDY = {
    'plan-mismatch': 'plan',
    'phase-not-executing': 'plan',
    'shell-not-declared': 'declare-exec',
    'path-not-allowed': 'declare-path',
    'quota-exhausted': 'renew',
    'grant-expired': 'plan',
    'version-mismatch': 'plan',
    'tool-snapshot-mismatch': 'plan',
    'unknown-session': 'ask-user',
    paused: 'plan',
    'permit-frozen': 'wait',
    'shell-policy': 'read-only',
  }

  function deny(reason, extra = {}) {
    return {
      allow: false,
      reason,
      why: reason,
      message: DENY_TEXT[reason] || '顾问门禁：已拒绝。',
      remedy: REMEDY[reason] || '',
      ...extra,
    }
  }

  function finitePositive(value) {
    return Number.isFinite(value) && value > 0
  }

  // 纯判定：不产生副作用。真正的副作用（消费额度、滑动闲置窗口）在 index.js 的 gateDecision 里。
  // 调用方显式传 trusted 时以传入值为准；不传才回落到动态读取的 versionTrusted()。
  function evaluateDecision(state, name, currentVersion, now = Date.now(), { trusted = versionTrusted(), params = null } = {}) {
    if (!state || !state.enabled) return { allow: true, why: 'off' }
    // 单一动作分类（R1/R2）：read/record 是免许可档，exec 走 shell 形态策略，write 走路径授权。
    // 分类表在 index.js 里只有一份（classifyTool），这里不维护第二份名单。
    const kindOf = typeof classifyTool === 'function'
      ? (name) => classifyTool(name)
      : (name) => (isReadOnly(name) ? 'read' : 'write')
    if (kindOf(name) === 'read') return { allow: true, why: 'read-only' }
    if (kindOf(name) === 'record') return { allow: true, why: 'record' }
    // P0（2026-12-06）：只读诊断命令与跑测试**免许可**——不看在不在执行/修订阶段、有没有 grant。
    // 这一条必须排在阶段/许可判定之前：诊断被当作施工拦，正是 12-06 死锁的直接原因。
    if (SHELL_TOOLS.has(name)) {
      const cmd = params && (params.command || params.script || params.cmd || params.input)
      if (typeof cmd === 'string' && cmd.trim() !== '') {
        const free = classifyFreeShell(cmd)
        if (free.free) return { allow: true, why: free.kind === 'read' ? 'read-only-shell' : 'free-shell', free: free.kind }
      }
    }
    if (state.unknownSession) return deny('unknown-session')
    if (state.paused) return deny('paused', { verdict: state.verdict || '' })
    // v11.3：`revising`（审核未通过后的修正期）与 executing 同等可写；delivering 只读。
    if (state.phase !== 'executing' && state.phase !== 'revising') {
      return deny('phase-not-executing', { phase: state.phase || 'idle' })
    }
    // P1（R7 送审冻结）：评审在飞时冻结本批许可——中途写入会让「评审看到的那一版」与实际交付脱钩。
    // 冻结由 review() 设置、在 finally 里解冻；这里再兜一道：超过 10 分钟仍未解冻视为陈旧，不再拦。
    if (state.grantFrozen) {
      const frozenAt = Number(state.grantFrozen.at || 0)
      if (frozenAt > 0 && now - frozenAt < 10 * 60 * 1000) return deny('permit-frozen', { why: 'review-in-flight' })
    }

    const g = state.grant
    if (!g) {
      // 降级窗口（onAdvisorUnreachable=degrade）：顾问不可达时临时放行普通写，窗口外回到拦截。
      const degradedAt = Number(state.degradedAt || 0)
      if (degradedAt > 0 && now - degradedAt <= 30 * 60 * 1000) return { allow: true, why: 'degraded' }
      return deny('plan-mismatch', { why: 'no-grant' })
    }
    if (!g.planId || !state.activePlanId || g.planId !== state.activePlanId) return deny('plan-mismatch')
    if (!trusted) return deny('version-mismatch')

    // 期限必须是有限的正当时间戳：null / undefined / 数值字符串 / NaN / ±Infinity / 0 / 负数 一律按过期。
    const okExpires = finitePositive(g.expiresAt)
    const okDeadline = finitePositive(g.totalDeadline)
    if (!okExpires || !okDeadline) return deny('grant-expired', { why: 'bad-deadline' })
    if (g.totalDeadline < g.expiresAt) return deny('grant-expired', { why: 'deadline-inverted' })
    if (now >= g.expiresAt || now >= g.totalDeadline) return deny('grant-expired', { why: 'expired' })

    // 额度字段同样必须是有限正数，非法值按"额度耗尽"处理（fail-closed）。
    const maxOps = finitePositive(g.maxOps) ? g.maxOps : NaN
    const totalOpsLimit = finitePositive(g.totalOpsLimit) ? g.totalOpsLimit : NaN
    const maxRenewals = Number.isFinite(g.maxRenewals) ? g.maxRenewals : Number(DEFAULTS.maxRenewals || 3)
    if (!Number.isFinite(maxOps) || !Number.isFinite(totalOpsLimit)) return deny('quota-exhausted', { why: 'bad-quota' })
    const used = Number(g.used || 0)
    const totalUsed = Number(g.totalUsed || 0)
    const renewalCount = Number(g.renewalCount || 0)
    const renewalsLeft = Math.max(0, maxRenewals - renewalCount)
    if (used >= maxOps || totalUsed >= totalOpsLimit || renewalCount >= maxRenewals) {
      const why = used >= maxOps ? 'ops' : totalUsed >= totalOpsLimit ? 'total-ops' : 'renewals'
      // 额度到顶但还能续期 → 引导续期；续期次数也用尽 → 直接作废。
      if (renewalsLeft > 0 && why !== 'renewals') {
        return {
          allow: false,
          reason: 'quota-exhausted',
          why: 'needs-renewal',
          message: `顾问门禁：本批授权额度已用完（累计用量：${totalUsed}/${totalOpsLimit}），需要续期。调用 advisor_renew 把当前进度交给顾问；累计额度与总期限不会被重置。剩余续期次数：${renewalsLeft}。`,
          renewalsLeft,
        }
      }
      return deny('quota-exhausted', { why })
    }

    if (!g.toolSnapshotDigest || !state.toolSnapshotDigest || g.toolSnapshotDigest !== state.toolSnapshotDigest) {
      return deny('tool-snapshot-mismatch')
    }

    // —— 路径级授权（模型 A）——
    // 有明确目标路径的工具：必须落在这批计划声明的 allowedPaths 之内，否则拒。
    // 这是硬约束（不是声明）：改插件/AI 自己都绕不过，因为判定在读参数时就已经做了。
    if (PATH_BOUNDED_TOOLS.has(name) || PATH_OPTION_TOOLS.has(name)) {
      const allowed = Array.isArray(g.allowedPaths) ? g.allowedPaths : []
      if (allowed.length === 0) {
        return deny('path-not-allowed', { why: 'none-declared', tool: name })
      }
      // 目标可能是相对 workspace 的写法（宿主 write/edit 允许），先归一成绝对路径再比，
      // 否则“相对串 vs 绝对根”永远判 outside（真机 write/edit 被误拒的就是这一条）。
      const wsRoot = workspacePath() || process.cwd()
      // 相对路径在这里是**歧义**的：宿主按"会话工作目录"解析，门禁按"插件 workspace"解析，
      // 两边基准不同就会出现"门禁放行 A、宿主写到 B"（真机已验证：相对 docs/ 的写入落到了会话目录）。
      // 所以路径级授权只接受绝对路径；相对路径一律拒绝并要求显式写出绝对路径。
      const rawTargets = pathTargets(params)
      if (rawTargets.some((t) => !isAbsolute(t))) return deny('path-not-allowed', { why: 'relative-path', tool: name })
      const targets = rawTargets.map((t) => resolve(t))
      if (targets.length === 0) return deny('path-not-allowed', { why: 'no-target', tool: name })
      const outside = targets.filter((target) => !targetInside(target, allowed))
      if (outside.length > 0) {
        return deny('path-not-allowed', { why: 'outside', tool: name, paths: outside.slice(0, 5) })
      }
    }
    // 可能写任意路径的宿主工具：必须在计划里显式声明 allowShell。声明≠约束，文档里如实写。
    if (isDeclaredWriteTool(name) && g.allowShell !== true) {
      return deny('shell-not-declared', { tool: name })
    }
    // shell 形式策略（v11.3）：只约束命令形态，不是隔离。见 docs/threat-model.md 第 12 节。
    if (SHELL_TOOLS.has(name)) {
      const cmd = params && (params.command || params.script || params.cmd || params.input)
      // 没有命令串就没什么可判的（宿主自己会报参数错），只有真的带命令时才跑形式策略。
      if (typeof cmd === 'string' && cmd.trim() !== '') {
        const form = shellPolicy(cmd, Array.isArray(g.allowedPaths) ? g.allowedPaths : [])
        if (!form.allow) return deny('shell-policy', { why: form.why, tool: name, isolated: form.isolated })
      }
    }

    // 闲置超时：还能续期时给出 needs-renewal（不直接作废），否则按额度耗尽处理。
    const idleTimeout = finitePositive(g.idleTimeout) ? g.idleTimeout : Number(DEFAULTS.grantTtlMs || 30 * 60 * 1000)
    const idleExpired = now - Number(g.lastActivityAt || g.at || 0) > idleTimeout
    if (idleExpired) {
      const renewalsLeft = Math.max(0, maxRenewals - renewalCount)
      if (renewalsLeft > 0) {
        return {
          allow: false,
          reason: 'quota-exhausted',
          why: 'needs-renewal',
          message: `顾问门禁：本批授权闲置超时（${Math.round(idleTimeout / 60000)} 分钟无写入），需要续期。调用 advisor_renew 把当前进度交给顾问；累计额度与总期限不会被重置。剩余续期次数：${renewalsLeft}。`,
          renewalsLeft,
        }
      }
      return deny('quota-exhausted', { why: 'idle-no-renewal' })
    }

    const drift = Boolean(g.version && currentVersion && g.version !== currentVersion)
    return {
      allow: true,
      why: drift ? 'granted-drift' : 'granted',
      batchId: g.id,
      planId: g.planId,
      grantVersion: g.version,
      currentVersion,
      drift,
    }
  }

  // —— 授权快照证据（五态判定）——
  // 字段表默认就是线上契约；允许 DEP 覆盖**只为测试**（旧 test/rules-evidence 用 3 个字段构造样本，
  // 换成 18 字段就得重写全部样本，而它测的是「五态判定」而不是字段清单本身）。
  const DEFAULT_EVIDENCE_FIELDS = [
    'activePlanId', 'allowedPaths', 'permitAllowedPaths', 'planDeclaredPaths', 'allowShell',
    'authEpoch', 'stateVersion', 'generation',
    'permit.id', 'permit.planId', 'permit.used', 'permit.maxOps', 'permit.totalUsed',
    'permit.totalOpsLimit', 'permit.renewalCount', 'permit.maxRenewals',
    'permit.expiresAt', 'permit.totalDeadline',
  ]
  const DEFAULT_EV_ID_FIELDS = ['instanceId', 'grantInstanceId', 'grantSessionId', 'sessionId']
  const EVIDENCE_FIELDS = Array.isArray(DEP.EVIDENCE_FIELDS) && DEP.EVIDENCE_FIELDS.length
    ? DEP.EVIDENCE_FIELDS : DEFAULT_EVIDENCE_FIELDS
  const EV_ID_FIELDS = Array.isArray(DEP.EV_ID_FIELDS) && DEP.EV_ID_FIELDS.length
    ? DEP.EV_ID_FIELDS : DEFAULT_EV_ID_FIELDS

  function collectGrantEvidence(state, runIdArg) {
    const arg = runIdArg == null ? '' : runIdArg
    const base = { runId: '', status: 'no-records', reason: '', records: { created: [], restored: [], refused: [] }, checks: {}, diffs: [] }
    if (typeof arg !== 'string') return { ...base, status: 'read-failed', reason: 'invalid-run-id:not-string' }
    if (arg !== '' && !/^[0-9a-f]{16,64}$/.test(arg)) return { ...base, status: 'read-failed', reason: 'invalid-run-id:format' }
    const runId = arg || String((state.grant && state.grant.r3 && state.grant.r3.runId) || '')
    base.runId = runId
    if (!/^[0-9a-f]{16,64}$/.test(runId)) return { ...base, reason: 'no-run-id' }
    let raw = ''
    try {
      if (!existsSync(GRANT_SNAPSHOT_LOG)) return { ...base, reason: 'log-missing' }
      raw = readFileSync(GRANT_SNAPSHOT_LOG, 'utf8')
    } catch (e) {
      return { ...base, status: 'read-failed', reason: 'read-error:' + String((e && e.code) || e) }
    }
    if (raw.length > 0 && !raw.endsWith('\n')) return { ...base, status: 'truncated', reason: 'partial-tail' }
    const rows = []
    for (const line of raw.split('\n').filter(Boolean)) {
      let r = null
      try { r = JSON.parse(line) } catch { return { ...base, status: 'read-failed', reason: 'corrupt-line' } }
      if (r && String(r.runId || '') === runId) rows.push(r)
    }
    const created = rows.filter((r) => r.point === 'grant-created')
    const restored = rows.filter((r) => r.point === 'restored')
    const refused = rows.filter((r) => r.point === 'refused')
    const records = { created, restored, refused }
    if (created.length === 0 && restored.length === 0 && refused.length === 0) return { ...base, status: 'no-records', records }
    if (refused.length > 0) return { ...base, status: 'mismatch', records, reason: 'refused-present:' + refused.length }
    if (created.length !== 1 || restored.length !== 1) {
      return { ...base, status: 'truncated', records, reason: `created=${created.length} restored=${restored.length}` }
    }
    const c0 = created[0]
    const r0 = restored[0]
    const diffs = []
    for (const f of EVIDENCE_FIELDS) {
      const a = evPick(c0, f)
      const b = evPick(r0, f)
      if (a === undefined || b === undefined || JSON.stringify(a) !== JSON.stringify(b)) diffs.push({ field: f, created: a, restored: b })
    }
    const idOk = (row) => EV_ID_FIELDS.every((f) => typeof row[f] === 'string' && row[f].length > 0)
    const idEqual = (a, b) => EV_ID_FIELDS.every((f) => a[f] === b[f])
    const checks = {
      sameRunId: c0.runId === r0.runId && c0.runId === runId,
      exactlyOneCreated: created.length === 1,
      exactlyOneRestored: restored.length === 1,
      noRefused: refused.length === 0,
      sameBatch: typeof c0.batch === 'string' && c0.batch.length > 0 && c0.batch === r0.batch,
      identityComplete: idOk(c0) && idOk(r0),
      identityMatch: idOk(c0) && idOk(r0) && idEqual(c0, r0) &&
        c0.instanceId === c0.grantInstanceId && r0.instanceId === r0.grantInstanceId,
      invalidEmpty: Array.isArray(c0.invalid) && c0.invalid.length === 0 &&
        Array.isArray(r0.invalid) && r0.invalid.length === 0,
      failuresZero: typeof c0.failures === 'number' && c0.failures === 0 &&
        typeof r0.failures === 'number' && r0.failures === 0,
      fieldsPresent: EVIDENCE_FIELDS.every((f) => evPick(c0, f) !== undefined && evPick(r0, f) !== undefined),
      fieldsEqual: diffs.length === 0,
      covered: EVIDENCE_FIELDS.length,
    }
    checks.all = Object.entries(checks).every(([k, v]) => (k === 'covered' ? v === EVIDENCE_FIELDS.length : v === true))
    return { ...base, status: checks.all ? 'complete' : 'mismatch', records, checks, diffs }
  }

  return {
    SHELL_VERBS,
    SHELL_DENY_PATTERNS,
    SHELL_GIT_WRITE,
    DENY_TEXT,
    REMEDY,
    classifyFreeShell,
    deny,
    finitePositive,
    shellPolicy,
    evaluateDecision,
    EVIDENCE_FIELDS,
    EV_ID_FIELDS,
    collectGrantEvidence,
  }
}
