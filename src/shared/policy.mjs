/**
 * Token-Saver Policy Engine & Dynamic Role Registry
 *
 * Enforces:
 * 1. Dynamic, user-editable roles (no hardcoded fixed pipeline).
 * 2. Task-complexity-based dynamic role pruning + manual override.
 * 3. Unified task artifact directory & file-first handoffs (minimal chat context).
 * 4. Lead role restricted to routing + acceptance digest (never restates full outputs).
 * 5. Anti-pingpong bounded spec & escalation cap.
 * 6. Shared repo facts ledger (01-facts.md) to prevent repeated full-repo scans.
 */

export const DEFAULT_POLICY_CONFIG = Object.freeze({
  artifactRootDir: '.war-room/tasks',
  maxHandoffChars: 800,
  maxInterBotQuestions: 1,
  contextWarnTokens: 120000,
  contextWarnTurns: 50,
  soulWarnTokens: 2000,
  requireHumanGateByDefault: false,
  leadRoutingOnly: true,
  enforceSharedFacts: true
})

/**
 * Starter roles only — users can freely add, rename, edit, reorder, or delete any role.
 * The War Room graph ALWAYS renders from actual Run/Task execution state, not a fixed list.
 */
export const STARTER_ROLES = Object.freeze([
  {
    id: 'lead',
    name: '负责人',
    kind: 'router',
    agentId: '',
    defaultModel: '',
    defaultEffort: 'medium',
    minComplexity: 'medium',
    description: '只做任务定级路由与最终验收摘要，不复述全文。',
    enabled: true
  },
  {
    id: 'req',
    name: '需求',
    kind: 'specialist',
    agentId: '',
    defaultModel: '',
    defaultEffort: 'medium',
    minComplexity: 'large',
    description: '澄清业务目标、边界条件与验收标准，落盘 roles/req.md。',
    enabled: true
  },
  {
    id: 'arch',
    name: '架构',
    kind: 'specialist',
    agentId: '',
    defaultModel: '',
    defaultEffort: 'high',
    minComplexity: 'large',
    description: '制定技术方案与接口契约，沉淀 01-facts.md，落盘 roles/arch.md。',
    enabled: true
  },
  {
    id: 'dev',
    name: '研发',
    kind: 'executor',
    agentId: '',
    defaultModel: '',
    defaultEffort: 'medium',
    minComplexity: 'small',
    description: '先读 01-facts.md 再定向改码，产出变更清单到 roles/dev.md。',
    enabled: true
  },
  {
    id: 'qa',
    name: '测试',
    kind: 'verifier',
    agentId: '',
    defaultModel: '',
    defaultEffort: 'low',
    minComplexity: 'small',
    description: '执行定向测试与回归验证，记录证据到 roles/qa.md。',
    enabled: true
  },
  {
    id: 'sec',
    name: '安全',
    kind: 'verifier',
    agentId: '',
    defaultModel: '',
    defaultEffort: 'high',
    minComplexity: 'large',
    description: '审计权限、密钥、依赖与敏感路径，落盘 roles/sec.md。',
    enabled: true
  }
])

const COMPLEXITY_RANK = Object.freeze({
  small: 1,
  medium: 2,
  large: 3
})

/**
 * Dynamically select roles based on task complexity, while allowing explicit manual
 * include/exclude overrides from the War Room UI.
 *
 * @param {Array<object>} roles - User's current dynamic role registry
 * @param {'small' | 'medium' | 'large'} complexity
 * @param {{ includeRoleIds?: string[], excludeRoleIds?: string[] }} [overrides]
 */
export function selectRolesForTask(roles, complexity = 'medium', overrides = {}) {
  const rank = COMPLEXITY_RANK[complexity] ?? COMPLEXITY_RANK.medium
  const includeSet = new Set(overrides.includeRoleIds ?? [])
  const excludeSet = new Set(overrides.excludeRoleIds ?? [])

  const selected = []
  const skipped = []

  for (const role of roles) {
    if (!role || role.enabled === false) {
      skipped.push({ ...role, skipReason: 'disabled' })
      continue
    }
    if (excludeSet.has(role.id)) {
      skipped.push({ ...role, skipReason: 'manual_skip' })
      continue
    }
    const roleRank = COMPLEXITY_RANK[role.minComplexity] ?? COMPLEXITY_RANK.medium
    if (includeSet.has(role.id) || roleRank <= rank) {
      selected.push({ ...role })
    } else {
      skipped.push({ ...role, skipReason: `complexity_${complexity}` })
    }
  }

  return { selected, skipped }
}

