/**
 * Dynamic Multi-Provider Incremental Token Usage Collector
 *
 * Handles multi-line session metadata across providers:
 * - Codex (`session_meta.payload.cwd`, `turn_context.payload.model`, `event_msg` `token_count`)
 * - Claude Code (`message.usage`, `message.model`, `cwd`)
 * - Gemini / OpenCode / Generic JSONL
 *
 * Maps sessions cleanly to:
 * - Agents (with 5-hour & 7-day rolling windows + current window totals)
 * - Orca Bots (`~/.orca/bots/<botId>` -> Bot display name)
 * - Logical Teams (e.g. 软件工程团队 / 独立个人 Bot / 非 Bot 会话)
 * - Orca Workspaces (`workspaces[].path` -> Project/Workspace name & branch)
 * - Models (real model names from turn/session context)
 * - Time-series curves: 1d (24h hourly), 7d (daily), 30d (daily) by model/bot/team/workspace/agent
 */

import { readdir, stat, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOUR_MS = 3600 * 1000
const DAY_MS = 24 * HOUR_MS
const MAX_LOG_FILE_BYTES = 32 * 1024 * 1024
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve))

export const QUOTA_ERROR_RE =
  /(hit your.*limit|usage[\s_-]?limit|rate[\s_-]?limit|quota[\s_-]?(exceeded|exhausted|limit|reached)|insufficient_quota|token[\s_-]?limit|credit balance|too many requests|\b429\b|limit resets|you'?ve reached.*limit|out of.*(token|quota|limit|usage)|capacity.*exhausted|额度.*(用完|耗尽|上限|不足)|配额.*(用完|耗尽|上限|不足)|用量.*(耗尽|上限|达上限)|限流)/i

function flattenMessageText(val) {
  if (!val) return ''
  if (typeof val === 'string') return val
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === 'string' ? item : item?.text ?? item?.message ?? ''))
      .filter(Boolean)
      .join(' ')
  }
  if (typeof val === 'object') {
    return String(val.message ?? val.text ?? val.reason ?? val.code ?? '')
  }
  return ''
}

export function extractQuotaErrorFromRecord(record, fallbackTsMs = Date.now()) {
  if (!record || typeof record !== 'object') return null
  const type = String(record.type ?? '').toLowerCase()
  const payloadType = String(record.payload?.type ?? '').toLowerCase()
  const stopReason = String(record.message?.stop_reason ?? record.stop_reason ?? '').toLowerCase()
  const isErrorRecord =
    Boolean(record.isApiErrorMessage) ||
    type === 'error' ||
    payloadType === 'error' ||
    payloadType === 'turn_aborted' ||
    Boolean(record.error) ||
    Boolean(record.payload?.error) ||
    stopReason === 'rate_limit'

  // Strictly require an explicit error / API-error / aborted-turn record so normal assistant prose discussing tokens or quotas never false-triggers
  if (!isErrorRecord) return null

  const candidates = [
    flattenMessageText(record.error),
    flattenMessageText(record.payload?.error),
    flattenMessageText(record.payload?.message),
    flattenMessageText(record.payload?.reason),
    flattenMessageText(record.message?.content),
    flattenMessageText(record.content)
  ].filter(Boolean)

  const joined = candidates.join(' | ').trim()
  if (
    stopReason === 'rate_limit' ||
    String(record.error ?? '').toLowerCase() === 'rate_limit' ||
    (joined && QUOTA_ERROR_RE.test(joined))
  ) {
    const atMs = parseTimestampMs(record.timestamp ?? record.createdAt ?? record.message?.timestamp) || fallbackTsMs
    return {
      atMs,
      message: (joined || stopReason || 'model_quota_exhausted').slice(0, 200)
    }
  }
  return null
}

export function getDefaultLogRoots(homeDir = os.homedir()) {
  return [
    { agentId: 'claude', dir: path.join(homeDir, '.claude', 'projects'), format: 'jsonl' },
    { agentId: 'codex', dir: path.join(homeDir, '.codex', 'sessions'), format: 'jsonl' },
    { agentId: 'opencode', dir: path.join(homeDir, '.local', 'share', 'opencode', 'storage'), format: 'jsonl' },
    { agentId: 'gemini', dir: path.join(homeDir, '.gemini', 'tmp'), format: 'jsonl' }
  ]
}

/**
 * Extract normalized token usage from a single JSONL record, using stateful
 * session-level `currentModel` and `currentCwd` tracked across earlier lines.
 */
