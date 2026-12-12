/**
 * Orca War Room Worker Entry (`trusted-worker`)
 *
 * Phase 1 + Phase 2:
 * - Orca Host API (workspace.list, agents.list, storage.*, statusBar.update, events)
 * - Dynamic Orca CLI discovery (installed agents + orchestration runs/tasks/workers/create/dispatch)
 * - Unified task artifact directory manager (.war-room/tasks/<taskId>/) + human decision ledger
 * - Token-Saver policy engine & dynamic role registry
 * - Incremental multi-provider token usage collector
 */

import { stat, readFile } from 'node:fs/promises'
import path from 'node:path'

import {
  DEFAULT_POLICY_CONFIG,
  STARTER_ROLES,
  selectRolesForTask,
  validateDispatchContract,
  buildFileFirstSpec,
  buildTokenAlerts,
  buildSoulTemplates
} from '../shared/policy.mjs'
import {
  listInstalledAgents,
  fetchOrchestrationState,
  createRun,
  createTask,
  dispatchWorker,
  rotateBotChat,
  openBotSessionCli,
  pauseOrResumeBot,
  sendBotHandoff,
  buildTopologyChangePrompt
} from './orca-cli.mjs'
import {
  initTaskArtifactDir,
  appendHandoffEntry,
  appendDecisionEntry,
  listWorkspaceTasks,
  listTaskArtifacts,
  readArtifactPreview,
  saveArtifactFile,
  populateRepoFacts,
  generateLeadDigest
} from './artifacts.mjs'
import { TokenUsageCollector, isBotWorkspace } from './usage-collector.mjs'

