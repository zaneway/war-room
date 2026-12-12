/**
 * Dynamic Orca CLI Adapter
 *
 * Resolves the active Orca CLI binary dynamically and reads live Orca
 * configuration (installed agents, orchestration runs/tasks/dispatches)
 * without hardcoding specific agent providers.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'

const execFileAsync = promisify(execFile)

/**
 * Resolve Orca CLI executable following Orca's official precedence.
 */
export function resolveOrcaBinary(env = process.env) {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND
  if (env.ORCA_DEV_REPO_ROOT) return 'orca-dev'

  const candidates = [
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca',
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    'orca'
  ]
  for (const bin of candidates) {
    if (bin === 'orca' || existsSync(bin)) return bin
  }
  return 'orca'
}

/**
 * Execute an Orca CLI subcommand expecting JSON output.
 * Never throws unhandled rejections; returns `{ ok, data, error }`.
 */
export async function runOrcaJson(args, options = {}) {
  const bin = options.binary ?? resolveOrcaBinary()
  const timeoutMs = options.timeoutMs ?? 12000

  try {
    const { stdout, stderr } = await execFileAsync(bin, [...args, '--json'], {
      cwd: options.cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, ...(options.env ?? {}) }
    })
    const trimmed = (stdout ?? '').trim()
    if (!trimmed) {
      return { ok: true, data: null, stderr: (stderr ?? '').trim() }
    }
    try {
      const parsed = JSON.parse(trimmed)
      return { ok: true, data: parsed }
    } catch (parseErr) {
      return {
        ok: false,
        error: `invalid_json: ${parseErr.message}`,
        raw: trimmed.slice(0, 500)
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: err?.code === 'ENOENT' ? 'orca_cli_not_found' : err?.message || 'orca_cli_failed',
      stderr: (err?.stderr ?? '').toString().trim().slice(0, 500)
    }
  }
}

/**
 * Unwrap arrays from Orca CLI JSON envelopes such as:
 * - `[...]`
 * - `{ result: [...] }`
 * - `{ result: { agents: [...] } }`
 * - `{ result: { runs: [...] } }`
 */
export function extractArray(data, keys) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== 'object') return []

  for (const k of keys) {
    if (Array.isArray(data[k])) return data[k]
  }
  if (data.result && typeof data.result === 'object') {
    if (Array.isArray(data.result)) return data.result
    for (const k of keys) {
      if (Array.isArray(data.result[k])) return data.result[k]
    }
  }
  if (data.data && typeof data.data === 'object') {
    if (Array.isArray(data.data)) return data.data
    for (const k of keys) {
      if (Array.isArray(data.data[k])) return data.data[k]
    }
  }
  return []
}

/**
 * Dynamically read all enabled agents detected in the local Orca installation.
 */
export async function listInstalledAgents(options = {}) {
  const res = await runOrcaJson(['agent', 'installed'], options)
  if (!res.ok) return { ok: false, agents: [], error: res.error }

  const rawList = extractArray(res.data, ['agents', 'installed', 'items', 'result'])
  const agents = rawList
    .map((item) => ({
      id: String(item.id ?? item.agent ?? item.agentId ?? ''),
      name: String(item.name ?? item.displayName ?? item.label ?? item.id ?? ''),
      isDefault: Boolean(item.default ?? item.isDefault),
      installed: item.installed !== false,
      raw: item
    }))
    .filter((a) => a.id)

  return { ok: true, agents }
}

/**
 * List orchestration runs and their tasks/workers.
 * Filters settled dispatch history so long-lived runs stay fast.
 */