export function extractUsageFromRecord(record, fallbackAgent = 'unknown', ctx = {}) {
  if (!record || typeof record !== 'object') return null

  const msg = record.message && typeof record.message === 'object' ? record.message : record
  const isCodexTokenCount =
    record.type === 'event_msg' && record.payload?.type === 'token_count'

  const usage = isCodexTokenCount
    ? record.payload?.info?.last_token_usage ?? null
    : msg.usage ||
      record.usage ||
      record.token_usage ||
      record.usageMetadata ||
      record.payload?.info?.last_token_usage ||
      null

  if (!usage || typeof usage !== 'object') return null

  const rawInput = toInt(
    usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens ?? usage.promptTokenCount ?? 0
  )
  const cacheCreationInputTokens = toInt(
    usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens ?? 0
  )
  const cacheReadInputTokens = toInt(
    usage.cache_read_input_tokens ??
      usage.cacheReadInputTokens ??
      usage.cached_input_tokens ??
      usage.cachedContentTokenCount ??
      0
  )
  const outputTokens = toInt(
    usage.output_tokens ??
      usage.outputTokens ??
      usage.completion_tokens ??
      usage.candidatesTokenCount ??
      0
  )

  // OpenAI/Codex `input_tokens` includes `cached_input_tokens`; avoid double-counting.
  const isCachedIncludedInInput =
    usage.cached_input_tokens !== undefined ||
    usage.cachedContentTokenCount !== undefined ||
    isCodexTokenCount
  const inputTokens = isCachedIncludedInInput
    ? Math.max(0, rawInput - cacheReadInputTokens)
    : rawInput

  const totalTokens = inputTokens + cacheCreationInputTokens + cacheReadInputTokens + outputTokens
  if (totalTokens <= 0) return null

  const model = String(
    msg.model ??
      record.model ??
      record.payload?.model ??
      record.metadata?.model ??
      ctx.currentModel ??
      `${fallbackAgent}:default`
  )

  const timestamp = record.timestamp ?? record.createdAt ?? msg.timestamp ?? null
  const cwd = record.cwd ?? record.workspacePath ?? record.payload?.cwd ?? ctx.currentCwd ?? null
  const botName = record.bot ?? record.botName ?? record.role ?? record.metadata?.bot ?? null
  const sessionId = record.sessionId ?? record.session_id ?? ctx.sessionId ?? null

  return {
    model,
    inputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    outputTokens,
    totalTokens,
    timestamp,
    cwd,
    botName,
    sessionId,
    codexCumulativeTotal: isCodexTokenCount
      ? toInt(record.payload?.info?.total_token_usage?.total_tokens ?? 0)
      : null
  }
}

/**
 * Parse a single JSONL session file with stateful tracking of `cwd`, `model`,
 * `sessionId`, and compact hourly buckets for rolling 5h/7d & 1d/7d/30d curves.
 */
export async function parseJsonlSessionFile(filePath, agentId, fallbackMtimeMs = Date.now()) {
  const raw = await readFile(filePath, 'utf8')
  const lines = raw.split('\n')
  const seenMsgIds = new Set()
  let lastCodexCumulative = -1

  const byModel = new Map()
  const hourlyMap = new Map()
  const ctx = {
    currentCwd: null,
    currentModel: null,
    sessionId: path.basename(filePath, path.extname(filePath))
  }
  let sessionBot = null
  let latestTs = null
  let turns = 0
  let latestRateLimits = null
  let terminalQuotaError = null

  const normalizeResetMs = (val) => {
    if (val == null) return null
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val > 1e12 ? val : Math.round(val * 1000)
    }
    const parsed = parseTimestampMs(val)
    return parsed > 0 ? parsed : null
  }

  const parseLimitBucket = (b) => {
    if (!b || typeof b !== 'object') return null
    const resetsAtMs = normalizeResetMs(b.resets_at ?? b.resetsAt ?? b.reset_at ?? b.resetAt)
    const rawUsed = b.used_percent ?? b.usedPercent
    const rawRem = b.remaining_percent ?? b.remainingPercent
    let usedPercent =
      rawUsed != null && Number.isFinite(Number(rawUsed))
        ? Math.max(0, Math.min(100, Math.round(Number(rawUsed))))
        : null
    let remainingPercent =
      rawRem != null && Number.isFinite(Number(rawRem))
        ? Math.max(0, Math.min(100, Math.round(Number(rawRem))))
        : null
    if (remainingPercent == null && usedPercent != null) {
      remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent))
    } else if (usedPercent == null && remainingPercent != null) {
      usedPercent = Math.max(0, Math.min(100, 100 - remainingPercent))
    }
    const windowMinutes = Number(b.window_minutes ?? b.windowMinutes) || null
    if (!resetsAtMs && usedPercent == null && remainingPercent == null) return null
    return { resetsAtMs, usedPercent, remainingPercent, windowMinutes }
  }

  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0 && (i & 0x1ff) === 0) {
      await yieldToEventLoop()
    }
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed[0] !== '{') continue

    let record
    try {
      record = JSON.parse(trimmed)
    } catch {
      continue
    }

    // Extract official plan rate-limit / quota reset timestamps when logged (e.g. Codex token_count.payload.rate_limits)
    const rawRl = record.payload?.rate_limits ?? record.rate_limits ?? record.rateLimits ?? null
    if (rawRl && typeof rawRl === 'object') {
      const primary = parseLimitBucket(rawRl.primary ?? rawRl.five_hour ?? rawRl.window_5h)
      const secondary = parseLimitBucket(rawRl.secondary ?? rawRl.seven_day ?? rawRl.window_7d)
      if (primary || secondary) {
        const observedAtMs = parseTimestampMs(record.timestamp ?? record.createdAt) || fallbackMtimeMs
        if (!latestRateLimits || observedAtMs >= (latestRateLimits.observedAtMs || 0)) {
          latestRateLimits = {
            observedAtMs,
            planType: rawRl.plan_type ?? rawRl.planType ?? null,
            primary,
            secondary
          }
        }
      }
    }

    // Track stateful metadata across lines (Codex session_meta / turn_context, Claude cwd, etc.)
    const maybeCwd =
      record.payload?.cwd ??
      record.cwd ??
      record.workspacePath ??
      null
    if (maybeCwd) ctx.currentCwd = String(maybeCwd)

    const maybeModel =
      record.payload?.model ??
      record.payload?.info?.model ??
      record.message?.model ??
      record.model ??
      null
    if (maybeModel) ctx.currentModel = String(maybeModel)

    const maybeSid =
      (record.type === 'session_meta' ? record.payload?.id : null) ??
      record.sessionId ??
      record.session_id ??
      null
    if (maybeSid) ctx.sessionId = String(maybeSid)

    const quotaErr = extractQuotaErrorFromRecord(record, fallbackMtimeMs)
    if (quotaErr) {
      terminalQuotaError = quotaErr
      if (!latestTs || new Date(quotaErr.atMs).toISOString() > String(latestTs)) {
        latestTs = new Date(quotaErr.atMs).toISOString()
      }
    }

    const msgId = record.message?.id ?? record.requestId ?? null
    if (msgId) {
      if (seenMsgIds.has(msgId)) continue
      seenMsgIds.add(msgId)
    }

    const u = extractUsageFromRecord(record, agentId, ctx)
    if (!u) continue

    // If a subsequent turn produced actual model output without an API error, the session recovered
    if (!quotaErr && !record.isApiErrorMessage && u.outputTokens > 0) {
      terminalQuotaError = null
    }

    // Deduplicate identical consecutive Codex token_count snapshots
    if (u.codexCumulativeTotal != null && u.codexCumulativeTotal > 0) {
      if (u.codexCumulativeTotal === lastCodexCumulative) continue
      lastCodexCumulative = u.codexCumulativeTotal
    }

    turns += 1
    if (u.botName && !sessionBot) sessionBot = u.botName
    if (u.timestamp && (!latestTs || String(u.timestamp) > String(latestTs))) {
      latestTs = String(u.timestamp)
    }

    const bucket = byModel.get(u.model) ?? createEmptyBucket(u.model)
    addTokens(bucket, u)
    byModel.set(u.model, bucket)

    const tsMs = parseTimestampMs(u.timestamp) || fallbackMtimeMs
    const hourMs = Math.floor(tsMs / HOUR_MS) * HOUR_MS
    const hk = `${hourMs}::${u.model}`
    const hb = hourlyMap.get(hk) ?? {
      hourMs,
      earliestMs: tsMs,
      latestMs: tsMs,
      model: u.model,
      inputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      turns: 0
    }
    if (tsMs < hb.earliestMs) hb.earliestMs = tsMs
    if (tsMs > hb.latestMs) hb.latestMs = tsMs
    addTokens(hb, u)
    hb.turns += 1
    hourlyMap.set(hk, hb)
  }

  const models = Array.from(byModel.values())
  const totalTokens = models.reduce((sum, m) => sum + m.totalTokens, 0)

  return {
    filePath,
    agentId,
    sessionId: ctx.sessionId,
    cwd: ctx.currentCwd,
    botName: sessionBot,
    latestTs,
    mtimeMs: fallbackMtimeMs,
    turns,
    totalTokens,
    models,
    rateLimits: latestRateLimits,
    terminalQuotaError,
    hourlyBuckets: Array.from(hourlyMap.values())
  }
}

