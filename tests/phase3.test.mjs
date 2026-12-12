import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { buildTokenAlerts, buildSoulTemplates } from '../src/shared/policy.mjs'
import {
  initTaskArtifactDir,
  saveArtifactFile,
  populateRepoFacts,
  generateLeadDigest
} from '../src/worker/artifacts.mjs'

test('Phase 3: populateRepoFacts scans workspace stack/scripts into 01-facts.md', async () => {
  const tmpWs = await mkdtemp(path.join(os.tmpdir(), 'war-room-facts-'))
  try {
    await writeFile(
      path.join(tmpWs, 'package.json'),
      JSON.stringify({ name: 'demo-service', scripts: { test: 'node --test', build: 'tsc' } }),
      'utf8'
    )
    await initTaskArtifactDir({ workspacePath: tmpWs, taskId: 'task-facts', title: 'Facts Test' })

    const res = await populateRepoFacts({ workspacePath: tmpWs, taskId: 'task-facts' })
    assert.equal(res.ok, true)
    assert.match(res.content, /demo-service/)
    assert.match(res.content, /npm run test/)
    assert.match(res.content, /npm run build/)
  } finally {
    await rm(tmpWs, { recursive: true, force: true })
  }
})

test('Phase 3: saveArtifactFile and generateLeadDigest enforce digest-only 04-summary.md', async () => {
  const tmpWs = await mkdtemp(path.join(os.tmpdir(), 'war-room-digest-'))
  try {
    await initTaskArtifactDir({ workspacePath: tmpWs, taskId: 'task-digest', title: 'Digest Test' })

    const saved = await saveArtifactFile({
      workspacePath: tmpWs,
      taskId: 'task-digest',
      relativePath: 'roles/dev.md',
      content: '# Dev Output\n\n完成认证超时修复并补齐单测\n\n详细代码略...'
    })
    assert.equal(saved.ok, true)

    const digest = await generateLeadDigest({ workspacePath: tmpWs, taskId: 'task-digest' })
    assert.equal(digest.ok, true)
    const raw = await readFile(digest.filePath, 'utf8')
    assert.match(raw, /roles\/dev\.md/)
    assert.match(raw, /完成认证超时修复并补齐单测/)
    assert.doesNotMatch(raw, /详细代码略/)
  } finally {
    await rm(tmpWs, { recursive: true, force: true })
  }
})

test('Phase 3: buildTokenAlerts & buildSoulTemplates detect bloated sessions, lead share, and SOUL size', () => {
  const alerts = buildTokenAlerts({
    usage: {
      overview: { totals: { totalTokens: 100_000_000 } },
      topSessions: [
        {
          sessionId: 's-lead-1',
          bot: '软件工程负责人',
          botId: 'bot-8',
          workspaceName: '软件工程负责人',
          turns: 104,
          totalTokens: 17_266_875,
          cacheReadRatio: 0.942
        }
      ],
      byBot: [
        { bot: '软件工程负责人', totalTokens: 56_000_000 }
      ]
    },
    botHealth: [
      { botId: 'bot-4', name: '任务监控助理', soulEstTokens: 2800, soulWarn: true }
    ]
  })

  assert.equal(alerts.length, 3)
  assert.ok(alerts.some((a) => a.kind === 'bloated_session' && a.botId === 'bot-8'))
  assert.ok(alerts.some((a) => a.kind === 'lead_heavy'))
  assert.ok(alerts.some((a) => a.kind === 'soul_bloat' && a.botId === 'bot-4'))

  const templates = buildSoulTemplates({
    artifactRootDir: '.war-room/tasks',
    maxHandoffChars: 600,
    maxInterBotQuestions: 1,
    contextWarnTurns: 40
  })
  assert.match(templates.lead, /04-summary\.md/)
  assert.match(templates.lead, /600 字/)
  assert.match(templates.worker, /01-facts\.md/)
  assert.match(templates.worker, /02-decisions\.md/)
})

test('Regia UI: extractTaskDependencies normalizes dependsOn, blockedBy, object refs, and parentTaskId', async () => {
  const { extractTaskDependencies } = await import('../src/worker/index.mjs')

  const deps = extractTaskDependencies({
    dependsOn: ['task-a', { taskId: 'task-b' }],
    blockedByTaskIds: ['task-c', 'task-a'],
    depends_on: ['task-d'],
    parent_task_id: 'task-root'
  })

  assert.deepEqual(deps.dependsOn, ['task-a', 'task-b', 'task-d', 'task-c'])
  assert.equal(deps.parentTaskId, 'task-root')

  const empty = extractTaskDependencies({})
  assert.deepEqual(empty.dependsOn, [])
  assert.equal(empty.parentTaskId, null)
})

test('Team Grouping: isTeamGroupWorkspace distinguishes logical teams from individual bots', async () => {
  const { isTeamGroupWorkspace } = await import('../src/worker/index.mjs')

  assert.equal(isTeamGroupWorkspace('group-bot', '软件工程团队', 0), true)
  assert.equal(isTeamGroupWorkspace('group_ops', '运维小组', 0), true)
  assert.equal(isTeamGroupWorkspace('bot-8', '软件工程负责人', 1450), false)
  assert.equal(isTeamGroupWorkspace('bot', '个人秘书', 102), false)
})

test('Safe Rotation: buildGracefulRotatePrompt enforces finish-task -> persist -> new-chat handoff', async () => {
  const { buildGracefulRotatePrompt } = await import('../src/worker/orca-cli.mjs')
  const prompt = buildGracefulRotatePrompt({
    botName: '软件工程负责人',
    handoffFile: '/Users/demo/.orca/bots/bot-8/HANDOFF_LATEST.md',
    currentTask: '修复认证超时'
  })
  assert.match(prompt, /先完成当前正在处理的任务/)
  assert.match(prompt, /HANDOFF_LATEST\.md/)
  assert.match(prompt, /orca bot new-chat/)
  assert.match(prompt, /修复认证超时/)
})

test('Interactive Control: pause, resume, and topology-change prompts enforce safe disk handoff', async () => {
  const {
    buildGracefulPausePrompt,
    buildResumePrompt,
    buildTopologyChangePrompt
  } = await import('../src/worker/orca-cli.mjs')

  const pausePrompt = buildGracefulPausePrompt({
    botName: '软件研发工程师',
    handoffFile: '/tmp/bot-11/HANDOFF_LATEST.md',
    currentTask: '实现直角圆角折线'
  })
  assert.match(pausePrompt, /先完成当前正在进行的这一步工作/)
  assert.match(pausePrompt, /HANDOFF_LATEST\.md/)
  assert.match(pausePrompt, /暂停推进后续任务/)

  const resumePrompt = buildResumePrompt({
    botName: '软件研发工程师',
    handoffFile: '/tmp/bot-11/HANDOFF_LATEST.md',
    topologyNote: '新建连线：架构师 → 研发工程师'
  })
  assert.match(resumePrompt, /HANDOFF_LATEST\.md/)
  assert.match(resumePrompt, /继续推进任务/)
  assert.match(resumePrompt, /架构师 → 研发工程师/)

  const topoPrompt = buildTopologyChangePrompt({
    botName: '软件工程负责人',
    handoffFile: '/tmp/bot-8/HANDOFF_LATEST.md',
    changesSummary: '1. 关闭框图：测试工程师'
  })
  assert.match(topoPrompt, /先完成当前手头正在进行的子任务/)
  assert.match(topoPrompt, /HANDOFF_LATEST\.md/)
  assert.match(topoPrompt, /关闭框图：测试工程师/)
})
