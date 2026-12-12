import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  STARTER_ROLES,
  selectRolesForTask,
  validateDispatchContract,
  buildFileFirstSpec
} from '../src/shared/policy.mjs'
import {
  initTaskArtifactDir,
  appendHandoffEntry,
  listTaskArtifacts
} from '../src/worker/artifacts.mjs'

test('selectRolesForTask dynamically prunes roles by complexity and respects manual overrides', () => {
  const customRoles = [
    ...STARTER_ROLES,
    { id: 'dba', name: 'DBA', kind: 'specialist', minComplexity: 'large', enabled: true }
  ]

  const small = selectRolesForTask(customRoles, 'small')
  assert.deepEqual(
    small.selected.map((r) => r.id),
    ['dev', 'qa']
  )

  const smallWithManual = selectRolesForTask(customRoles, 'small', {
    includeRoleIds: ['dba'],
    excludeRoleIds: ['qa']
  })
  assert.deepEqual(
    smallWithManual.selected.map((r) => r.id),
    ['dev', 'dba']
  )
})

test('validateDispatchContract catches missing fields to prevent inter-bot ping-pong', () => {
  assert.equal(validateDispatchContract({ objective: 'Fix bug' }).ok, false)
  assert.deepEqual(validateDispatchContract({ objective: 'Fix bug' }).missing, ['scope', 'acceptance'])
  assert.equal(
    validateDispatchContract({
      objective: 'Fix login timeout',
      scope: 'src/auth.ts',
      acceptance: 'pnpm test passes'
    }).ok,
    true
  )
})

test('buildFileFirstSpec enforces shared 01-facts.md, file pointers, and lead digest-only rule', () => {
  const lead = STARTER_ROLES.find((r) => r.id === 'lead')
  const spec = buildFileFirstSpec({
    taskId: 'feat-101',
    role: lead,
    artifactDir: '.war-room/tasks/feat-101',
    objective: '验收登录改造',
    scope: 'src/auth/*',
    acceptance: '所有单测通过',
    upstreamFiles: ['.war-room/tasks/feat-101/roles/dev.md']
  })

  assert.match(spec, /01-facts\.md/)
  assert.match(spec, /禁止重复全仓扫描/)
  assert.match(spec, /严禁复述各角色全文/)
  assert.match(spec, /04-summary\.md/)
})

test('initTaskArtifactDir creates unified directory structure and truncates oversized handoff logs', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'war-room-artifacts-'))
  try {
    const res = await initTaskArtifactDir({
      workspacePath: tmpDir,
      taskId: 'Task #42 / Login',
      title: 'Login Fix',
      objective: 'Fix timeout',
      complexity: 'small',
      roles: [{ id: 'dev', name: '研发' }]
    })

    assert.equal(res.taskId, 'task-42-login')
    const listed = await listTaskArtifacts({ workspacePath: tmpDir, taskId: res.taskId })
    assert.equal(listed.exists, true)
    assert.ok(listed.files.some((f) => f.name === '01-facts.md'))
    assert.ok(listed.files.some((f) => f.name === '03-handoff-log.md'))

    const longSummary = 'A'.repeat(1200)
    const appended = await appendHandoffEntry({
      workspacePath: tmpDir,
      taskId: res.taskId,
      fromRole: '研发',
      toRole: '测试',
      summary: longSummary,
      artifactFiles: ['.war-room/tasks/task-42-login/roles/dev.md'],
      maxChars: 200
    })
    assert.equal(appended.truncated, true)
    const logText = await readFile(appended.logPath, 'utf8')
    assert.match(logText, /已按省 Token 策略截断/)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