export function isBotWorkspace(ws) {
  const p = String(ws?.path ?? '')
  return p.includes('/.orca/bots/') || p.includes('\\.orca\\bots\\')
}

export class TokenUsageCollector {
  constructor() {
    /** @type {Map<string, { mtimeMs: number, size: number, parsed: object }>} */
    this.fileCache = new Map()
  }

  /**
   * Collect and aggregate usage across all discovered provider log roots.
   */
  async collect(options = {}) {
    const nowMs = Number(options.nowMs) || Date.now()
    const window = options.window ?? 'all'
    const windowCutoffMs = computeCutoffMs(window, nowMs)
    const thirtyDayCutoffMs = nowMs - 30 * DAY_MS
    const fiveHourCutoffMs = nowMs - 5 * HOUR_MS
    const sevenDayCutoffMs = nowMs - 7 * DAY_MS
    const scanCutoffMs =
      window === 'all' ? 0 : Math.min(windowCutoffMs || thirtyDayCutoffMs, thirtyDayCutoffMs)

    const installedAgents = Array.isArray(options.installedAgents) ? options.installedAgents : []
    const installedIds = new Set(installedAgents.map((a) => a.id))
    const agentNameById = new Map(installedAgents.map((a) => [a.id, a.name || a.id]))

    const defaultRoots = getDefaultLogRoots(options.homeDir)
    const roots = [
      ...defaultRoots.filter(
        (r) => installedIds.size === 0 || installedIds.has(r.agentId) || existsSync(r.dir)
      ),
      ...(options.customRoots ?? [])
    ]

    const scannedAgents = new Set()
    const parsedSessions = []

    for (const root of roots) {
      if (!root?.dir || !existsSync(root.dir)) continue
      scannedAgents.add(root.agentId)
      const jsonlFiles = await findJsonlFiles(root.dir, 5)

      let processedCount = 0
      for (const filePath of jsonlFiles) {
        processedCount += 1
        if ((processedCount & 0x7) === 0) {
          await yieldToEventLoop()
        }
        let info
        try {
          info = await stat(filePath)
        } catch {
          continue
        }
        if (scanCutoffMs && info.mtimeMs < scanCutoffMs) continue
        if (info.size > MAX_LOG_FILE_BYTES) continue

        const cached = this.fileCache.get(filePath)
        if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
          if (cached.parsed.totalTokens > 0 || cached.parsed.terminalQuotaError || cached.parsed.rateLimits) {
            parsedSessions.push(cached.parsed)
          }
          continue
        }

        try {
          const parsed = await parseJsonlSessionFile(filePath, root.agentId, info.mtimeMs)
          this.fileCache.set(filePath, { mtimeMs: info.mtimeMs, size: info.size, parsed })
          if (parsed.totalTokens > 0 || parsed.terminalQuotaError || parsed.rateLimits) {
            parsedSessions.push(parsed)
          }
        } catch {
          // Skip unreadable files
        }
      }
    }