async function safeFileBytes(filePath) {
  try {
    const info = await stat(filePath)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

async function readBotAvatarDataUrl(botPath) {
  if (!botPath) return null
  const candidates = [
    ['avatar.png', 'image/png'],
    ['avatar.jpg', 'image/jpeg'],
    ['avatar.jpeg', 'image/jpeg'],
    ['avatar.webp', 'image/webp'],
    ['avatar.svg', 'image/svg+xml']
  ]
  for (const [file, mime] of candidates) {
    const full = path.join(botPath, file)
    try {
      const info = await stat(full)
      if (info.isFile() && info.size > 0 && info.size <= 131072) {
        const buf = await readFile(full)
        return `data:${mime};base64,${buf.toString('base64')}`
      }
    } catch {
      // ignore missing avatar file
    }
  }
  return null
}

export function extractTaskDependencies(task) {
  const depSet = new Set()
  const arrayFields = [
    task?.dependsOn,
    task?.depends_on,
    task?.dependsOnTaskIds,
    task?.depends_on_task_ids,
    task?.dependencyIds,
    task?.dependency_ids,
    task?.dependencies,
    task?.deps,
    task?.blockedBy,
    task?.blocked_by,
    task?.blockedByTaskIds,
    task?.blocked_by_task_ids,
    task?.upstreamTaskIds,
    task?.upstream_task_ids,
    task?.prerequisites,
    task?.requires,
    task?.afterTaskIds,
    task?.after_task_ids,
    task?.metadata?.dependsOn,
    task?.metadata?.depends_on
  ]
  for (const arr of arrayFields) {
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      const id =
        typeof item === 'string'
          ? item
          : item?.taskId ??
            item?.task_id ??
            item?.id ??
            item?.dependsOnTaskId ??
            item?.depends_on_task_id ??
            item?.from ??
            item?.source
      if (id) depSet.add(String(id))
    }
  }
  const parentTaskId =
    task?.parentTaskId ??
    task?.parent_task_id ??
    task?.parentId ??
    task?.parent_id ??
    task?.parent ??
    task?.metadata?.parentTaskId ??
    task?.metadata?.parent_task_id ??
    null
  return {
    dependsOn: Array.from(depSet),
    parentTaskId: parentTaskId ? String(parentTaskId) : null
  }
}

export function isTeamGroupWorkspace(botId, name, soulBytes = 0) {
  const id = String(botId ?? '')
  const label = String(name ?? '')
  if (id === 'group-bot' || /^group[-_]/i.test(id)) return true
  if (soulBytes === 0 && /团队|小组|team|group/i.test(label)) return true
  return false
}

async function readTeamMemberBotIds(botPath) {
  if (!botPath) return []
  for (const file of ['group.json', 'team.json', 'config.json', 'bot.json']) {
    try {
      const raw = await readFile(path.join(botPath, file), 'utf8')
      const parsed = JSON.parse(raw)
      const list = parsed?.members ?? parsed?.memberBotIds ?? parsed?.bots ?? parsed?.participants
      if (Array.isArray(list) && list.length > 0) {
        return list
          .map((item) => (typeof item === 'string' ? item : item?.botId ?? item?.id ?? item?.name))
          .filter(Boolean)
          .map(String)
      }
    } catch {
      // ignore missing or non-JSON config
    }
  }
  return []
}

const BOT_STATIC_AUDIT_TTL_MS = 60000
const botStaticAuditCache = new Map()

async function auditBotWorkspace(bot, policy, { force = false } = {}) {
  const botPath = String(bot.path ?? '')
  const botId = botPath ? path.basename(botPath) : String(bot.id ?? 'bot')
  const name = bot.displayName ?? bot.name ?? botId

  let staticAudit = null
  if (botPath) {
    const cached = botStaticAuditCache.get(botPath)
    if (!force && cached && Date.now() - cached.at < BOT_STATIC_AUDIT_TTL_MS) {
      staticAudit = cached.data
    } else {
      const [soulBytes, memoryBytes, avatarDataUrl] = await Promise.all([
        safeFileBytes(path.join(botPath, 'SOUL.md')),
        safeFileBytes(path.join(botPath, 'MEMORY.md')),
        readBotAvatarDataUrl(botPath)
      ])
      const isTeamGroup = isTeamGroupWorkspace(botId, name, soulBytes)
      const memberBotIds = isTeamGroup ? await readTeamMemberBotIds(botPath) : []
      staticAudit = { soulBytes, memoryBytes, avatarDataUrl, isTeamGroup, memberBotIds }
      botStaticAuditCache.set(botPath, { at: Date.now(), data: staticAudit })
    }
  } else {
    const isTeamGroup = isTeamGroupWorkspace(botId, name, 0)
    staticAudit = { soulBytes: 0, memoryBytes: 0, avatarDataUrl: null, isTeamGroup, memberBotIds: [] }
  }

  const { soulBytes, memoryBytes, avatarDataUrl, isTeamGroup, memberBotIds } = staticAudit
  const soulEstTokens = Math.round(soulBytes / 3)
  const memoryEstTokens = Math.round(memoryBytes / 3)
  const soulWarnThreshold = Number(policy?.soulWarnTokens ?? 2000)

  return {
    botId,
    workspaceId: bot.workspaceId ?? bot.id ?? botId,
    name,
    path: botPath,
    avatarDataUrl,
    isTeamGroup,
    memberBotIds,
    state: bot.status?.state ?? 'inactive',
    unread: Boolean(bot.status?.unread),
    lastActivityAt: bot.status?.lastActivityAt ?? null,
    latestWorkTitle: null,
    latestWorkAt: null,
    todayTokens: 0,
    latestModel: null,
    soulBytes,
    soulEstTokens,
    soulWarn: !isTeamGroup && soulEstTokens > soulWarnThreshold,
    memoryBytes,
    memoryEstTokens,
    memoryWarn: !isTeamGroup && memoryEstTokens > 4000
  }
}

function inferRoleFromBot(bot) {
  const botPath = String(bot.path ?? '')
  const botId = botPath ? path.basename(botPath) : String(bot.id ?? 'bot')
  const name = bot.displayName ?? bot.name ?? botId
  let kind = 'specialist'
  let minComplexity = 'large'
  if (/负责人|团队|主管|组长|lead|router/i.test(name)) {
    kind = 'router'
    minComplexity = 'medium'
  } else if (/研发|开发|coder|dev/i.test(name)) {
    kind = 'executor'
    minComplexity = 'small'
  } else if (/测试|qa/i.test(name)) {
    kind = 'verifier'
    minComplexity = 'small'
  } else if (/安全|审计|sec/i.test(name)) {
    kind = 'verifier'
    minComplexity = 'large'
  }
  return {
    id: botId,
    name,
    kind,
    agentId: '',
    defaultModel: '',
    defaultEffort: kind === 'verifier' && minComplexity === 'small' ? 'low' : 'medium',
    minComplexity,
    botPath,
    description: `同步自本机 Orca Bot (${botId})`,
    enabled: true
  }
}

const STORAGE_KEYS = Object.freeze({
  ROLES: 'warroom.roles',
  POLICY: 'warroom.policy',
  OVERRIDES: 'warroom.nodeOverrides',
  USAGE_CACHE: 'warroom.usageCache',
  TOPOLOGY: 'warroom.topology'
})

const DEFAULT_TOPOLOGY = Object.freeze({
  customNodes: [],
  hiddenBotIds: [],
  customEdges: [],
  removedEdges: [],
  positions: {},
  pausedBots: {},
  pendingChanges: []
})

const usageCollector = new TokenUsageCollector()

/** @type {Array<() => void>} */
let cleanupFns = []

/**
 * @param {import('orca/worker').OrcaWorkerApi} orca
 */
export default async function activate(orca) {
  const safeHostCall = async (method, params = {}) => {
    try {
      return await orca.host.call(method, params)
    } catch (err) {
      return { __error: err?.message || String(err) }
    }
  }

  const readJson = async (key, fallback) => {
    const res = await safeHostCall('storage.get', { key })
    if (res?.__error || res?.value == null) return fallback
    return res.value
  }

  const writeJson = async (key, value) => {
    await safeHostCall('storage.set', { key, value })
  }

  const getRoles = async () => {
    const saved = await readJson(STORAGE_KEYS.ROLES, null)
    return Array.isArray(saved) && saved.length > 0 ? saved : [...STARTER_ROLES]
  }

  const getPolicy = async () => {
    const saved = await readJson(STORAGE_KEYS.POLICY, null)
    return { ...DEFAULT_POLICY_CONFIG, ...(saved ?? {}) }
  }

  const getOverrides = async () => {
    const saved = await readJson(STORAGE_KEYS.OVERRIDES, null)
    return saved && typeof saved === 'object' ? saved : {}
  }

  const getTopology = async () => {
    const saved = await readJson(STORAGE_KEYS.TOPOLOGY, null)
    return {
      ...DEFAULT_TOPOLOGY,
      ...(saved && typeof saved === 'object' ? saved : {})
    }
  }

  const SNAPSHOT_TTL_MS = 2500
  const INSTALLED_AGENTS_TTL_MS = 60000
  const ORCH_TTL_MS = 15000
  let cachedInstalledAgents = null
  let cachedInstalledAgentsAt = 0
  let inFlightInstalledAgents = null
  let cachedOrchRes = null
  let cachedOrchAt = 0
  let inFlightOrch = null
  let inFlightUsage = new Map()
  let cachedUsage = null
  let lastSnapshot = null
  let lastSnapshotAt = 0
  let lastSnapshotKey = null
  let lastSessionContext = null
  const inFlightSnapshots = new Map()

  const invalidateCaches = ({ snapshot = true, orch = false, staticAudit = false } = {}) => {
    if (snapshot) {
      lastSnapshotAt = 0
      lastSnapshotKey = null
    }
    if (orch) {
      cachedOrchAt = 0
    }
    if (staticAudit) {
      botStaticAuditCache.clear()
    }
  }

  const getInstalledAgentsCached = async (force = false) => {
    if (!force && cachedInstalledAgents && Date.now() - cachedInstalledAgentsAt < INSTALLED_AGENTS_TTL_MS) {
      return cachedInstalledAgents
    }
    if (!force && inFlightInstalledAgents) return inFlightInstalledAgents
    const p = listInstalledAgents({ timeoutMs: 4000 })
      .then((res) => {
        if (res.ok || !cachedInstalledAgents) {
          cachedInstalledAgents = res
          cachedInstalledAgentsAt = Date.now()
        }
        return cachedInstalledAgents
      })
      .finally(() => {
        inFlightInstalledAgents = null
      })
    inFlightInstalledAgents = p
    return p
  }

  const getOrchestrationCached = async (force = false) => {
    if (!force && cachedOrchRes && Date.now() - cachedOrchAt < ORCH_TTL_MS) {
      return cachedOrchRes
    }
    if (!force && inFlightOrch) return inFlightOrch
    const p = fetchOrchestrationState({ timeoutMs: 4000 })
      .then((res) => {
        if (res.ok || !cachedOrchRes) {
          cachedOrchRes = res
          cachedOrchAt = Date.now()
        }
        return cachedOrchRes
      })
      .finally(() => {
        inFlightOrch = null
      })
    inFlightOrch = p
    return p
  }

  const normalizeOrchestrationRuns = (orchRes, overrides, policy) => {
    const runs = (orchRes?.runs ?? []).map((run) => {
      const workerByTask = new Map(
        (run.workers ?? []).map((w) => [String(w.taskId ?? w.id), w])
      )
      const edgeDepsByTo = new Map()
      for (const e of run.edges ?? []) {
        const from =
          e?.from ??
          e?.source ??
          e?.fromTaskId ??
          e?.from_task_id ??
          e?.dependsOnTaskId ??
          e?.depends_on_task_id
        const to = e?.to ?? e?.target ?? e?.toTaskId ?? e?.to_task_id ?? e?.taskId ?? e?.task_id
        if (from && to && String(from) !== String(to)) {
          if (!edgeDepsByTo.has(String(to))) edgeDepsByTo.set(String(to), new Set())
          edgeDepsByTo.get(String(to)).add(String(from))
        }
      }

      const nodes = (run.tasks ?? []).map((task) => {
        const taskId = String(task.id ?? task.taskId ?? '')
        const worker = workerByTask.get(taskId)
        const override = overrides[`${run.id}:${taskId}`] ?? {}
        const rawStatus = String(worker?.status ?? task.status ?? 'pending').toLowerCase()
        const { dependsOn: taskDeps, parentTaskId } = extractTaskDependencies(task)
        const mergedDeps = new Set(taskDeps)
        for (const extraDep of edgeDepsByTo.get(taskId) ?? []) {
          mergedDeps.add(extraDep)
        }
        const dependsOn = Array.from(mergedDeps)

        let state = 'pending'
        if (override.skipped) state = 'skipped'
        else if (rawStatus === 'blocked' || rawStatus === 'waiting') state = 'blocked'
        else if (rawStatus === 'running' || rawStatus === 'in_progress' || rawStatus === 'dispatched') state = 'running'
        else if (rawStatus === 'ready' || rawStatus === 'queued') state = 'ready'
        else if (rawStatus === 'completed' || rawStatus === 'succeeded' || rawStatus === 'done') state = 'done'

        const workSummary = String(
          worker?.summary ??
            worker?.statusText ??
            task.summary ??
            task.description ??
            task.spec ??
            ''
        ).trim()

        return {
          taskId,
          title: String(task.title ?? task.spec?.slice(0, 48) ?? taskId),
          spec: String(task.spec ?? ''),
          workSummary,
          assignee: task.botName ?? task.assignee ?? worker?.botName ?? worker?.title ?? null,
          waitingReason: worker?.waitingReason ?? task.waitingReason ?? task.blockedReason ?? null,
          roleId: task.roleId ?? override.roleId ?? null,
          agentId: override.agentId ?? worker?.agent ?? task.agent ?? null,
          model: override.model ?? worker?.model ?? null,
          effort: override.effort ?? worker?.effort ?? null,
          dependsOn,
          parentTaskId,
          state,
          humanGate: Boolean(override.humanGate ?? policy.requireHumanGateByDefault),
          skipped: Boolean(override.skipped)
        }
      })

      const readyNodes = nodes.filter((n) => n.state === 'ready' && !n.skipped)
      const nextNode = readyNodes[0] ?? nodes.find((n) => n.state === 'pending' && !n.skipped) ?? null

      return {
        id: run.id,
        objective: run.objective,
        status: run.status,
        nodes,
        nextNodeId: nextNode?.taskId ?? null,
        nextNodeTitle: nextNode?.title ?? null
      }
    })

    const readyTasks = runs.flatMap((r) =>
      r.nodes
        .filter((n) => n.state === 'ready')
        .map((n) => ({ runId: r.id, runObjective: r.objective, ...n }))
    )

    return { runs, readyTasks }
  }

  const buildSnapshotInner = async ({ window = 'today', forceUsage = false, mode = 'core', prefetchedUsage = null } = {}) => {
    const isFull = mode === 'full' || forceUsage
    const [workspacesRes, sessionsRes, installedRes, orchRes, roles, policy, overrides, topology] = await Promise.all([
      safeHostCall('workspace.list', { includeStatus: true }),
      safeHostCall('agent.listSessions', { limit: 200 }),
      isFull
        ? getInstalledAgentsCached(forceUsage)
        : Promise.resolve(cachedInstalledAgents ?? { ok: false, agents: [], lazy: true }),
      isFull
        ? getOrchestrationCached(forceUsage)
        : Promise.resolve(cachedOrchRes ?? { ok: false, runs: [], lazy: true }),
      getRoles(),
      getPolicy(),
      getOverrides(),
      getTopology()
    ])

    const workspaces = Array.isArray(workspacesRes?.workspaces)
      ? workspacesRes.workspaces
      : Array.isArray(workspacesRes)
        ? workspacesRes
        : []

    const discoveredBots = workspaces.filter(isBotWorkspace)
    const nonBotWorkspaces = workspaces
      .filter((w) => !isBotWorkspace(w))
      .sort((a, b) => {
        const aActive = a.status?.state && a.status.state !== 'inactive' ? 1 : 0
        const bActive = b.status?.state && b.status.state !== 'inactive' ? 1 : 0
        if (bActive !== aActive) return bActive - aActive
        const aUnread = a.status?.unread ? 1 : 0
        const bUnread = b.status?.unread ? 1 : 0
        if (bUnread !== aUnread) return bUnread - aUnread
        return (b.status?.lastActivityAt ?? 0) - (a.status?.lastActivityAt ?? 0)
      })

    const workspacesToPoll = [...discoveredBots, ...nonBotWorkspaces.slice(0, 15)]

    const [agentSnapshots, botHealth] = await Promise.all([
      Promise.all(
        workspacesToPoll.map(async (ws) => {
          const wsId = ws.workspaceId ?? ws.id
          if (!wsId) return { workspace: ws, agents: [] }
          const res = await safeHostCall('agents.list', { workspaceId: wsId })
          const list = Array.isArray(res?.agents) ? res.agents : Array.isArray(res) ? res : []
          return { workspace: ws, agents: list }
        })
      ),
      Promise.all(discoveredBots.map((bot) => auditBotWorkspace(bot, policy, { force: forceUsage })))
    ])

    const wsById = new Map(workspaces.map((w) => [w.workspaceId ?? w.id, w]))
    const sessionToWorkspaceId = {}
    const sessionToBot = {}

    const latestSessionByWsId = new Map()
    const hostSessionsByWsId = new Map()
    const hostSessions = Array.isArray(sessionsRes?.sessions) ? sessionsRes.sessions : []
    for (const s of hostSessions) {
      if (!s?.sessionId) continue
      if (s.workspaceId) {
        sessionToWorkspaceId[s.sessionId] = s.workspaceId
        const ws = wsById.get(s.workspaceId)
        if (ws && isBotWorkspace(ws)) {
          sessionToBot[s.sessionId] = ws.displayName ?? ws.name ?? path.basename(ws.path)
        }
        const sTs = Number(new Date(s.updatedAt ?? s.createdAt ?? 0).getTime()) || 0
        const sStatus = String(s.status ?? s.state ?? (s.running ? 'running' : 'idle')).toLowerCase()
        const sReason = String(s.error ?? s.waitingReason ?? s.blockedReason ?? s.stopReason ?? s.message ?? '').trim()
        const item = {
          sessionId: String(s.sessionId),
          title: String(s.title ?? '').trim(),
          ts: sTs,
          running: Boolean(s.running),
          unread: Boolean(s.unread ?? s.hasUnread),
          terminalId: s.terminalId ?? null,
          status: sStatus,
          reason: sReason || null,
          agentKind: s.agent ?? s.agentKind ?? null,
          model: s.model ?? null
        }
        if (!hostSessionsByWsId.has(s.workspaceId)) hostSessionsByWsId.set(s.workspaceId, [])
        hostSessionsByWsId.get(s.workspaceId).push(item)
        const prev = latestSessionByWsId.get(s.workspaceId)
        if (!prev || sTs >= prev.ts) {
          latestSessionByWsId.set(s.workspaceId, item)
        }
      }
    }

    const QUOTA_EXHAUSTED_RE =
      /(hit your.*limit|rate[\s_-]?limit|quota|usage[\s_-]?limit|token[\s_-]?limit|credit balance|insufficient_quota|too many requests|\b429\b|exhausted|exceeded|limit resets|you'?ve reached.*limit|out of.*(token|quota|limit|usage)|额度|配额|耗尽|用完|上限|限流)/i
    const normalizeAgentKey = (raw) => {
      const s = String(raw ?? '').toLowerCase().trim()
      if (!s) return ''
      if (s.includes('claude')) return 'claude'
      if (s.includes('codex') || s.includes('openai')) return 'codex'
      if (s.includes('gemini') || s.includes('google')) return 'gemini'
      if (s.includes('opencode')) return 'opencode'
      if (s.includes('antigravity') || s === 'agy') return 'antigravity'
      return s
    }
    const inferAgentFromModel = (model) => {
      const m = String(model ?? '').toLowerCase()
      if (!m) return ''
      if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku')) return 'claude'
      if (m.includes('codex') || m.includes('gpt-') || /^o[134](-|$)/.test(m)) return 'codex'
      if (m.includes('gemini')) return 'gemini'
      return ''
    }
    const isBlockedState = (st) =>
      [
        'blocked',
        'waiting',
        'needs_input',
        'needs_decision',
        'paused',
        'suspended',
        'rate_limited',
        'quota_exceeded',
        'limit_reached',
        'exhausted',
        'error',
        'failed'
      ].includes(String(st ?? '').toLowerCase())
    const isQuotaPaused = (st, reasonText = '') => {
      const lower = String(st ?? '').toLowerCase()
      if (['rate_limited', 'quota_exceeded', 'limit_reached', 'exhausted'].includes(lower)) return true
      return (isBlockedState(lower) || lower === 'paused') && QUOTA_EXHAUSTED_RE.test(String(reasonText ?? ''))
    }

    const waitingOnMe = []
    const runningAgents = []
    const activeTaskByWsId = new Map()
    const liveAgentsByWsId = new Map()

    for (const { workspace, agents } of agentSnapshots) {
      for (const ag of agents) {
        const status = String(ag.status ?? 'idle').toLowerCase()
        const reasonText = String(
          ag.waitingReason ??
            ag.blockedReason ??
            ag.error ??
            ag.message ??
            ag.statusText ??
            workspace.status?.reason ??
            workspace.status?.message ??
            ''
        ).trim()
        const quotaExhausted = isQuotaPaused(status, reasonText)
        const blocked = isBlockedState(status) || quotaExhausted
        const blockReason = quotaExhausted
          ? 'Token 耗尽暂停'
          : status === 'paused' || status === 'suspended'
            ? '已暂停阻塞'
            : '需要决策 / 拍板'
        const entry = {
          workspaceId: workspace.workspaceId ?? workspace.id,
          workspaceName: workspace.displayName ?? workspace.name ?? workspace.branch ?? 'Workspace',
          workspacePath: workspace.path ?? null,
          branch: workspace.branch ?? null,
          terminalId: ag.terminalId ?? null,
          title: ag.title ?? ag.name ?? ag.agentKind ?? 'Agent',
          agentKind: ag.agentKind ?? ag.agent ?? 'unknown',
          model: ag.model ?? ag.session?.model ?? null,
          status,
          reason: reasonText || null,
          isQuotaExhausted: quotaExhausted,
          blockReason: blocked ? blockReason : null,
          sessionId: ag.sessionId ?? ag.session?.id ?? null,
          dispatchedTask: ag.dispatchedTask ?? null
        }
        if (entry.workspaceId) {
          if (!liveAgentsByWsId.has(entry.workspaceId)) liveAgentsByWsId.set(entry.workspaceId, [])
          liveAgentsByWsId.get(entry.workspaceId).push(entry)
        }
        if (entry.workspaceId && (entry.dispatchedTask || (entry.title && entry.title !== 'Agent'))) {
          activeTaskByWsId.set(entry.workspaceId, {
            text: String(entry.dispatchedTask || entry.title),
            status,
            model: entry.model
          })
        }
        if (entry.sessionId) {
          if (isBotWorkspace(workspace)) {
            sessionToBot[entry.sessionId] = entry.workspaceName
          } else if (entry.title && entry.title !== 'Agent') {
            sessionToBot[entry.sessionId] = entry.title
          }
          if (entry.workspaceId) {
            sessionToWorkspaceId[entry.sessionId] = entry.workspaceId
          }
        }
        if (blocked) {
          waitingOnMe.push(entry)
        } else if (status === 'running' || status === 'working' || status === 'generating') {
          runningAgents.push(entry)
        }
      }
    }

    const unreadItems = workspaces
      .filter((w) => Boolean(w.status?.unread))
      .map((w) => {
        const wsId = w.workspaceId ?? w.id
        const isBot = isBotWorkspace(w)
        const liveAgents = liveAgentsByWsId.get(wsId) ?? []
        const primaryAgent =
          liveAgents.find((a) => isBlockedState(a.status) && a.terminalId) ??
          liveAgents.find((a) => a.terminalId) ??
          null
        return {
          workspaceId: wsId,
          botId: isBot && w.path ? path.basename(String(w.path)) : null,
          terminalId: primaryAgent?.terminalId ?? null,
          name: w.displayName ?? w.name ?? 'Workspace',
          project: w.project ?? null,
          path: w.path ?? null,
          isBot,
          isBlocked: isBlockedState(w.status?.state) || liveAgents.some((a) => isBlockedState(a.status)),
          state: w.status?.state ?? 'inactive',
          lastActivityAt: w.status?.lastActivityAt ?? null
        }
      })
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))

    const { runs, readyTasks } = normalizeOrchestrationRuns(orchRes, overrides, policy)

    const botTeamMap = {}
    const teamEntries = botHealth.filter((b) => b.isTeamGroup)
    const individualBotEntries = botHealth.filter((b) => !b.isTeamGroup)
    const assignedBotIds = new Set()
    for (const team of teamEntries) {
      const explicit = new Set((team.memberBotIds ?? []).map((x) => String(x).toLowerCase()))
      const stem = String(team.name ?? '').replace(/团队|小组|team|group/gi, '').trim()
      const shortPrefix = stem.length >= 2 ? stem.slice(0, 2) : stem
      const isEngineeringTeam = /软件|工程|研发|开发|eng|dev/i.test(team.name)
      for (const b of individualBotEntries) {
        if (assignedBotIds.has(b.botId)) continue
        const matched =
          explicit.size > 0
            ? explicit.has(b.botId.toLowerCase()) || explicit.has(b.name.toLowerCase())
            : (stem && b.name.includes(stem)) ||
              (shortPrefix && b.name.startsWith(shortPrefix)) ||
              (isEngineeringTeam && /软件|需求|架构|研发|开发|测试|安全工程|负责人/i.test(b.name))
        if (matched) {
          assignedBotIds.add(b.botId)
          botTeamMap[b.botId] = team.name
          botTeamMap[b.name] = team.name
        }
      }
    }

    lastSessionContext = {
      workspaces,
      sessionToBot,
      sessionToWorkspaceId,
      botTeamMap
    }

    const USAGE_STALE_MS = 30000
    let usage = prefetchedUsage ?? (cachedUsage && cachedUsage.window === window ? cachedUsage : null) ?? (await readJson(STORAGE_KEYS.USAGE_CACHE, null))
    const usageAgeMs = usage?.updatedAt ? Date.now() - Date.parse(usage.updatedAt) : Infinity
    const hasEnhancedUsage = Boolean(
      usage &&
        Array.isArray(usage.byAgent) &&
        usage.timeSeries?.['1d'] &&
        (usage.byAgent.length === 0 || Object.prototype.hasOwnProperty.call(usage.byAgent[0], 'remainingPercent5h'))
    )
    const usageNeedsRefresh =
      forceUsage || !usage || !hasEnhancedUsage || usage.window !== window || usageAgeMs > USAGE_STALE_MS
    if (isFull && usageNeedsRefresh) {
      usage = await usageCollector.collect({
        installedAgents: installedRes.agents,
        workspaces,
        sessionToBot,
        sessionToWorkspaceId,
        botTeamMap,
        window
      })
      cachedUsage = usage
      await writeJson(STORAGE_KEYS.USAGE_CACHE, usage)
    } else if (usage) {
      cachedUsage = usage
    }

    // Enrich botHealth with live work content, per-session details, models, and unfinished status
    const usageByBotName = new Map((usage?.byBot ?? []).map((b) => [b.bot, b]))
    const usageSessions = Array.isArray(usage?.allSessions)
      ? usage.allSessions
      : Array.isArray(usage?.topSessions)
        ? usage.topSessions
        : []
    const usageSessionById = new Map(usageSessions.map((s) => [String(s.sessionId), s]))

    const isUnfinishedState = (st) =>
      ['running', 'working', 'generating', 'blocked', 'waiting', 'needs_input'].includes(
        String(st ?? '').toLowerCase()
      )

    for (const bh of botHealth) {
      const active = activeTaskByWsId.get(bh.workspaceId)
      const latestSess = latestSessionByWsId.get(bh.workspaceId)
      const u = usageByBotName.get(bh.name)
      if (active?.status && active.status !== 'idle') bh.state = active.status
      if (u) {
        bh.todayTokens = u.totalTokens ?? 0
        bh.latestModel = u.models?.[0]?.model ?? null
      }

      const mergedMap = new Map()
      const upsertSession = (sid, patch) => {
        const key = String(sid)
        const prev = mergedMap.get(key) ?? {
          sessionId: key,
          title: '',
          model: null,
          agentKind: null,
          terminalId: null,
          unread: false,
          status: 'idle',
          running: false,
          totalTokens: 0,
          turns: 0,
          updatedAt: 0
        }
        mergedMap.set(key, {
          ...prev,
          ...patch,
          title: patch.title || prev.title,
          model: patch.model || prev.model,
          agentKind: patch.agentKind || prev.agentKind,
          terminalId: patch.terminalId || prev.terminalId || null,
          unread: Boolean(patch.unread || prev.unread),
          running: Boolean(patch.running || prev.running),
          quotaBlocked: Boolean(patch.quotaBlocked || prev.quotaBlocked),
          quotaErrorMessage: patch.quotaErrorMessage || prev.quotaErrorMessage || null,
          status:
            isBlockedState(patch.status) || isUnfinishedState(patch.status)
              ? patch.status
              : prev.status,
          totalTokens: Math.max(Number(patch.totalTokens) || 0, Number(prev.totalTokens) || 0),
          turns: Math.max(Number(patch.turns) || 0, Number(prev.turns) || 0),
          updatedAt: Math.max(Number(patch.updatedAt) || 0, Number(prev.updatedAt) || 0)
        })
      }

      for (const hs of hostSessionsByWsId.get(bh.workspaceId) ?? []) {
        const us = usageSessionById.get(hs.sessionId)
        const hsQuotaErr = isQuotaPaused(hs.status, hs.reason) || Boolean(us?.quotaBlocked)
        upsertSession(hs.sessionId, {
          title: hs.title,
          model: hs.model || us?.model || null,
          agentKind: hs.agentKind || us?.agentId || null,
          terminalId: hs.terminalId || null,
          unread: Boolean(hs.unread),
          status: hsQuotaErr ? 'quota_exceeded' : hs.running ? 'running' : hs.status || 'idle',
          running: hs.running,
          quotaBlocked: hsQuotaErr,
          quotaErrorMessage: hs.reason || us?.quotaErrorMessage || null,
          totalTokens: us?.totalTokens ?? 0,
          turns: us?.turns ?? 0,
          updatedAt: hs.ts
        })
      }

      for (const ag of liveAgentsByWsId.get(bh.workspaceId) ?? []) {
        const sid = ag.sessionId || `live-${ag.terminalId || ag.title}`
        const us = ag.sessionId ? usageSessionById.get(String(ag.sessionId)) : null
        upsertSession(sid, {
          title: ag.dispatchedTask || (ag.title !== 'Agent' ? ag.title : ''),
          model: ag.model || us?.model || null,
          agentKind: ag.agentKind || us?.agentId || null,
          terminalId: ag.terminalId || null,
          status: ag.status,
          running: ['running', 'working', 'generating'].includes(ag.status),
          quotaBlocked: Boolean(ag.isQuotaExhausted),
          quotaErrorMessage: ag.reason || us?.quotaErrorMessage || null,
          totalTokens: us?.totalTokens ?? 0,
          turns: us?.turns ?? 0,
          updatedAt: Date.now()
        })
      }

      for (const us of usageSessions) {
        if (us.botId === bh.botId || us.bot === bh.name) {
          const uTs = us.latestTs ? Number(new Date(us.latestTs).getTime()) || 0 : 0
          upsertSession(us.sessionId, {
            model: us.model || null,
            agentKind: us.agentId || null,
            status: us.quotaBlocked ? 'quota_exceeded' : undefined,
            quotaBlocked: Boolean(us.quotaBlocked),
            quotaErrorMessage: us.quotaErrorMessage || null,
            totalTokens: us.totalTokens ?? 0,
            turns: us.turns ?? 0,
            updatedAt: uTs
          })
        }
      }

      const sessions = Array.from(mergedMap.values())
        .sort((a, b) => {
          const aAct = isUnfinishedState(a.status) || a.running ? 1 : 0
          const bAct = isUnfinishedState(b.status) || b.running ? 1 : 0
          if (bAct !== aAct) return bAct - aAct
          if ((b.updatedAt || 0) !== (a.updatedAt || 0)) return (b.updatedAt || 0) - (a.updatedAt || 0)
          return (b.totalTokens || 0) - (a.totalTokens || 0)
        })
        .slice(0, 12)

      const liveAgents = liveAgentsByWsId.get(bh.workspaceId) ?? []
      const blockedAgent = liveAgents.find((a) => isBlockedState(a.status) || a.isQuotaExhausted) ?? null
      const primaryAgent =
        (blockedAgent?.terminalId ? blockedAgent : null) ??
        liveAgents.find((a) => ['running', 'working', 'generating'].includes(a.status) && a.terminalId) ??
        liveAgents.find((a) => a.terminalId) ??
        null
      const activeSession = sessions.find((s) => s.running || isUnfinishedState(s.status)) ?? null
      const mostRecentSession = sessions
        .slice()
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] ?? null
      if (bh.unread && mostRecentSession && !sessions.some((s) => s.unread)) {
        mostRecentSession.unread = true
      }
      bh.sessions = sessions
      bh.activeSessionCount = sessions.filter((s) => s.running || isUnfinishedState(s.status)).length
      bh.primaryTerminalId = primaryAgent?.terminalId ?? null
      bh.latestWorkTitle = active?.text || activeSession?.title || mostRecentSession?.title || latestSess?.title || sessions[0]?.title || null
      bh.currentTaskSummary = bh.latestWorkTitle
      bh.latestWorkAt = activeSession?.updatedAt || mostRecentSession?.updatedAt || latestSess?.ts || sessions[0]?.updatedAt || bh.lastActivityAt || null
      bh.latestModel = active?.model || activeSession?.model || mostRecentSession?.model || bh.latestModel || sessions[0]?.model || null

      const botAgentId = activeSession?.agentKind || liveAgents[0]?.agentKind || mostRecentSession?.agentKind || sessions[0]?.agentKind || null
      const normBotAgent = normalizeAgentKey(botAgentId) || inferAgentFromModel(bh.latestModel)
      const matchedAgentUsage = (usage?.byAgent ?? []).find(
        (ag) =>
          (normBotAgent && normalizeAgentKey(ag.agentId) === normBotAgent) ||
          (botAgentId && ag.agentId === botAgentId) ||
          (bh.latestModel && [...(ag.models ?? []), ...(ag.models7d ?? [])].some((m) => m.model === bh.latestModel))
      )
      const planExhausted = Boolean(
        matchedAgentUsage &&
          (matchedAgentUsage.remainingPercent5h === 0 || matchedAgentUsage.remainingPercent7d === 0)
      )
      const recentlyActive = Boolean(bh.latestWorkAt && Date.now() - bh.latestWorkAt < 2 * 3600 * 1000)
      const hasActiveOrPausedWork =
        isUnfinishedState(bh.state) ||
        bh.activeSessionCount > 0 ||
        Boolean(bh.unread) ||
        recentlyActive ||
        String(bh.state ?? '').toLowerCase() === 'paused' ||
        Boolean(topology?.pausedBots?.[bh.botId])
      const wsRaw = wsById.get(bh.workspaceId)
      const wsReason = String(wsRaw?.status?.reason ?? wsRaw?.status?.message ?? '').trim()
      // Only treat the Bot's MOST RECENT session as quota-blocked, never stale historical sessions
      const sessionQuotaBlocked = Boolean(
        mostRecentSession?.quotaBlocked ||
          (latestSess && isQuotaPaused(latestSess.status, latestSess.reason))
      )
      const quotaExhausted =
        Boolean(blockedAgent?.isQuotaExhausted) ||
        isQuotaPaused(bh.state, wsReason) ||
        sessionQuotaBlocked ||
        (planExhausted && hasActiveOrPausedWork)

      bh.isQuotaExhausted = quotaExhausted
      bh.isBlocked =
        quotaExhausted ||
        isBlockedState(bh.state) ||
        Boolean(blockedAgent) ||
        Boolean(mostRecentSession && isBlockedState(mostRecentSession.status))
      bh.blockReason = quotaExhausted
        ? 'Token 耗尽暂停'
        : blockedAgent?.blockReason ||
          (String(bh.state ?? '').toLowerCase() === 'paused' ? '已暂停阻塞' : bh.isBlocked ? '需要决策 / 拍板' : null)
      if (bh.isBlocked && !isBlockedState(bh.state)) {
        bh.state = quotaExhausted ? 'quota_exceeded' : blockedAgent?.status || 'blocked'
      }
      const isRunningStatus = (st) =>
        ['running', 'working', 'generating', 'in_progress', 'dispatched'].includes(
          String(st ?? '').toLowerCase()
        )
      bh.isRunning =
        !bh.isBlocked &&
        (isRunningStatus(bh.state) ||
          liveAgents.some((a) => isRunningStatus(a.status)) ||
          sessions.some((s) => Boolean(s.running) || isRunningStatus(s.status)))
      bh.hasUnfinishedTask =
        bh.isBlocked ||
        bh.isRunning ||
        isUnfinishedState(bh.state) ||
        bh.activeSessionCount > 0 ||
        Boolean(bh.unread)

      if (bh.isBlocked && !waitingOnMe.some((w) => w.workspaceId === bh.workspaceId)) {
        waitingOnMe.push({
          workspaceId: bh.workspaceId,
          workspaceName: bh.name,
          workspacePath: bh.path || null,
          branch: wsRaw?.branch ?? null,
          terminalId: bh.primaryTerminalId,
          title: bh.latestWorkTitle || bh.name,
          agentKind: botAgentId || matchedAgentUsage?.name || 'bot',
          model: bh.latestModel,
          status: quotaExhausted ? 'quota_exceeded' : bh.state,
          reason: wsReason || (quotaExhausted ? 'Token 配额已耗尽被暂停' : null),
          isQuotaExhausted: quotaExhausted,
          blockReason: bh.blockReason,
          sessionId: activeSession?.sessionId ?? null,
          dispatchedTask: bh.latestWorkTitle
        })
      }
    }
    botHealth.sort((a, b) => {
      if (a.isBlocked !== b.isBlocked) return a.isBlocked ? -1 : 1
      if (a.unread !== b.unread) return a.unread ? -1 : 1
      if ((b.todayTokens ?? 0) !== (a.todayTokens ?? 0)) return (b.todayTokens ?? 0) - (a.todayTokens ?? 0)
      return (b.latestWorkAt ?? 0) - (a.latestWorkAt ?? 0)
    })

    const totalK = Math.round((usage?.overview?.totals?.totalTokens ?? 0) / 1000)
    const unreadPart = unreadItems.length > 0 ? ` · ${unreadItems.length} 未读` : ''
    const statusText = `War Room: ${waitingOnMe.length} 等我${unreadPart} · ${runningAgents.length} 在跑 · ${totalK}k tok`
    await safeHostCall('statusBar.update', {
      id: 'war-room-status',
      text: statusText
    })

    const alerts = buildTokenAlerts({ usage, botHealth, policy })
    const soulTemplates = buildSoulTemplates(policy)

    const snapshot = {
      generatedAt: new Date().toISOString(),
      triage: {
        waitingOnMe,
        unreadItems,
        runningAgents,
        readyTasks
      },
      runs,
      workspaces,
      botHealth,
      alerts,
      soulTemplates,
      topology,
      installedAgents: installedRes.agents ?? [],
      cliStatus: {
        agentsOk: Boolean(installedRes.ok),
        agentsLazy: Boolean(installedRes.lazy),
        orchestrationOk: Boolean(orchRes.ok),
        orchestrationLazy: Boolean(orchRes.lazy),
        orchestrationError: orchRes.error ?? null
      },
      lazyMeta: {
        mode: isFull ? 'full' : 'core',
        usageLoaded: Boolean(usage && hasEnhancedUsage && usage.window === window),
        usageStale: Boolean(isFull ? false : usageNeedsRefresh),
        orchestrationLoaded: !orchRes.lazy,
        installedAgentsLoaded: !installedRes.lazy
      },
      roles,
      policy,
      usage
    }
    lastSnapshot = snapshot
    lastSnapshotAt = Date.now()
    lastSnapshotKey = `${window}:${isFull ? 'full' : 'core'}`
    return snapshot
  }

  const buildSnapshot = async ({ window = 'today', forceUsage = false, mode = 'core' } = {}) => {
    const effMode = forceUsage ? 'full' : mode
    const cacheKey = `${window}:${effMode}`
    if (
      !forceUsage &&
      lastSnapshot &&
      lastSnapshotKey === cacheKey &&
      Date.now() - lastSnapshotAt < SNAPSHOT_TTL_MS
    ) {
      return lastSnapshot
    }
    const key = `${cacheKey}:${forceUsage ? '1' : '0'}`
    if (inFlightSnapshots.has(key)) {
      return inFlightSnapshots.get(key)
    }
    const promise = buildSnapshotInner({ window, forceUsage, mode: effMode }).finally(() => {
      inFlightSnapshots.delete(key)
    })
    inFlightSnapshots.set(key, promise)
    return promise
  }

  // ---- Phase 1 & Phase 2 Panel RPC Handlers ----

  orca.panels.handle('warroom.getSnapshot', async (input) => {
    return buildSnapshot({
      window: input?.window ?? 'today',
      forceUsage: Boolean(input?.forceUsage),
      mode: input?.mode === 'full' ? 'full' : 'core'
    })
  })

  orca.panels.handle('warroom.loadOrchestration', async (input) => {
    const force = Boolean(input?.force)
    const [orchRes, overrides, policy] = await Promise.all([
      getOrchestrationCached(force),
      getOverrides(),
      getPolicy()
    ])
    const { runs, readyTasks } = normalizeOrchestrationRuns(orchRes, overrides, policy)
    if (lastSnapshot) {
      lastSnapshot = {
        ...lastSnapshot,
        runs,
        triage: { ...lastSnapshot.triage, readyTasks },
        cliStatus: {
          ...lastSnapshot.cliStatus,
          orchestrationOk: Boolean(orchRes.ok),
          orchestrationLazy: false,
          orchestrationError: orchRes.error ?? null
        },
        lazyMeta: {
          ...(lastSnapshot.lazyMeta ?? {}),
          orchestrationLoaded: true
        }
      }
    }
    return {
      ok: Boolean(orchRes.ok),
      runs,
      readyTasks,
      orchestrationError: orchRes.error ?? null
    }
  })

  orca.panels.handle('warroom.loadInstalledAgents', async (input) => {
    const force = Boolean(input?.force)
    const res = await getInstalledAgentsCached(force)
    if (lastSnapshot) {
      lastSnapshot = {
        ...lastSnapshot,
        installedAgents: res.agents ?? [],
        cliStatus: {
          ...lastSnapshot.cliStatus,
          agentsOk: Boolean(res.ok),
          agentsLazy: false
        },
        lazyMeta: {
          ...(lastSnapshot.lazyMeta ?? {}),
          installedAgentsLoaded: true
        }
      }
    }
    return {
      ok: Boolean(res.ok),
      agents: res.agents ?? []
    }
  })

  orca.panels.handle('warroom.loadUsage', async (input) => {
    const window = input?.window ?? 'today'
    const force = Boolean(input?.force)
    const key = `${window}:${force ? '1' : '0'}`
    if (inFlightUsage.has(key)) return inFlightUsage.get(key)
    const promise = (async () => {
      const installedRes = await getInstalledAgentsCached(false)
      if (!lastSessionContext) {
        await buildSnapshot({ window, mode: 'core', forceUsage: false })
      }
      const ctx = lastSessionContext ?? {
        workspaces: [],
        sessionToBot: {},
        sessionToWorkspaceId: {},
        botTeamMap: {}
      }
      const usage = await usageCollector.collect({
        installedAgents: installedRes.agents ?? [],
        workspaces: ctx.workspaces,
        sessionToBot: ctx.sessionToBot,
        sessionToWorkspaceId: ctx.sessionToWorkspaceId,
        botTeamMap: ctx.botTeamMap,
        window
      })
      cachedUsage = usage
      await writeJson(STORAGE_KEYS.USAGE_CACHE, usage)
      // Rebuild lightweight core snapshot using freshly collected usage so botHealth/alerts/quota stay in sync
      invalidateCaches({ snapshot: true })
      const refreshedSnap = await buildSnapshotInner({ window, forceUsage: false, mode: 'core', prefetchedUsage: usage })
      return {
        ok: true,
        usage,
        alerts: refreshedSnap.alerts,
        botHealth: refreshedSnap.botHealth,
        triage: refreshedSnap.triage,
        installedAgents: installedRes.agents ?? [],
        cliStatus: refreshedSnap.cliStatus,
        lazyMeta: {
          ...(refreshedSnap.lazyMeta ?? {}),
          usageLoaded: true,
          usageStale: false
        }
      }
    })().finally(() => {
      inFlightUsage.delete(key)
    })
    inFlightUsage.set(key, promise)
    return promise
  })

  orca.panels.handle('warroom.refreshUsage', async (input) => {
    const snap = await buildSnapshot({
      window: input?.window ?? 'today',
      forceUsage: true,
      mode: 'full'
    })
    return snap.usage
  })

  orca.panels.handle('warroom.saveRoles', async (input) => {
    const roles = Array.isArray(input?.roles) ? input.roles : []
    await writeJson(STORAGE_KEYS.ROLES, roles)
    invalidateCaches({ snapshot: true })
    return { ok: true, count: roles.length }
  })

  orca.panels.handle('warroom.syncRolesFromBots', async () => {
    const [workspacesRes, existingRoles] = await Promise.all([
      safeHostCall('workspace.list', { includeStatus: true }),
      getRoles()
    ])
    const workspaces = Array.isArray(workspacesRes?.workspaces)
      ? workspacesRes.workspaces
      : Array.isArray(workspacesRes)
        ? workspacesRes
        : []
    const discoveredBots = workspaces.filter(isBotWorkspace)

    const merged = [...existingRoles]
    let added = 0
    for (const bot of discoveredBots) {
      const candidate = inferRoleFromBot(bot)
      const soulBytes = candidate.botPath ? await safeFileBytes(path.join(candidate.botPath, 'SOUL.md')) : 0
      if (isTeamGroupWorkspace(candidate.id, candidate.name, soulBytes)) continue
      const exists = merged.some(
        (r) => r.id === candidate.id || (r.botPath && r.botPath === candidate.botPath) || r.name === candidate.name
      )
      if (!exists) {
        merged.push(candidate)
        added += 1
      }
    }
    await writeJson(STORAGE_KEYS.ROLES, merged)
    invalidateCaches({ snapshot: true, staticAudit: true })
    return { ok: true, added, total: merged.length, roles: merged }
  })

  orca.panels.handle('warroom.savePolicy', async (input) => {
    const merged = { ...DEFAULT_POLICY_CONFIG, ...(input?.policy ?? {}) }
    await writeJson(STORAGE_KEYS.POLICY, merged)
    invalidateCaches({ snapshot: true, staticAudit: true })
    return { ok: true, policy: merged }
  })

  orca.panels.handle('warroom.updateNodeOverride', async (input) => {
    const { runId, taskId, patch } = input ?? {}
    if (!runId || !taskId) return { ok: false, error: 'missing_run_or_task_id' }
    const overrides = await getOverrides()
    const key = `${runId}:${taskId}`
    overrides[key] = { ...(overrides[key] ?? {}), ...(patch ?? {}) }
    await writeJson(STORAGE_KEYS.OVERRIDES, overrides)
    invalidateCaches({ snapshot: true, orch: true })
    return { ok: true, key, override: overrides[key] }
  })

  orca.panels.handle('warroom.planRoles', async (input) => {
    const roles = await getRoles()
    return selectRolesForTask(roles, input?.complexity ?? 'medium', input?.overrides ?? {})
  })

  orca.panels.handle('warroom.initTaskArtifacts', async (input) => {
    const policy = await getPolicy()
    const roles = await getRoles()
    const planned = selectRolesForTask(roles, input?.complexity ?? 'medium', input?.overrides ?? {})
    return initTaskArtifactDir({
      workspacePath: input.workspacePath,
      artifactRootDir: policy.artifactRootDir,
      taskId: input.taskId,
      title: input.title,
      objective: input.objective,
      scope: input.scope,
      acceptance: input.acceptance,
      complexity: input.complexity ?? 'medium',
      roles: planned.selected
    })
  })

  /**
   * Phase 2: Create a dynamic multi-role plan:
   * 1) Validates dispatch contract
   * 2) Initializes unified `.war-room/tasks/<taskId>/` artifact directory
   * 3) Optionally creates an Orca orchestration Run + Tasks for each selected role with file-first specs
   */
  orca.panels.handle('warroom.createRunWithPlan', async (input) => {
    const policy = await getPolicy()
    const contract = validateDispatchContract(input)
    if (!contract.ok) {
      return { ok: false, error: 'incomplete_dispatch_contract', missing: contract.missing }
    }

    const allRoles = await getRoles()
    const planned = selectRolesForTask(allRoles, input?.complexity ?? 'medium', input?.overrides ?? {})
    const selectedRoles = planned.selected

    let artifactInfo = null
    if (input.workspacePath) {
      artifactInfo = await initTaskArtifactDir({
        workspacePath: input.workspacePath,
        artifactRootDir: policy.artifactRootDir,
        taskId: input.taskId || input.title,
        title: input.title,
        objective: input.objective,
        scope: input.scope,
        acceptance: input.acceptance,
        complexity: input.complexity ?? 'medium',
        roles: selectedRoles
      })
    }

    const artifactDir = artifactInfo?.relativeDir ?? `${policy.artifactRootDir}/${input.taskId || 'task'}`
    const createdTasks = []
    let runId = input.runId ?? null
    let cliError = null

    if (input.createInOrca !== false) {
      if (!runId) {
        const runRes = await createRun({ objective: input.title || input.objective })
        if (runRes.ok) {
          runId = runRes.data?.id ?? runRes.data?.runId ?? runRes.data?.result?.id ?? null
        } else {
          cliError = runRes.error
        }
      }

      if (runId) {
        const upstreamFiles = [`${artifactDir}/00-brief.md`]
        for (const role of selectedRoles) {
          const spec = buildFileFirstSpec({
            taskId: artifactInfo?.taskId ?? input.taskId ?? 'task',
            role,
            artifactDir,
            objective: `[${role.name}] ${input.objective}`,
            scope: input.scope,
            acceptance: input.acceptance,
            upstreamFiles: [...upstreamFiles],
            policy
          })
          const taskRes = await createTask({
            runId,
            title: `${role.name}: ${input.title || input.objective.slice(0, 32)}`,
            spec
          })
          createdTasks.push({
            roleId: role.id,
            roleName: role.name,
            ok: taskRes.ok,
            task: taskRes.data ?? null,
            error: taskRes.error ?? null
          })
          upstreamFiles.push(`${artifactDir}/roles/${role.id}.md`)
        }
      }
    }

    invalidateCaches({ snapshot: true, orch: Boolean(runId) })
    return {
      ok: true,
      runId,
      cliError,
      artifactInfo,
      selectedRoles,
      skippedRoles: planned.skipped,
      createdTasks
    }
  })

  /**
   * Phase 2: Insert a new dynamic role node into an existing Run on the fly.
   */
  orca.panels.handle('warroom.insertTaskNode', async (input) => {
    const policy = await getPolicy()
    const { runId, role, title, objective, scope, acceptance, artifactDir, upstreamFiles } = input ?? {}
    if (!runId || !objective) return { ok: false, error: 'missing_run_id_or_objective' }

    const roleObj = role ?? { id: 'custom', name: title || '动态角色', kind: 'specialist' }
    const spec = buildFileFirstSpec({
      taskId: input.artifactTaskId || runId,
      role: roleObj,
      artifactDir: artifactDir || `${policy.artifactRootDir}/${runId}`,
      objective,
      scope,
      acceptance,
      upstreamFiles: upstreamFiles ?? [],
      policy
    })

    const res = await createTask({
      runId,
      title: title || `${roleObj.name}: ${objective.slice(0, 32)}`,
      spec
    })
    if (res?.ok) invalidateCaches({ snapshot: true, orch: true })
    return { ...res, spec }
  })

  orca.panels.handle('warroom.previewSpec', async (input) => {
    const policy = await getPolicy()
    const contract = validateDispatchContract(input)
    const spec = buildFileFirstSpec({ ...input, policy })
    return { contract, spec }
  })

  orca.panels.handle('warroom.dispatchNode', async (input) => {
    const policy = await getPolicy()
    const contract = validateDispatchContract(input)
    if (!contract.ok) {
      return { ok: false, error: 'incomplete_dispatch_contract', missing: contract.missing }
    }
    const spec = input.customSpec || buildFileFirstSpec({ ...input, policy })
    const res = await dispatchWorker({
      taskId: input.taskId,
      worktree: input.worktree ?? 'current',
      agent: input.agentId,
      model: input.model,
      effort: input.effort,
      spec
    })
    if (res.ok && input.workspacePath && input.artifactTaskId) {
      await appendHandoffEntry({
        workspacePath: input.workspacePath,
        artifactRootDir: policy.artifactRootDir,
        taskId: input.artifactTaskId,
        fromRole: input.fromRole ?? 'WarRoom',
        toRole: input.role?.name ?? input.agentId ?? 'Worker',
        summary: input.objective,
        artifactFiles: input.upstreamFiles ?? [],
        maxChars: policy.maxHandoffChars
      })
    }
    if (res?.ok) invalidateCaches({ snapshot: true, orch: true })
    return res
  })

  orca.panels.handle('warroom.listWorkspaceTasks', async (input) => {
    const policy = await getPolicy()
    if (!input?.workspacePath) return { exists: false, tasks: [] }
    return listWorkspaceTasks({
      workspacePath: input.workspacePath,
      artifactRootDir: policy.artifactRootDir
    })
  })

  orca.panels.handle('warroom.listArtifacts', async (input) => {
    const policy = await getPolicy()
    return listTaskArtifacts({
      workspacePath: input.workspacePath,
      artifactRootDir: policy.artifactRootDir,
      taskId: input.taskId
    })
  })

  orca.panels.handle('warroom.readArtifact', async (input) => {
    const policy = await getPolicy()
    const content = await readArtifactPreview({
      workspacePath: input.workspacePath,
      artifactRootDir: policy.artifactRootDir,
      taskId: input.taskId,
      relativePath: input.relativePath
    })
    return { ok: true, content }
  })

  orca.panels.handle('warroom.recordDecision', async (input) => {
    const policy = await getPolicy()
    if (!input?.workspacePath || !input?.taskId) {
      return { ok: false, error: 'missing_workspace_or_task_id' }
    }
    return appendDecisionEntry({
      workspacePath: input.workspacePath,
      artifactRootDir: policy.artifactRootDir,
      taskId: input.taskId,
      actor: input.actor ?? 'Human',
      type: input.type ?? 'decision',
      content: input.content
    })
  })

  orca.panels.handle('warroom.saveArtifact', async (input) => {
    const policy = await getPolicy()
    if (!input?.workspacePath || !input?.taskId || !input?.relativePath) {
      return { ok: false, error: 'missing_artifact_params' }
    }
    return saveArtifactFile({
      workspacePath: input.workspacePath,
      artifactRootDir: policy.artifactRootDir,
      taskId: input.taskId,
      relativePath: input.relativePath,
      content: input.content ?? ''
    })
  })

  orca.panels.handle('warroom.populateRepoFacts', async (input) => {
    const policy = await getPolicy()
    if (!input?.workspacePath || !input?.taskId) {
      return { ok: false, error: 'missing_workspace_or_task_id' }
    }
    return populateRepoFacts({
      workspacePath: input.workspacePath,
      artifactRootDir: policy.artifactRootDir,
      taskId: input.taskId
    })
  })

  orca.panels.handle('warroom.generateLeadDigest', async (input) => {
    const policy = await getPolicy()
    if (!input?.workspacePath || !input?.taskId) {
      return { ok: false, error: 'missing_workspace_or_task_id' }
    }
    return generateLeadDigest({
      workspacePath: input.workspacePath,
      artifactRootDir: policy.artifactRootDir,
      taskId: input.taskId
    })
  })

  orca.panels.handle('warroom.appendHandoff', async (input) => {
    const policy = await getPolicy()
    if (!input?.workspacePath || !input?.taskId) {
      return { ok: false, error: 'missing_workspace_or_task_id' }
    }
    return appendHandoffEntry({
      workspacePath: input.workspacePath,
      artifactRootDir: policy.artifactRootDir,
      taskId: input.taskId,
      fromRole: input.fromRole ?? 'Human',
      toRole: input.toRole ?? 'Next',
      summary: input.summary ?? '',
      artifactFiles: input.artifactFiles ?? [],
      maxChars: policy.maxHandoffChars
    })
  })

  orca.panels.handle('warroom.rotateBotChat', async (input) => {
    const botId = input?.botId
    if (!botId) return { ok: false, error: 'missing_bot_id' }
    return rotateBotChat({
      botId,
      botName: input?.botName || undefined,
      botPath: input?.botPath || undefined,
      currentTask: input?.currentTask || undefined
    })
  })

  orca.panels.handle('warroom.openBotSession', async (input) => {
    let botId = input?.botId || null
    let workspaceId = input?.workspaceId || null
    let workspacePath = input?.workspacePath || null
    let terminalId = input?.terminalId || null
    const sessionId = input?.sessionId || null
    const targetMode = input?.targetMode === 'session' || sessionId ? 'session' : 'default'

    // Resolve missing workspaceId / workspacePath / terminalId from the latest cached snapshot
    if (lastSnapshot && (!workspaceId || !terminalId)) {
      const matchBot = (lastSnapshot.botHealth ?? []).find(
        (b) =>
          (workspaceId && b.workspaceId === workspaceId) ||
          (botId && b.botId === botId) ||
          (workspacePath && b.path === workspacePath)
      )
      if (matchBot) {
        if (!workspaceId && matchBot.workspaceId) workspaceId = matchBot.workspaceId
        if (!workspacePath && matchBot.path) workspacePath = matchBot.path
        if (!botId && matchBot.botId) botId = matchBot.botId
        if (targetMode === 'session' && sessionId) {
          const matchSess = (matchBot.sessions ?? []).find((s) => String(s.sessionId) === String(sessionId))
          if (!terminalId && matchSess?.terminalId) terminalId = matchSess.terminalId
        } else if (!terminalId && matchBot.primaryTerminalId) {
          terminalId = matchBot.primaryTerminalId
        }
      } else if (!workspaceId && workspacePath) {
        const matchWs = (lastSnapshot.workspaces ?? []).find((w) => w.path === workspacePath)
        if (matchWs) workspaceId = matchWs.workspaceId ?? matchWs.id ?? null
      }
    }

    if (!botId && !workspaceId && !workspacePath && !terminalId && !sessionId) {
      return { ok: false, error: 'missing_target' }
    }

    let permissionDenied = false

    if (targetMode === 'session') {
      if (terminalId) {
        const termRes = await safeHostCall('terminal.focus', { terminalId })
        if (!termRes?.__error && termRes?.focused !== false) {
          return { ok: true, method: 'host_terminal_focus', terminalId, sessionId }
        }
        if (String(termRes?.__error || '').includes('not_permitted')) {
          permissionDenied = true
        }
      }
      if (sessionId) {
        for (const method of ['agent.focus', 'agent.focusOpenSession']) {
          const focusRes = await safeHostCall(method, { sessionId })
          if (!focusRes?.__error && focusRes?.focused !== false) {
            return { ok: true, method: `host_${method.replace('.', '_')}`, sessionId }
          }
        }
        const cliExact = await openBotSessionCli({ botId, sessionId, terminalId, targetMode: 'session' })
        if (cliExact.ok) return cliExact
      }
      if (workspaceId) {
        const hostRes = await safeHostCall('workspace.open', { workspaceId })
        if (!hostRes?.__error) {
          return { ok: true, method: 'host_workspace_open', workspaceId, sessionId }
        }
        if (String(hostRes?.__error || '').includes('not_permitted')) {
          permissionDenied = true
        }
      }
    } else {
      // Default mode: jump directly to the Bot's default workspace / Home Chat
      if (workspaceId) {
        const hostRes = await safeHostCall('workspace.open', { workspaceId })
        if (!hostRes?.__error) {
          return { ok: true, method: 'host_workspace_open_default', workspaceId }
        }
        if (String(hostRes?.__error || '').includes('not_permitted')) {
          permissionDenied = true
        }
      }
      if (terminalId) {
        const termRes = await safeHostCall('terminal.focus', { terminalId })
        if (!termRes?.__error && termRes?.focused !== false) {
          return { ok: true, method: 'host_terminal_focus', terminalId }
        }
        if (String(termRes?.__error || '').includes('not_permitted')) {
          permissionDenied = true
        }
      }
    }

    const cliRes = await openBotSessionCli({ botId, workspaceId, workspacePath, terminalId, sessionId, targetMode })
    if (cliRes.ok) return cliRes

    if (permissionDenied) {
      return {
        ok: false,
        error: 'not_permitted: 插件新增了 workspace:write 跳转权限，请在 Orca 中重新加载插件并批准权限'
      }
    }
    return cliRes
  })

  orca.panels.handle('warroom.saveTopology', async (input) => {
    const current = await getTopology()
    const next = {
      ...current,
      ...(input?.topology && typeof input.topology === 'object' ? input.topology : {})
    }
    await writeJson(STORAGE_KEYS.TOPOLOGY, next)
    invalidateCaches({ snapshot: true })
    return { ok: true, topology: next }
  })

  orca.panels.handle('warroom.setBotPaused', async (input) => {
    const botId = input?.botId
    if (!botId) return { ok: false, error: 'missing_bot_id' }
    const paused = Boolean(input?.paused)
    const current = await getTopology()
    const pausedBots = { ...(current.pausedBots ?? {}) }
    if (paused) pausedBots[botId] = { pausedAt: new Date().toISOString() }
    else delete pausedBots[botId]
    const next = { ...current, pausedBots }
    await writeJson(STORAGE_KEYS.TOPOLOGY, next)
    invalidateCaches({ snapshot: true })

    const cliRes = await pauseOrResumeBot({
      botId,
      botName: input?.botName || botId,
      botPath: input?.botPath || undefined,
      currentTask: input?.currentTask || undefined,
      paused,
      topologyNote: input?.topologyNote || undefined
    })
    return { ...cliRes, paused, topology: next }
  })

  orca.panels.handle('warroom.applyTopologyChanges', async (input) => {
    const current = await getTopology()
    const changes = Array.isArray(input?.changes) ? input.changes : current.pendingChanges ?? []
    const targets = Array.isArray(input?.targets) ? input.targets : []
    const summary = changes.map((c, i) => `${i + 1}. ${c}`).join('\n') || '协作拓扑已更新'

    const results = []
    for (const t of targets) {
      const handoffFile = t.path ? `${t.path.replace(/\/+$/, '')}/HANDOFF_LATEST.md` : 'HANDOFF_LATEST.md'
      const body = buildTopologyChangePrompt({
        botName: t.name || t.botId,
        handoffFile,
        changesSummary: summary
      })
      const res = await sendBotHandoff({
        botId: t.botId,
        botName: t.name,
        subject: '编排拓扑调整（完成当前工作落盘后生效）',
        body
      })
      results.push({ botId: t.botId, name: t.name, ok: res.ok, error: res.error ?? null, prompt: body })
    }

    const next = { ...current, pendingChanges: [] }
    await writeJson(STORAGE_KEYS.TOPOLOGY, next)
    return {
      ok: results.length === 0 || results.some((r) => r.ok),
      delivered: results.filter((r) => r.ok).length,
      total: results.length,
      results,
      summary,
      topology: next
    }
  })

  // Register Commands
  orca.commands.register('refresh-war-room', async () => {
    const snap = await buildSnapshot({ forceUsage: true })
    return {
      waiting: snap.triage.waitingOnMe.length,
      running: snap.triage.runningAgents.length,
      updatedAt: snap.usage?.updatedAt
    }
  })

  orca.commands.register('init-task-artifacts', async (args) => {
    const policy = await getPolicy()
    const ctx = await safeHostCall('workspace.readContext', {})
    const workspacePath = args?.workspacePath ?? ctx?.path
    if (!workspacePath) return { ok: false, error: 'no_workspace_path' }
    return initTaskArtifactDir({
      workspacePath,
      artifactRootDir: policy.artifactRootDir,
      taskId: args?.taskId ?? `task-${Date.now().toString(36)}`,
      title: args?.title ?? 'War Room Task'
    })
  })

  let bgRefreshTimer = null
  const scheduleBackgroundRefresh = (delayMs = 2000) => {
    if (bgRefreshTimer) return
    bgRefreshTimer = setTimeout(() => {
      bgRefreshTimer = null
      void buildSnapshot({ forceUsage: false }).catch(() => {})
    }, delayMs)
  }
  cleanupFns.push(() => {
    if (bgRefreshTimer) {
      clearTimeout(bgRefreshTimer)
      bgRefreshTimer = null
    }
  })

  if (typeof orca.events?.on === 'function') {
    const subAgent = orca.events.on('agent.status.changed', () => {
      scheduleBackgroundRefresh(2000)
    })
    const subWs = orca.events.on('workspace.created', () => {
      scheduleBackgroundRefresh(1500)
    })
    if (typeof subAgent?.dispose === 'function') cleanupFns.push(() => subAgent.dispose())
    else if (typeof subAgent === 'function') cleanupFns.push(subAgent)
    if (typeof subWs?.dispose === 'function') cleanupFns.push(() => subWs.dispose())
    else if (typeof subWs === 'function') cleanupFns.push(subWs)
  }

  scheduleBackgroundRefresh(300)
}

export async function deactivate() {
  for (const fn of cleanupFns) {
    try {
      fn()
    } catch {
      // ignore
    }
  }
  cleanupFns = []
}