/**
 * Validate a task spec before dispatching to reduce inter-bot back-and-forth questions.
 *
 * @param {{ objective?: string, scope?: string, acceptance?: string }} input
 */
export function validateDispatchContract(input) {
  const missing = []
  if (!input?.objective?.trim()) missing.push('objective')
  if (!input?.scope?.trim()) missing.push('scope')
  if (!input?.acceptance?.trim()) missing.push('acceptance')
  return {
    ok: missing.length === 0,
    missing
  }
}

/**
 * Build a token-saving, file-first handoff prompt for a worker node.
 * Instead of pasting full upstream chat transcripts, it passes only file pointers,
 * the shared facts rule, bounded assumptions, and (for router roles) digest-only rules.
 *
 * @param {object} params
 * @param {string} params.taskId
 * @param {object} params.role
 * @param {string} params.artifactDir - Relative path e.g. ".war-room/tasks/task-123"
 * @param {string} params.objective
 * @param {string} [params.scope]
 * @param {string} [params.acceptance]
 * @param {string[]} [params.upstreamFiles]
 * @param {object} [params.policy]
 */
export function buildFileFirstSpec(params) {
  const policy = { ...DEFAULT_POLICY_CONFIG, ...(params.policy ?? {}) }
  const dir = params.artifactDir.replace(/\/+$/, '')
  const roleFile = `${dir}/roles/${params.role.id}.md`
  const factsFile = `${dir}/01-facts.md`
  const decisionsFile = `${dir}/02-decisions.md`
  const handoffLogFile = `${dir}/03-handoff-log.md`
  const summaryFile = `${dir}/04-summary.md`

  const upstreamList =
    Array.isArray(params.upstreamFiles) && params.upstreamFiles.length > 0
      ? params.upstreamFiles.map((f) => `- ${f}`).join('\n')
      : `- ${dir}/00-brief.md`

  const rules = [
    `1. 先阅读共享事实账本 \`${factsFile}\` 与已定决策 \`${decisionsFile}\`，禁止重复全仓扫描；若发现新事实，增量补充到 \`${factsFile}\`。`,
    `2. 仅按需读取以下上游产物文件（勿要求粘贴完整聊天历史）：\n${upstreamList}`,
    `3. 遇到非阻塞细节时按显式假设推进并记录到 \`${decisionsFile}\`；跨角色追问上限 ${policy.maxInterBotQuestions} 次，超限直接挂起等待人工一次性裁决。`,
    `4. 将你的详细产出写入 \`${roleFile}\`，并在 \`${handoffLogFile}\` 追加不超过 ${policy.maxHandoffChars} 字的交接摘要（含改动文件路径与验证证据）。`
  ]

  if (params.role.kind === 'router' && policy.leadRoutingOnly) {
    rules.push(
      `5. 【负责人约束】你仅负责任务路由与最终验收摘要：最终结果写入 \`${summaryFile}\`（仅结论、改动文件指针、验证结果与风险项），严禁复述各角色全文。`
    )
  }

  return [
    `# War Room Task Dispatch: ${params.taskId} (${params.role.name})`,
    '',
    `## 目标`,
    params.objective?.trim() || '（待补充）',
    '',
    `## 改动/关注范围`,
    params.scope?.trim() || '按 00-brief.md 与 01-facts.md 约定范围执行',
    '',
    `## 验收标准`,
    params.acceptance?.trim() || '提供可复现的验证命令与结果证据',
    '',
    `## 协作与省 Token 硬约束`,
    ...rules
  ].join('\n')
}

/**
 * Evaluate live usage and bot health against Token-Saver policy thresholds
 * to surface concrete, actionable alerts on the War Room board.
 */