    const unavailableAgents = installedAgents
      .filter((a) => !scannedAgents.has(a.id))
      .map((a) => ({ id: a.id, name: a.name || a.id }))

    const workspaces = options.workspaces ?? []
    const botWorkspaces = workspaces.filter(isBotWorkspace)
    const sessionToBot = options.sessionToBot ?? {}
    const sessionToWorkspaceId = options.sessionToWorkspaceId ?? {}
    const botTeamMap = options.botTeamMap ?? {}
    const wsById = new Map(workspaces.map((w) => [w.workspaceId ?? w.id, w]))

    const overviewByModel = new Map()
    const byBotMap = new Map()
    const byTeamMap = new Map()
    const byWorkspaceMap = new Map()
    const byAgentMap = new Map()
    const sessionSummaries = []

    const ensureAgentEntry = (agentId) => {
      if (!byAgentMap.has(agentId)) {
        byAgentMap.set(agentId, {
          agentId,
          name: agentNameById.get(agentId) || agentId,
          hasLogs: scannedAgents.has(agentId),
          tokens5h: 0,
          input5h: 0,
          output5h: 0,
          cacheRead5h: 0,
          turns5h: 0,
          sessions5h: new Set(),
          earliest5hMs: null,
          tokens7d: 0,
          input7d: 0,
          output7d: 0,
          cacheRead7d: 0,
          turns7d: 0,
          sessions7d: new Set(),
          earliest7dMs: null,
          rateLimits: null,
          windowTokens: 0,
          inputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          outputTokens: 0,
          sessionCount: 0,
          latestTs: null,
          modelsMap: new Map(),
          models7dMap: new Map()
        })
      }
      return byAgentMap.get(agentId)
    }

    for (const ag of installedAgents) {
      ensureAgentEntry(ag.id)
    }
    for (const aid of scannedAgents) {
      ensureAgentEntry(aid)
    }

    // Prepare 1d (24h hourly), 7d (7 daily), 30d (30 daily) time-series accumulators
    const tsBuilders = {
      '1d': createTimeSeriesBuilder('1d', nowMs),
      '7d': createTimeSeriesBuilder('7d', nowMs),
      '30d': createTimeSeriesBuilder('30d', nowMs)
    }

    let windowSessionCount = 0

