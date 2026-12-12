import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { TokenUsageCollector } from '../src/worker/usage-collector.mjs'

test('TokenUsageCollector aggregates multi-provider JSONL logs by model, bot, and workspace', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'war-room-usage-'))
  try {
    const claudeDir = path.join(tmpHome, '.claude', 'projects', 'demo')
    const codexDir = path.join(tmpHome, '.codex', 'sessions')
    await mkdir(claudeDir, { recursive: true })
    await mkdir(codexDir, { recursive: true })

    // Claude-style JSONL with duplicate message.id (should deduplicate)
    const claudeLog = [
      JSON.stringify({
        sessionId: 'sess-dev-1',
        cwd: '/repo/payments',
        botName: '研发',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 1000,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: 4000,
            output_tokens: 300
          }
        }
      }),
      JSON.stringify({
        sessionId: 'sess-dev-1',
        cwd: '/repo/payments',
        botName: '研发',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 1000, output_tokens: 300 }
        }
      })
    ].join('\n')

    // Codex-style JSONL
    const codexLog = JSON.stringify({
      session_id: 'sess-qa-1',
      cwd: '/repo/payments',
      role: '测试',
      model: 'gpt-5-codex',
      usage: {
        input_tokens: 2000,
        cached_input_tokens: 1000,
        output_tokens: 400
      }
    })

    await writeFile(path.join(claudeDir, 's1.jsonl'), claudeLog, 'utf8')
    await writeFile(path.join(codexDir, 's2.jsonl'), codexLog, 'utf8')

    const collector = new TokenUsageCollector()
    const report = await collector.collect({
      homeDir: tmpHome,
      installedAgents: [
        { id: 'claude', name: 'Claude Code' },
        { id: 'codex', name: 'Codex' },
        { id: 'custom-bot', name: 'Custom CLI' }
      ],
      workspaces: [
        { workspaceId: 'ws-pay', displayName: 'payments-main', path: '/repo/payments', branch: 'main' }
      ],
      window: 'all'
    })

    assert.ok(report.updatedAt)
    assert.equal(report.sessionCount, 2)
    // Claude: 1000 + 500 + 4000 + 300 = 5800
    // Codex: input_tokens (2000) includes cached_input_tokens (1000) => 1000 + 1000 + 400 = 2400
    assert.equal(report.overview.totals.totalTokens, 5800 + 2400)
    assert.equal(report.overview.byModel.length, 2)
    assert.equal(report.byBot.length, 2)
    assert.equal(report.byWorkspace.length, 1)
    assert.equal(report.byWorkspace[0].workspaceName, 'payments-main')
    assert.equal(report.unavailableAgents.length, 1)
    assert.equal(report.unavailableAgents[0].id, 'custom-bot')
  } finally {
    await rm(tmpHome, { recursive: true, force: true })
  }
})

test('TokenUsageCollector parses multi-line Codex session_meta + turn_context and maps Orca Bots', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'war-room-codex-'))
  try {
    const codexDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '12')
    await mkdir(codexDir, { recursive: true })

    const botPath = path.join(tmpHome, '.orca', 'bots', 'bot-8')
    const codexMultiLine = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'codex-sess-8', cwd: botPath }
      }),
      JSON.stringify({
        type: 'turn_context',
        payload: { cwd: botPath, model: 'gpt-5.3-codex' }
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 8000,
              output_tokens: 500
            },
            total_token_usage: { total_tokens: 10500 }
          }
        }
      }),
      // Duplicate consecutive snapshot with same cumulative total_tokens — should be skipped
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 8000,
              output_tokens: 500
            },
            total_token_usage: { total_tokens: 10500 }
          }
        }
      })
    ].join('\n')

    await writeFile(path.join(codexDir, 'rollout-1.jsonl'), codexMultiLine, 'utf8')

    const collector = new TokenUsageCollector()
    const report = await collector.collect({
      homeDir: tmpHome,
      workspaces: [
        { id: 'ws-bot-8', name: '软件工程负责人', path: botPath, status: { unread: true } }
      ],
      window: 'all'
    })

    assert.equal(report.sessionCount, 1)
    assert.equal(report.overview.byModel.length, 1)
    assert.equal(report.overview.byModel[0].model, 'gpt-5.3-codex')
    assert.equal(report.overview.byModel[0].inputTokens, 2000)
    assert.equal(report.overview.byModel[0].cacheReadInputTokens, 8000)
    assert.equal(report.overview.byModel[0].outputTokens, 500)
    assert.equal(report.overview.byModel[0].totalTokens, 10500)
    assert.equal(report.byBot[0].bot, '软件工程负责人')
    assert.equal(report.byBot[0].isOrcaBot, true)
    assert.equal(report.byWorkspace[0].workspaceName, '软件工程负责人')
  } finally {
    await rm(tmpHome, { recursive: true, force: true })
  }
})