export async function fetchOrchestrationState(options = {}) {
  const runsRes = await runOrcaJson(['orchestration', 'run-list'], options)
  if (!runsRes.ok) {
    return { ok: false, runs: [], error: runsRes.error }
  }

  const rawRuns = extractArray(runsRes.data, ['runs', 'items', 'result'])
  const activeRuns = rawRuns.slice(0, 20)

  const enrichedRuns = await Promise.all(
    activeRuns.map(async (run) => {
      const runId = String(run.id ?? run.runId ?? '')
      if (!runId) return null

      const [tasksRes, workersRes] = await Promise.all([
        runOrcaJson(['orchestration', 'task-list', '--run', runId], options),
        runOrcaJson(['orchestration', 'worker-list', '--run', runId], options)
      ])

      const tasks = extractArray(tasksRes.data, ['tasks', 'items', 'result'])
      const allWorkers = extractArray(workersRes.data, ['workers', 'dispatches', 'items', 'result'])
      const runEdges = [
        ...extractArray(run, ['edges', 'dependencies', 'links']),
        ...extractArray(tasksRes.data, ['edges', 'dependencies', 'links'])
      ]

      const latestByTask = new Map()
      for (const w of allWorkers) {
        const key = String(w.taskId ?? w.id ?? '')
        if (!key) continue
        const prev = latestByTask.get(key)
        if (!prev || String(w.updatedAt ?? '') >= String(prev.updatedAt ?? '')) {
          latestByTask.set(key, w)
        }
      }

      return {
        id: runId,
        objective: String(run.objective ?? run.title ?? runId),
        status: String(run.status ?? 'active'),
        createdAt: run.createdAt ?? null,
        tasks,
        workers: Array.from(latestByTask.values()),
        edges: runEdges
      }
    })
  )

  return {
    ok: true,
    runs: enrichedRuns.filter(Boolean)
  }
}

/**
 * Create a new orchestration Run.
 */
export async function createRun({ objective }, options = {}) {
  const args = ['orchestration', 'run-create']
  if (objective) args.push('--objective', objective)
  return runOrcaJson(args, options)
}

/**
 * Create a Task inside a Run (or active Run if runId omitted).
 */
export async function createTask({ runId, title, spec }, options = {}) {
  const args = ['orchestration', 'task-create']
  if (runId) args.push('--run', runId)
  if (title) args.push('--task-title', title)
  if (spec) args.push('--spec', spec)
  return runOrcaJson(args, options)
}

/**
 * Start a worker for a task with explicit model/effort routing when provided.
 */
export async function dispatchWorker({
  taskId,
  worktree = 'current',
  agent,
  model,
  effort,
  spec
}, options = {}) {
  const args = ['orchestration', 'worker-start']
  if (taskId) args.push('--task', taskId)
  if (worktree) args.push('--worktree', worktree)
  if (agent) args.push('--agent', agent)
  if (model) {
    args.push('--model', model)
    if (effort) args.push('--effort', effort)
  }
  if (spec) args.push('--spec', spec)
  return runOrcaJson(args, options)
}

/**
 * Build a context-preserving graceful rotation instruction so the Bot finishes
 * its current task, persists key conclusions to disk, and continues in a new chat.
 */
export function buildGracefulRotatePrompt({ botName, handoffFile = 'HANDOFF_LATEST.md', currentTask } = {}) {
  const taskLine = currentTask ? `\n- 当前关联任务：${currentTask}` : ''
  return [
    `【安全切换新会话指令（防上下文丢失）】${taskLine}`,
    `请严格按以下 3 步执行，不要强行中断正在进行的工作：`,
    `1. 先完成当前正在处理的任务并收口；`,
    `2. 将本会话的关键结论、已改文件清单、关键决策与待续事项精简落盘写入 \`${handoffFile}\`（控制在 800 字以内，必要时同步要点到 MEMORY.md）；`,
    `3. 确认落盘完成后，在本会话中执行 \`orca bot new-chat\` 开启全新会话，并在新会话首条消息中直接读取 \`${handoffFile}\` 继续推进后续工作。`
  ].join('\n')
}

/**
 * Build a graceful pause instruction: finish current task -> persist to disk -> pause.
 */