    for (const session of parsedSessions) {
      const matchedBotWs = matchWorkspace(session.cwd, botWorkspaces)
      const matchedWs =
        wsById.get(sessionToWorkspaceId[session.sessionId]) ??
        matchWorkspace(session.cwd, workspaces)

      const wsKey = matchedWs?.workspaceId || matchedWs?.id || matchedWs?.path || session.cwd || 'unassigned'
      const wsLabel =
        matchedWs?.displayName ||
        (matchedWs?.project && matchedWs?.name && matchedWs.project !== matchedWs.name
          ? `${matchedWs.project} / ${matchedWs.name}`
          : matchedWs?.name) ||
        (session.cwd ? path.basename(session.cwd) : '未归属工作空间')

      const isOrcaBot = Boolean(matchedBotWs || (matchedWs && isBotWorkspace(matchedWs)))
      const botId = matchedBotWs?.path ? path.basename(matchedBotWs.path) : null
      const botKey =
        sessionToBot[session.sessionId] ||
        matchedBotWs?.name ||
        session.botName ||
        (matchedWs && isBotWorkspace(matchedWs) ? matchedWs.name : null) ||
        `${session.agentId}（非 Bot 会话）`

      const teamName =
        (botId && botTeamMap[botId]) ||
        botTeamMap[botKey] ||
        (isOrcaBot ? '独立个人 Bot' : '非 Bot 会话')

      const agentEntry = ensureAgentEntry(session.agentId)
      agentEntry.hasLogs = true
      if (session.latestTs && (!agentEntry.latestTs || String(session.latestTs) > String(agentEntry.latestTs))) {
        agentEntry.latestTs = session.latestTs
      }

      if (session.rateLimits) {
        if (
          !agentEntry.rateLimits ||
          (session.rateLimits.observedAtMs || 0) >= (agentEntry.rateLimits.observedAtMs || 0)
        ) {
          agentEntry.rateLimits = session.rateLimits
        }
      }
      if (session.terminalQuotaError) {
        if (
          !agentEntry.latestQuotaError ||
          (session.terminalQuotaError.atMs || 0) >= (agentEntry.latestQuotaError.atMs || 0)
        ) {
          agentEntry.latestQuotaError = session.terminalQuotaError
        }
      }

      const buckets = Array.isArray(session.hourlyBuckets) && session.hourlyBuckets.length > 0
        ? session.hourlyBuckets
        : session.models.map((m) => ({
            hourMs: Math.floor((session.mtimeMs || nowMs) / HOUR_MS) * HOUR_MS,
            earliestMs: session.mtimeMs || nowMs,
            latestMs: session.mtimeMs || nowMs,
            ...m,
            turns: session.turns
          }))

      // Accumulate rolling 5h/7d agent stats + 1d/7d/30d time-series across all 5 dimensions
      for (const hb of buckets) {
        const tsRef = hb.latestMs || hb.hourMs || nowMs
        const tsEarliest = hb.earliestMs || tsRef
        if (tsRef >= fiveHourCutoffMs) {
          agentEntry.tokens5h += hb.totalTokens
          agentEntry.input5h += hb.inputTokens
          agentEntry.output5h += hb.outputTokens
          agentEntry.cacheRead5h += hb.cacheReadInputTokens
          agentEntry.turns5h += hb.turns || 0
          agentEntry.sessions5h.add(session.sessionId)
          const clampedEarliest5h = Math.max(fiveHourCutoffMs, tsEarliest)
          if (!agentEntry.earliest5hMs || clampedEarliest5h < agentEntry.earliest5hMs) {
            agentEntry.earliest5hMs = clampedEarliest5h
          }
        }
        if (tsRef >= sevenDayCutoffMs) {
          agentEntry.tokens7d += hb.totalTokens
          agentEntry.input7d += hb.inputTokens
          agentEntry.output7d += hb.outputTokens
          agentEntry.cacheRead7d += hb.cacheReadInputTokens
          agentEntry.turns7d += hb.turns || 0
          agentEntry.sessions7d.add(session.sessionId)
          const clampedEarliest7d = Math.max(sevenDayCutoffMs, tsEarliest)
          if (!agentEntry.earliest7dMs || clampedEarliest7d < agentEntry.earliest7dMs) {
            agentEntry.earliest7dMs = clampedEarliest7d
          }
          const m7 = agentEntry.models7dMap.get(hb.model) ?? createEmptyBucket(hb.model)
          addTokens(m7, hb)
          agentEntry.models7dMap.set(hb.model, m7)
        }

        const dims = {
          agent: agentEntry.name,
          model: hb.model,
          bot: botKey,
          team: teamName,
          workspace: wsLabel
        }
        addToTimeSeries(tsBuilders['1d'], tsRef, hb.totalTokens, dims)
        addToTimeSeries(tsBuilders['7d'], tsRef, hb.totalTokens, dims)
        addToTimeSeries(tsBuilders['30d'], tsRef, hb.totalTokens, dims)
      }

      const hasRecentQuotaError = Boolean(
        session.terminalQuotaError &&
          (!windowCutoffMs || (session.terminalQuotaError.atMs || session.mtimeMs || 0) >= Math.min(windowCutoffMs, nowMs - 12 * HOUR_MS))
      )

      // Filter buckets belonging to the active `window` for main overview & tables
      const windowBuckets =
        windowCutoffMs > 0
          ? buckets.filter((hb) => (hb.latestMs || hb.hourMs || 0) >= windowCutoffMs)
          : buckets

      if (windowBuckets.length === 0 && !hasRecentQuotaError) continue

      const sessionModelsMap = new Map()
      let sessionWindowTokens = 0
      let sessionWindowTurns = 0
      for (const hb of windowBuckets) {
        const mb = sessionModelsMap.get(hb.model) ?? createEmptyBucket(hb.model)
        addTokens(mb, hb)
        sessionModelsMap.set(hb.model, mb)
        sessionWindowTokens += hb.totalTokens
        sessionWindowTurns += hb.turns || 0
      }
      if (sessionWindowTokens <= 0 && !hasRecentQuotaError) continue

      if (sessionWindowTokens > 0) windowSessionCount += 1
      const sessionModels = Array.from(sessionModelsMap.values())
      const sessionCacheRead = sessionModels.reduce((s, m) => s + m.cacheReadInputTokens, 0)
      const primaryModel =
        sessionModels.slice().sort((a, b) => b.totalTokens - a.totalTokens)[0]?.model ??
        session.models?.[0]?.model ??
        `${session.agentId}:default`

      sessionSummaries.push({
        sessionId: session.sessionId,
        agentId: session.agentId,
        bot: botKey,
        botId,
        team: teamName,
        workspaceName: wsLabel,
        model: primaryModel,
        turns: sessionWindowTurns || session.turns,
        totalTokens: sessionWindowTokens,
        cacheReadInputTokens: sessionCacheRead,
        cacheReadRatio:
          sessionWindowTokens > 0 ? Number((sessionCacheRead / sessionWindowTokens).toFixed(3)) : 0,
        quotaBlocked: Boolean(session.terminalQuotaError),
        quotaErrorMessage: session.terminalQuotaError?.message ?? null,
        quotaErrorAt: session.terminalQuotaError?.atMs
          ? new Date(session.terminalQuotaError.atMs).toISOString()
          : null,
        latestTs: session.latestTs
      })
      if (sessionWindowTokens <= 0) continue

      // 0. By Agent (active window)
      agentEntry.sessionCount += 1
      agentEntry.windowTokens += sessionWindowTokens
      for (const m of sessionModels) {
        agentEntry.inputTokens += m.inputTokens
        agentEntry.cacheCreationInputTokens += m.cacheCreationInputTokens
        agentEntry.cacheReadInputTokens += m.cacheReadInputTokens
        agentEntry.outputTokens += m.outputTokens
        const ma = agentEntry.modelsMap.get(m.model) ?? createEmptyBucket(m.model)
        addTokens(ma, m)
        agentEntry.modelsMap.set(m.model, ma)
      }

      // 1. Overview by Model
      for (const m of sessionModels) {
        const ov = overviewByModel.get(m.model) ?? createEmptyBucket(m.model)
        addTokens(ov, m)
        overviewByModel.set(m.model, ov)
      }

      // 2. By Bot
      const botEntry = byBotMap.get(botKey) ?? {
        bot: botKey,
        agentId: session.agentId,
        team: teamName,
        isOrcaBot,
        sessionCount: 0,
        peakSessionTokens: 0,
        peakSessionTurns: 0,
        totalTokens: 0,
        modelsMap: new Map()
      }
      botEntry.sessionCount += 1
      botEntry.totalTokens += sessionWindowTokens
      if (sessionWindowTokens > botEntry.peakSessionTokens) {
        botEntry.peakSessionTokens = sessionWindowTokens
      }
      const effectiveTurns = sessionWindowTurns || session.turns
      if (effectiveTurns > botEntry.peakSessionTurns) {
        botEntry.peakSessionTurns = effectiveTurns
      }
      for (const m of sessionModels) {
        const mb = botEntry.modelsMap.get(m.model) ?? createEmptyBucket(m.model)
        addTokens(mb, m)
        botEntry.modelsMap.set(m.model, mb)
      }
      byBotMap.set(botKey, botEntry)

      // 3. By Team
      const teamEntry = byTeamMap.get(teamName) ?? {
        team: teamName,
        bots: new Set(),
        agents: new Set(),
        sessionCount: 0,
        totalTokens: 0,
        modelsMap: new Map()
      }
      teamEntry.bots.add(botKey)
      teamEntry.agents.add(agentEntry.name)
      teamEntry.sessionCount += 1
      teamEntry.totalTokens += sessionWindowTokens
      for (const m of sessionModels) {
        const mt = teamEntry.modelsMap.get(m.model) ?? createEmptyBucket(m.model)
        addTokens(mt, m)
        teamEntry.modelsMap.set(m.model, mt)
      }
      byTeamMap.set(teamName, teamEntry)

      // 4. By Workspace
      const wsEntry = byWorkspaceMap.get(wsKey) ?? {
        workspaceKey: wsKey,
        workspaceName: wsLabel,
        branch: matchedWs?.branch ?? null,
        isBot: Boolean(matchedWs && isBotWorkspace(matchedWs)),
        bots: new Set(),
        sessionCount: 0,
        totalTokens: 0,
        modelsMap: new Map()
      }
      wsEntry.bots.add(botKey)
      wsEntry.sessionCount += 1
      wsEntry.totalTokens += sessionWindowTokens
      for (const m of sessionModels) {
        const mw = wsEntry.modelsMap.get(m.model) ?? createEmptyBucket(m.model)
        addTokens(mw, m)
        wsEntry.modelsMap.set(m.model, mw)
      }
      byWorkspaceMap.set(wsKey, wsEntry)
    }