test('TokenUsageCollector computes Agent 5h/7d rolling windows, byTeam, and 1d/7d/30d multi-dim timeSeries', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'war-room-ts-'))
  try {
    const claudeDir = path.join(tmpHome, '.claude', 'projects', 'eng')
    await mkdir(claudeDir, { recursive: true })

    const nowMs = new Date('2026-12-12T10:30:00.000Z').getTime()
    const ts2hAgo = new Date(nowMs - 2 * 3600 * 1000).toISOString()
    const ts3dAgo = new Date(nowMs - 3 * 24 * 3600 * 1000).toISOString()
    const ts15dAgo = new Date(nowMs - 15 * 24 * 3600 * 1000).toISOString()

    const botPath = path.join(tmpHome, '.orca', 'bots', 'bot-dev')
    const log = [
      JSON.stringify({
        sessionId: 'sess-ts-1',
        cwd: botPath,
        timestamp: ts2hAgo,
        message: {
          id: 'm-2h',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 1000, output_tokens: 200 }
        }
      }),
      JSON.stringify({
        sessionId: 'sess-ts-1',
        cwd: botPath,
        timestamp: ts3dAgo,
        message: {
          id: 'm-3d',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 3000, output_tokens: 500 }
        }
      }),
      JSON.stringify({
        sessionId: 'sess-ts-1',
        cwd: botPath,
        timestamp: ts15dAgo,
        message: {
          id: 'm-15d',
          model: 'claude-opus-4-1',
          usage: { input_tokens: 5000, output_tokens: 1000 }
        }
      })
    ].join('\n')

    await writeFile(path.join(claudeDir, 'ts.jsonl'), log, 'utf8')

    const collector = new TokenUsageCollector()
    const report = await collector.collect({
      homeDir: tmpHome,
      nowMs,
      installedAgents: [
        { id: 'claude', name: 'Claude Code' },
        { id: 'codex', name: 'Codex' }
      ],
      workspaces: [
        { id: 'ws-dev', name: '软件研发', path: botPath }
      ],
      botTeamMap: { 'bot-dev': '软件工程团队', 软件研发: '软件工程团队' },
      window: '30d'
    })

    const claudeAgent = report.byAgent.find((a) => a.agentId === 'claude')
    const codexAgent = report.byAgent.find((a) => a.agentId === 'codex')
    assert.ok(claudeAgent)
    assert.ok(codexAgent)
    assert.equal(claudeAgent.tokens5h, 1200)
    assert.equal(claudeAgent.tokens7d, 1200 + 3500)
    assert.equal(claudeAgent.windowTokens, 1200 + 3500 + 6000)
    assert.equal(codexAgent.tokens5h, 0)
    assert.equal(codexAgent.tokens7d, 0)

    assert.equal(report.byTeam.length, 1)
    assert.equal(report.byTeam[0].team, '软件工程团队')
    assert.equal(report.byTeam[0].totalTokens, 10700)

    assert.equal(report.timeSeries['1d'].labels.length, 24)
    assert.equal(report.timeSeries['1d'].grandTotal, 1200)
    assert.equal(report.timeSeries['7d'].labels.length, 7)
    assert.equal(report.timeSeries['7d'].grandTotal, 4700)
    assert.equal(report.timeSeries['30d'].labels.length, 30)
    assert.equal(report.timeSeries['30d'].grandTotal, 10700)
    assert.equal(report.timeSeries['30d'].byDimension.team.series[0].key, '软件工程团队')
    assert.equal(report.timeSeries['30d'].byDimension.model.series.length, 2)
    assert.equal(report.timeSeries['30d'].byDimension.bot.series[0].key, '软件研发')
    assert.equal(report.timeSeries['30d'].byDimension.workspace.series[0].key, '软件研发')
    assert.equal(report.timeSeries['30d'].byDimension.agent.series[0].key, 'Claude Code')
  } finally {
    await rm(tmpHome, { recursive: true, force: true })
  }
})