export function buildTokenAlerts({ usage, botHealth = [], policy = DEFAULT_POLICY_CONFIG }) {
  const cfg = { ...DEFAULT_POLICY_CONFIG, ...(policy ?? {}) }
  const alerts = []
  const grandTotal = usage?.overview?.totals?.totalTokens ?? 0

  for (const s of usage?.topSessions ?? []) {
    if (s.totalTokens >= cfg.contextWarnTokens || s.turns >= cfg.contextWarnTurns) {
      alerts.push({
        id: `session:${s.sessionId}`,
        severity: s.turns >= cfg.contextWarnTurns * 2 || s.totalTokens >= cfg.contextWarnTokens * 10 ? 'danger' : 'warn',
        kind: 'bloated_session',
        title: `超长会话膨胀：${s.bot}（${s.workspaceName}）`,
        detail: `单会话已累计 ${s.turns} 轮 / ${(s.totalTokens / 1_000_000).toFixed(2)}M tok（Cache Read ${Math.round(s.cacheReadRatio * 100)}%），建议将结论落盘后轮换新会话。`,
        botId: s.botId || null,
        botName: s.bot,
        workspaceName: s.workspaceName
      })
    }
  }

  for (const b of usage?.byBot ?? []) {
    const share = grandTotal > 0 ? b.totalTokens / grandTotal : 0
    if (share >= 0.35 && /负责人|团队|主管|lead|router/i.test(b.bot) && cfg.leadRoutingOnly) {
      alerts.push({
        id: `lead-share:${b.bot}`,
        severity: 'warn',
        kind: 'lead_heavy',
        title: `负责人占比过高：${b.bot}（占总消耗 ${Math.round(share * 100)}%）`,
        detail: `建议严格收口负责人职责为「只做路由 + 验收摘要」，不要在对话中复述各角色全文，改用 ${cfg.artifactRootDir}/<taskId>/04-summary.md 指针验收。`,
        botId: null,
        botName: b.bot
      })
    }
  }

  for (const bh of botHealth) {
    if (bh.soulWarn) {
      alerts.push({
        id: `soul:${bh.botId}`,
        severity: 'warn',
        kind: 'soul_bloat',
        title: `SOUL.md 偏长：${bh.name} (${bh.botId})`,
        detail: `估算 ${bh.soulEstTokens} tok（阈值 ${cfg.soulWarnTokens} tok），建议将静态细则拆为按需查阅文件，避免每轮重复计费。`,
        botId: bh.botId,
        botName: bh.name
      })
    }
  }

  return alerts.slice(0, 8)
}

/**
 * Generate ready-to-paste Token-Saver SOUL.md snippets reflecting current policy.
 */
export function buildSoulTemplates(policy = DEFAULT_POLICY_CONFIG) {
  const cfg = { ...DEFAULT_POLICY_CONFIG, ...(policy ?? {}) }
  return {
    lead: [
      '## 省 Token 路由与验收协议（War Room）',
      `- 仅负责任务定级（小改动只派 1~2 个核心角色，大需求再展开多角色）与最终验收摘要。`,
      `- 统一使用 \`${cfg.artifactRootDir}/<taskId>/\` 目录做文件交接，严禁在对话中粘贴或复述上游全文。`,
      `- 验收结论写入 \`04-summary.md\`（仅结论、改动文件指针、验证命令结果与风险项，单条交接 ≤ ${cfg.maxHandoffChars} 字）。`,
      `- 单任务跨角色追问超过 ${cfg.maxInterBotQuestions} 次时，立即挂起等待人工一次性拍板并写入 \`02-decisions.md\`。`,
      `- 完成一个任务或会话超过 ${cfg.contextWarnTurns} 轮时，将结论落盘后切换新会话。`
    ].join('\n'),
    worker: [
      '## 省 Token 文件交接与共享事实协议（War Room）',
      `- 启动任务先读 \`${cfg.artifactRootDir}/<taskId>/00-brief.md\`、\`01-facts.md\` 与 \`02-decisions.md\`，禁止重复全仓扫描仓库。`,
      `- 发现新目录结构、接口契约或构建命令时，增量补充到 \`01-facts.md\` 供下游复用。`,
      `- 遇到非阻塞细节按显式假设推进并记入 \`02-decisions.md\`；追问上限 ${cfg.maxInterBotQuestions} 轮，超限直接升级人工裁决。`,
      `- 详细产出写入 \`roles/<role>.md\`，并在 \`03-handoff-log.md\` 追加 ≤ ${cfg.maxHandoffChars} 字摘要与文件路径指针。`
    ].join('\n')
  }
}