    const overviewModels = Array.from(overviewByModel.values())
      .map(finalizeBucket)
      .sort((a, b) => b.totalTokens - a.totalTokens)

    const grandTotal = overviewModels.reduce(
      (acc, m) => {
        acc.inputTokens += m.inputTokens
        acc.cacheCreationInputTokens += m.cacheCreationInputTokens
        acc.cacheReadInputTokens += m.cacheReadInputTokens
        acc.outputTokens += m.outputTokens
        acc.totalTokens += m.totalTokens
        return acc
      },
      createEmptyBucket('ALL')
    )

    const byAgent = Array.from(byAgentMap.values())
      .map((a) => {
        const rl = a.rateLimits
        const rlObservedRecent5h = Boolean(rl?.observedAtMs && nowMs - rl.observedAtMs < 5 * HOUR_MS)
        const rlObservedRecent7d = Boolean(rl?.observedAtMs && nowMs - rl.observedAtMs < 7 * DAY_MS)
        const official5hActive = Boolean(
          (rl?.primary?.resetsAtMs && rl.primary.resetsAtMs > nowMs) ||
            (!rl?.primary?.resetsAtMs && rl?.primary && rlObservedRecent5h)
        )
        const official7dActive = Boolean(
          (rl?.secondary?.resetsAtMs && rl.secondary.resetsAtMs > nowMs) ||
            (!rl?.secondary?.resetsAtMs && rl?.secondary && rlObservedRecent7d)
        )
        const official5hMs = rl?.primary?.resetsAtMs && rl.primary.resetsAtMs > nowMs ? rl.primary.resetsAtMs : null
        const official7dMs = rl?.secondary?.resetsAtMs && rl.secondary.resetsAtMs > nowMs ? rl.secondary.resetsAtMs : null
        const rolling5hMs = a.tokens5h > 0 && a.earliest5hMs ? a.earliest5hMs + 5 * HOUR_MS : null
        const rolling7dMs = a.tokens7d > 0 && a.earliest7dMs ? a.earliest7dMs + 7 * DAY_MS : null

        const reset5hMs = official5hMs || rolling5hMs
        const reset5hSource = official5hMs ? 'official' : rolling5hMs ? 'rolling' : null
        const reset7dMs = official7dMs || rolling7dMs
        const reset7dSource = official7dMs ? 'official' : rolling7dMs ? 'rolling' : null

        let usedPercent5h = official5hActive && rl?.primary?.usedPercent != null ? rl.primary.usedPercent : null
        let remainingPercent5h =
          official5hActive && rl?.primary?.remainingPercent != null
            ? rl.primary.remainingPercent
            : usedPercent5h != null
              ? Math.max(0, Math.min(100, 100 - usedPercent5h))
              : null
        if (remainingPercent5h == null && rl?.primary && !official5hActive && a.tokens5h === 0) {
          usedPercent5h = 0
          remainingPercent5h = 100
        }

        let usedPercent7d = official7dActive && rl?.secondary?.usedPercent != null ? rl.secondary.usedPercent : null
        let remainingPercent7d =
          official7dActive && rl?.secondary?.remainingPercent != null
            ? rl.secondary.remainingPercent
            : usedPercent7d != null
              ? Math.max(0, Math.min(100, 100 - usedPercent7d))
              : null
        if (remainingPercent7d == null && rl?.secondary && !official7dActive && a.tokens7d === 0) {
          usedPercent7d = 0
          remainingPercent7d = 100
        }

        return {
          agentId: a.agentId,
          name: a.name,
          hasLogs: a.hasLogs,
          planType: rl?.planType || null,
          tokens5h: a.tokens5h,
          input5h: a.input5h,
          output5h: a.output5h,
          cacheRead5h: a.cacheRead5h,
          turns5h: a.turns5h,
          sessionCount5h: a.sessions5h.size,
          usedPercent5h,
          remainingPercent5h,
          reset5hAt: reset5hMs ? new Date(reset5hMs).toISOString() : null,
          reset5hSource,
          tokens7d: a.tokens7d,
          input7d: a.input7d,
          output7d: a.output7d,
          cacheRead7d: a.cacheRead7d,
          turns7d: a.turns7d,
          sessionCount7d: a.sessions7d.size,
          usedPercent7d,
          remainingPercent7d,
          reset7dAt: reset7dMs ? new Date(reset7dMs).toISOString() : null,
          reset7dSource,
          windowTokens: a.windowTokens,
          inputTokens: a.inputTokens,
          cacheCreationInputTokens: a.cacheCreationInputTokens,
          cacheReadInputTokens: a.cacheReadInputTokens,
          outputTokens: a.outputTokens,
          cacheReadRatio:
            a.windowTokens > 0 ? Number((a.cacheReadInputTokens / a.windowTokens).toFixed(3)) : 0,
          sessionCount: a.sessionCount,
          latestTs: a.latestTs,
          models: Array.from(a.modelsMap.values())
            .map(finalizeBucket)
            .sort((x, y) => y.totalTokens - x.totalTokens),
          models7d: Array.from(a.models7dMap.values())
            .map(finalizeBucket)
            .sort((x, y) => y.totalTokens - x.totalTokens)
        }
      })
      .sort((a, b) => {
        if (b.tokens5h !== a.tokens5h) return b.tokens5h - a.tokens5h
        if (b.tokens7d !== a.tokens7d) return b.tokens7d - a.tokens7d
        return a.name.localeCompare(b.name)
      })