export function buildGracefulPausePrompt({ botName, handoffFile = 'HANDOFF_LATEST.md', currentTask } = {}) {
  const taskLine = currentTask ? `\n- 当前任务：${currentTask}` : ''
  return [
    `【人工暂停任务指令（安全落盘后暂停）】${taskLine}`,
    `请严格按以下步骤执行，防止丢失上下文：`,
    `1. 先完成当前正在进行的这一步工作（不要强行中断）；`,
    `2. 将当前进度、关键结论、已改文件与剩余待办写入 \`${handoffFile}\`；`,
    `3. 确认落盘完成后，**暂停推进后续任务并保持待命**，等待人工点击「继续」后再恢复。`
  ].join('\n')
}

/**
 * Build a resume instruction: read persisted handoff file and continue execution.
 */
export function buildResumePrompt({ botName, handoffFile = 'HANDOFF_LATEST.md', currentTask, topologyNote } = {}) {
  const taskLine = currentTask ? `\n- 上次任务：${currentTask}` : ''
  const topoLine = topologyNote ? `\n- 最新编排变更：${topologyNote}` : ''
  return [
    `【人工恢复任务指令】${taskLine}${topoLine}`,
    `请先读取 \`${handoffFile}\` 中已落盘的进度与结论，从上次暂停点继续推进任务；若期间人工调整了上下游协作关系，请按最新编排流转执行。`
  ].join('\n')
}

/**
 * Build a graceful topology change instruction: finish current work -> persist -> apply new links/nodes.
 */
export function buildTopologyChangePrompt({ botName, handoffFile = 'HANDOFF_LATEST.md', changesSummary } = {}) {
  return [
    `【人工编排拓扑调整通知（完成当前工作并落盘后生效）】`,
    `人工在 War Room 中调整了协作关系 / 框图节点：`,
    changesSummary || '（协作连线或节点配置已更新）',
    ``,
    `请严格按以下原则执行以防信息丢失：`,
    `1. 先完成当前手头正在进行的子任务，不要中途丢弃上下文；`,
    `2. 将当前阶段结论与产出路径落盘写入 \`${handoffFile}\`；`,
    `3. 落盘完成后，按上述最新的上下游连线与节点状态继续流转后续任务。`
  ].join('\n')
}

/**
 * Send a structured handoff message to a Bot's Home Chat via Orca CLI.
 */
export async function sendBotHandoff({ botId, botName, subject, body }, options = {}) {
  const targets = Array.from(new Set([botId, botName].filter(Boolean)))
  let lastErr = null
  for (const target of targets) {
    const res = await runOrcaJson(
      [
        'orchestration',
        'send',
        '--to',
        `bot:${target}`,
        '--type',
        'handoff',
        '--subject',
        subject,
        '--body',
        body
      ],
      options
    )
    if (res.ok) {
      return { ok: true, target: `bot:${target}`, data: res.data }
    }
    lastErr = res.error
  }
  return { ok: false, error: lastErr || 'handoff_send_failed' }
}

/**
 * Gracefully rotate a bot's long-running Home Chat:
 * sends a handoff instruction to finish the active task, persist conclusions to disk,
 * and open a fresh session via `orca bot new-chat` without losing context.
 */
export async function rotateBotChat({ botId, botName, botPath, currentTask }, options = {}) {
  const handoffFile = botPath ? `${botPath.replace(/\/+$/, '')}/HANDOFF_LATEST.md` : 'HANDOFF_LATEST.md'
  const handoffPrompt = buildGracefulRotatePrompt({ botName: botName || botId, handoffFile, currentTask })
  const res = await sendBotHandoff(
    {
      botId,
      botName,
      subject: '完成当前任务并落盘交接后新开会话',
      body: handoffPrompt
    },
    options
  )
  return {
    ...res,
    mode: 'graceful_handoff',
    handoffFile,
    handoffPrompt
  }
}

/**
 * Gracefully pause or resume a Bot's task execution.
 */