test('TokenUsageCollector extracts official Codex rate_limits reset times and computes rolling 5h/7d recovery times', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'warroom-reset-'))
  try {
    const codexDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '12')
    const claudeDir = path.join(tmpHome, '.claude', 'projects', 'demo')
    await mkdir(codexDir, { recursive: true })
    await mkdir(claudeDir, { recursive: true })

    const nowMs = Date.parse('2026-12-12T10:00:00.000Z')
    const primaryResetSec = Math.floor((nowMs + 2.5 * 3600 * 1000) / 1000)
    const secondaryResetSec = Math.floor((nowMs + 4 * 24 * 3600 * 1000) / 1000)

    const codexLog = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'cx-rl', cwd: '/repo/app' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: new Date(nowMs - 30 * 60 * 1000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300 }
          },
          rate_limits: {
            plan_type: 'pro',
            primary: { used_percent: 42, window_minutes: 300, resets_at: primaryResetSec },
            secondary: { used_percent: 18, window_minutes: 10080, resets_at: secondaryResetSec }
          }
        }
      })
    ].join('\n')
    await writeFile(path.join(codexDir, 'cx-rl.jsonl'), codexLog, 'utf8')

    // Claude log without official rate_limits -> rolling 5h/7d recovery calculation
    const claudeEarliestMs = nowMs - 2 * 3600 * 1000
    const claudeLog = JSON.stringify({
      sessionId: 'cl-roll',
      cwd: '/repo/app',
      timestamp: new Date(claudeEarliestMs).toISOString(),
      message: {
        id: 'm-roll-1',
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 500, output_tokens: 200 }
      }
    })
    await writeFile(path.join(claudeDir, 'cl-roll.jsonl'), claudeLog + '\n', 'utf8')

    const collector = new TokenUsageCollector()
    const report = await collector.collect({
      homeDir: tmpHome,
      nowMs,
      window: 'all',
      installedAgents: [
        { id: 'codex', name: 'Codex' },
        { id: 'claude', name: 'Claude Code' }
      ]
    })

    const codex = report.byAgent.find((a) => a.agentId === 'codex')
    assert.ok(codex)
    assert.equal(codex.planType, 'pro')
    assert.equal(codex.reset5hSource, 'official')
    assert.equal(codex.usedPercent5h, 42)
    assert.equal(codex.remainingPercent5h, 58)
    assert.equal(Date.parse(codex.reset5hAt), primaryResetSec * 1000)
    assert.equal(codex.reset7dSource, 'official')
    assert.equal(codex.usedPercent7d, 18)
    assert.equal(codex.remainingPercent7d, 82)
    assert.equal(Date.parse(codex.reset7dAt), secondaryResetSec * 1000)

    const codexModel = report.overview.byModel.find((m) => m.model === 'gpt-5.3-codex')
    assert.ok(codexModel?.planQuota)
    assert.equal(codexModel.planQuota.remainingPercent5h, 58)
    assert.equal(codexModel.planQuota.remainingPercent7d, 82)

    const claude = report.byAgent.find((a) => a.agentId === 'claude')
    assert.ok(claude)
    assert.equal(claude.reset5hSource, 'rolling')
    assert.equal(Date.parse(claude.reset5hAt), claudeEarliestMs + 5 * 3600 * 1000)
    assert.equal(claude.reset7dSource, 'rolling')
    assert.equal(Date.parse(claude.reset7dAt), claudeEarliestMs + 7 * 24 * 3600 * 1000)
  } finally {
    await rm(tmpHome, { recursive: true, force: true })
  }
})

test('TokenUsageCollector detects terminal quota-exhausted sessions (including 0-token failures) and clears recovered sessions', async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'warroom-quota-block-'))
  try {
    const claudeDir = path.join(tmpHome, '.claude', 'projects', 'bots')
    await mkdir(claudeDir, { recursive: true })

    const nowMs = Date.parse('2026-12-12T10:00:00.000Z')
    const botBlockedPath = path.join(tmpHome, '.orca', 'bots', 'bot-blocked')
    const botRecoveredPath = path.join(tmpHome, '.orca', 'bots', 'bot-recovered')

    // 1. 0-token session that immediately hits a usage limit error
    const blockedLog = JSON.stringify({
      sessionId: 'sess-quota-0',
      cwd: botBlockedPath,
      timestamp: new Date(nowMs - 5 * 60 * 1000).toISOString(),
      isApiErrorMessage: true,
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: "You've hit your limit · resets 2pm (Asia/Shanghai)" }]
      }
    })
    await writeFile(path.join(claudeDir, 'blocked.jsonl'), blockedLog + '\n', 'utf8')

    // 2. Session that hit a rate limit earlier but later succeeded with output tokens
    const recoveredLog = [
      JSON.stringify({
        sessionId: 'sess-recovered',
        cwd: botRecoveredPath,
        timestamp: new Date(nowMs - 60 * 60 * 1000).toISOString(),
        type: 'error',
        error: { message: '429 rate_limit_error: usage limit reached' }
      }),
      JSON.stringify({
        sessionId: 'sess-recovered',
        cwd: botRecoveredPath,
        timestamp: new Date(nowMs - 10 * 60 * 1000).toISOString(),
        type: 'assistant',
        message: {
          id: 'm-ok-1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 400, output_tokens: 120 }
        }
      })
    ].join('\n')
    await writeFile(path.join(claudeDir, 'recovered.jsonl'), recoveredLog + '\n', 'utf8')

    const collector = new TokenUsageCollector()
    const report = await collector.collect({
      homeDir: tmpHome,
      nowMs,
      window: 'today',
      workspaces: [
        { id: 'ws-b1', name: '受限Bot', path: botBlockedPath },
        { id: 'ws-b2', name: '已恢复Bot', path: botRecoveredPath }
      ]
    })

    const blockedSess = report.allSessions.find((s) => s.sessionId === 'sess-quota-0')
    const recoveredSess = report.allSessions.find((s) => s.sessionId === 'sess-recovered')
    assert.ok(blockedSess, '0-token quota-blocked session should be retained in allSessions')
    assert.equal(blockedSess.quotaBlocked, true)
    assert.equal(blockedSess.botId, 'bot-blocked')
    assert.match(blockedSess.quotaErrorMessage, /hit your limit/i)

    assert.ok(recoveredSess)
    assert.equal(recoveredSess.quotaBlocked, false)
  } finally {
    await rm(tmpHome, { recursive: true, force: true })
  }
})