    // Attach owning Token-Plan Agent's 5h/7d remaining quota to each model in overviewModels
    const quotaByModel = new Map()
    for (const ag of byAgent) {
      if (ag.remainingPercent5h == null && ag.remainingPercent7d == null) continue
      const quota = {
        agentId: ag.agentId,
        agentName: ag.name,
        planType: ag.planType,
        remainingPercent5h: ag.remainingPercent5h,
        usedPercent5h: ag.usedPercent5h,
        reset5hAt: ag.reset5hAt,
        reset5hSource: ag.reset5hSource,
        remainingPercent7d: ag.remainingPercent7d,
        usedPercent7d: ag.usedPercent7d,
        reset7dAt: ag.reset7dAt,
        reset7dSource: ag.reset7dSource
      }
      for (const m of [...(ag.models ?? []), ...(ag.models7d ?? [])]) {
        if (!quotaByModel.has(m.model)) {
          quotaByModel.set(m.model, quota)
        }
      }
    }
    for (const m of overviewModels) {
      if (quotaByModel.has(m.model)) {
        m.planQuota = quotaByModel.get(m.model)
      }
    }

    const byBot = Array.from(byBotMap.values())
      .map((b) => ({
        bot: b.bot,
        agentId: b.agentId,
        team: b.team,
        isOrcaBot: b.isOrcaBot,
        sessionCount: b.sessionCount,
        peakSessionTokens: b.peakSessionTokens,
        peakSessionTurns: b.peakSessionTurns,
        totalTokens: b.totalTokens,
        models: Array.from(b.modelsMap.values())
          .map(finalizeBucket)
          .sort((a, b2) => b2.totalTokens - a.totalTokens)
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens)

    const byTeam = Array.from(byTeamMap.values())
      .map((t) => ({
        team: t.team,
        bots: Array.from(t.bots),
        agents: Array.from(t.agents),
        sessionCount: t.sessionCount,
        totalTokens: t.totalTokens,
        models: Array.from(t.modelsMap.values())
          .map(finalizeBucket)
          .sort((a, b) => b.totalTokens - a.totalTokens)
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens)

    const byWorkspace = Array.from(byWorkspaceMap.values())
      .map((w) => ({
        workspaceKey: w.workspaceKey,
        workspaceName: w.workspaceName,
        branch: w.branch,
        isBot: w.isBot,
        bots: Array.from(w.bots),
        sessionCount: w.sessionCount,
        totalTokens: w.totalTokens,
        models: Array.from(w.modelsMap.values())
          .map(finalizeBucket)
          .sort((a, b) => b.totalTokens - a.totalTokens)
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens)

    const sortedSessions = sessionSummaries.sort((a, b) => b.totalTokens - a.totalTokens)
    const topSessions = sortedSessions.slice(0, 12)
    const allSessions = sessionSummaries
      .slice()
      .sort((a, b) => String(b.latestTs ?? '').localeCompare(String(a.latestTs ?? '')))
      .slice(0, 120)

    const timeSeries = {
      '1d': finalizeTimeSeries(tsBuilders['1d']),
      '7d': finalizeTimeSeries(tsBuilders['7d']),
      '30d': finalizeTimeSeries(tsBuilders['30d'])
    }

    return {
      updatedAt: new Date(nowMs).toISOString(),
      window,
      sessionCount: windowSessionCount,
      overview: {
        totals: finalizeBucket(grandTotal),
        byModel: overviewModels
      },
      byAgent,
      byBot,
      byTeam,
      byWorkspace,
      timeSeries,
      topSessions,
      allSessions,
      unavailableAgents
    }
  }
}

function createTimeSeriesBuilder(range, nowMs) {
  const slots = []
  let startMs = 0
  let stepMs = DAY_MS
  let granularity = 'day'

  if (range === '1d') {
    granularity = 'hour'
    stepMs = HOUR_MS
    const endHour = new Date(nowMs)
    endHour.setMinutes(0, 0, 0)
    const endHourMs = endHour.getTime()
    startMs = endHourMs - 23 * HOUR_MS
    for (let i = 0; i < 24; i += 1) {
      const t = startMs + i * HOUR_MS
      const d = new Date(t)
      slots.push({
        ts: t,
        label: `${String(d.getHours()).padStart(2, '0')}:00`
      })
    }
  } else {
    const days = range === '7d' ? 7 : 30
    const endDay = new Date(nowMs)
    endDay.setHours(0, 0, 0, 0)
    const endDayMs = endDay.getTime()
    startMs = endDayMs - (days - 1) * DAY_MS
    for (let i = 0; i < days; i += 1) {
      const t = startMs + i * DAY_MS
      const d = new Date(t)
      slots.push({
        ts: t,
        label: `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      })
    }
  }

  return {
    range,
    granularity,
    startMs,
    stepMs,
    count: slots.length,
    labels: slots.map((s) => s.label),
    timestamps: slots.map((s) => s.ts),
    totals: new Array(slots.length).fill(0),
    dimensions: {
      agent: new Map(),
      model: new Map(),
      bot: new Map(),
      team: new Map(),
      workspace: new Map()
    }
  }
}

function addToTimeSeries(builder, tsMs, tokens, dims) {
  if (!tokens || tokens <= 0) return
  let idx
  if (builder.granularity === 'hour') {
    idx = Math.floor((tsMs - builder.startMs) / HOUR_MS)
  } else {
    const d = new Date(tsMs)
    d.setHours(0, 0, 0, 0)
    idx = Math.round((d.getTime() - builder.startMs) / DAY_MS)
  }
  if (idx < 0 || idx >= builder.count) return

  builder.totals[idx] += tokens
  for (const dimName of ['agent', 'model', 'bot', 'team', 'workspace']) {
    const key = String(dims[dimName] || '未归属')
    const dimMap = builder.dimensions[dimName]
    let arr = dimMap.get(key)
    if (!arr) {
      arr = new Array(builder.count).fill(0)
      dimMap.set(key, arr)
    }
    arr[idx] += tokens
  }
}

function finalizeTimeSeries(builder) {
  const byDimension = {}
  for (const [dimName, dimMap] of Object.entries(builder.dimensions)) {
    const sorted = Array.from(dimMap.entries())
      .map(([key, values]) => ({
        key,
        values,
        total: values.reduce((a, b) => a + b, 0)
      }))
      .filter((item) => item.total > 0)
      .sort((a, b) => b.total - a.total)

    const top = sorted.slice(0, 8)
    const rest = sorted.slice(8)
    if (rest.length > 0) {
      const otherVals = new Array(builder.count).fill(0)
      let otherTotal = 0
      for (const r of rest) {
        otherTotal += r.total
        for (let i = 0; i < builder.count; i += 1) {
          otherVals[i] += r.values[i]
        }
      }
      top.push({ key: '其他', values: otherVals, total: otherTotal })
    }
    byDimension[dimName] = { series: top }
  }

  return {
    range: builder.range,
    granularity: builder.granularity,
    labels: builder.labels,
    timestamps: builder.timestamps,
    totals: builder.totals,
    grandTotal: builder.totals.reduce((a, b) => a + b, 0),
    byDimension
  }
}

function parseTimestampMs(ts) {
  if (!ts) return 0
  if (typeof ts === 'number') {
    return ts > 1e12 ? ts : ts * 1000
  }
  const parsed = Date.parse(String(ts))
  return Number.isFinite(parsed) ? parsed : 0
}

function createEmptyBucket(model) {
  return {
    model,
    inputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0
  }
}

function addTokens(target, delta) {
  target.inputTokens += delta.inputTokens
  target.cacheCreationInputTokens += delta.cacheCreationInputTokens
  target.cacheReadInputTokens += delta.cacheReadInputTokens
  target.outputTokens += delta.outputTokens
  target.totalTokens += delta.totalTokens
}

function finalizeBucket(b) {
  const cacheReadRatio =
    b.totalTokens > 0 ? Number((b.cacheReadInputTokens / b.totalTokens).toFixed(3)) : 0
  return { ...b, cacheReadRatio }
}

function toInt(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

function computeCutoffMs(window, nowMs = Date.now()) {
  if (window === 'today') {
    const d = new Date(nowMs)
    d.setHours(0, 0, 0, 0)
    return d.getTime()
  }
  if (window === '1d') return nowMs - DAY_MS
  if (window === '7d') return nowMs - 7 * DAY_MS
  if (window === '30d') return nowMs - 30 * DAY_MS
  return 0
}

function matchWorkspace(cwd, workspaces) {
  if (!cwd || !Array.isArray(workspaces) || workspaces.length === 0) return null
  const normalized = path.resolve(cwd)
  let best = null
  for (const ws of workspaces) {
    if (!ws?.path) continue
    const wsPath = path.resolve(ws.path)
    if (normalized === wsPath || normalized.startsWith(wsPath + path.sep)) {
      if (!best || wsPath.length > path.resolve(best.path).length) {
        best = ws
      }
    }
  }
  return best
}

async function findJsonlFiles(dir, maxDepth, currentDepth = 0) {
  if (currentDepth > maxDepth) return []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const results = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      results.push(full)
    } else if (entry.isDirectory() && !entry.name.startsWith('.git') && entry.name !== 'node_modules') {
      const sub = await findJsonlFiles(full, maxDepth, currentDepth + 1)
      results.push(...sub)
    }
  }
  return results
}