export async function pauseOrResumeBot({ botId, botName, botPath, currentTask, paused, topologyNote }, options = {}) {
  const handoffFile = botPath ? `${botPath.replace(/\/+$/, '')}/HANDOFF_LATEST.md` : 'HANDOFF_LATEST.md'
  const prompt = paused
    ? buildGracefulPausePrompt({ botName: botName || botId, handoffFile, currentTask })
    : buildResumePrompt({ botName: botName || botId, handoffFile, currentTask, topologyNote })
  const subject = paused ? '完成当前任务并落盘后暂停' : '读取落盘进度并继续执行任务'
  const res = await sendBotHandoff({ botId, botName, subject, body: prompt }, options)
  return {
    ...res,
    paused: Boolean(paused),
    handoffFile,
    prompt
  }
}

/**
 * Open and focus a Bot's chat session (or workspace/terminal) in the Orca desktop window
 * via CLI fallbacks when Host API is unavailable.
 */
export async function openBotSessionCli(
  { botId, workspaceId, workspacePath, terminalId, sessionId, targetMode = 'default' },
  options = {}
) {
  const attempts = []
  const cliOpts = { timeoutMs: 3500, ...options }

  if (terminalId) {
    const termRes = await runOrcaJson(['terminal', 'switch', '--terminal', String(terminalId)], cliOpts)
    if (termRes.ok) {
      return { ok: true, method: 'terminal_switch', terminalId: String(terminalId) }
    }
    attempts.push(`terminal switch: ${termRes.error}`)
  }

  if (targetMode === 'session' && sessionId) {
    const focusRes = await runOrcaJson(['agent', 'focus', String(sessionId)], cliOpts)
    if (focusRes.ok) {
      return { ok: true, method: 'agent_focus_cli', sessionId: String(sessionId) }
    }
    attempts.push(`agent focus: ${focusRes.error}`)

    if (botId) {
      const openChatRes = await runOrcaJson(
        ['bot', 'chats', 'open', String(sessionId), '--bot', botId, '--focus'],
        cliOpts
      )
      if (openChatRes.ok) {
        return { ok: true, method: 'bot_chats_open_exact', sessionId: String(sessionId) }
      }
      attempts.push(`bot chats open exact: ${openChatRes.error}`)
    }
  }

  if (workspaceId) {
    const actRes = await runOrcaJson(['worktree', 'activate', '--worktree', `id:${workspaceId}`], cliOpts)
    if (actRes.ok) {
      return { ok: true, method: 'worktree_activate_id' }
    }
    attempts.push(`worktree activate id: ${actRes.error}`)
  }

  if (workspacePath) {
    const actPathRes = await runOrcaJson(
      ['worktree', 'activate', '--worktree', `path:${workspacePath}`],
      cliOpts
    )
    if (actPathRes.ok) {
      return { ok: true, method: 'worktree_activate_path' }
    }
    attempts.push(`worktree activate path: ${actPathRes.error}`)
  }

  if (botId) {
    const chatsRes = await runOrcaJson(['bot', 'chats', '--bot', botId], cliOpts)
    if (chatsRes.ok) {
      const chats = extractArray(chatsRes.data, ['chats', 'items', 'result'])
      const targetChat =
        (sessionId && chats.find((c) => String(c?.id ?? c?.chatId ?? c?.sessionId ?? '') === String(sessionId))) ||
        chats.find((c) => c?.isHome || c?.home || c?.active) ||
        chats[0]
      const chatId = targetChat?.id ?? targetChat?.chatId ?? targetChat?.sessionId ?? null
      if (chatId) {
        const openRes = await runOrcaJson(
          ['bot', 'chats', 'open', String(chatId), '--bot', botId, '--focus'],
          cliOpts
        )
        if (openRes.ok) {
          return { ok: true, method: 'bot_chats_open', chatId: String(chatId) }
        }
        attempts.push(`bot chats open: ${openRes.error}`)
      }
    } else {
      attempts.push(`bot chats: ${chatsRes.error}`)
    }
  }

  return { ok: false, error: attempts.join(' | ') || 'no_target_specified' }
}
