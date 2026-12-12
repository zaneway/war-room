import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import activate, { deactivate } from '../src/worker/index.mjs'
import {
  initTaskArtifactDir,
  appendDecisionEntry,
  listWorkspaceTasks
} from '../src/worker/artifacts.mjs'

function createMockOrca() {
  const storage = new Map()
  const handlers = new Map()
  const commands = new Map()
  const statusUpdates = []

  const orca = {
    host: {
      async call(method, params = {}) {
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'workspace.list') {
          return { workspaces: [] }
        }
        if (method === 'statusBar.update') {
          statusUpdates.push(params)
          return { ok: true }
        }
        return {}
      }
    },
    panels: {
      handle(name, fn) {
        handlers.set(name, fn)
      }
    },
    commands: {
      register(id, fn) {
        commands.set(id, fn)
      }
    },
    on() {
      return () => {}
    }
  }

  return { orca, handlers, commands, statusUpdates }
}

test('Phase 2: appendDecisionEntry & listWorkspaceTasks maintain unified decision ledger', async () => {
  const tmpWs = await mkdtemp(path.join(os.tmpdir(), 'war-room-p2-'))
  try {
    await initTaskArtifactDir({
      workspacePath: tmpWs,
      taskId: 'feat-token-saver',
      title: 'Token Saver'
    })

    const dec = await appendDecisionEntry({
      workspacePath: tmpWs,
      taskId: 'feat-token-saver',
      actor: 'Human',
      type: 'decision',
      content: '小改动跳过安全评审，仅跑研发与测试'
    })
    assert.equal(dec.ok, true)

    const text = await readFile(dec.filePath, 'utf8')
    assert.match(text, /小改动跳过安全评审/)

    const listed = await listWorkspaceTasks({ workspacePath: tmpWs })
    assert.equal(listed.exists, true)
    assert.equal(listed.tasks.length, 1)
    assert.equal(listed.tasks[0].taskId, 'feat-token-saver')
  } finally {
    await rm(tmpWs, { recursive: true, force: true })
  }
})

test('Phase 2: Worker RPC handlers support createRunWithPlan (artifacts-only), node overrides, and recordDecision', async () => {
  const tmpWs = await mkdtemp(path.join(os.tmpdir(), 'war-room-rpc-'))
  const { orca, handlers } = createMockOrca()
  try {
    await activate(orca)

    // 1) Dynamic role plan + unified artifact initialization
    const createRes = await handlers.get('warroom.createRunWithPlan')({
      workspacePath: tmpWs,
      taskId: 'bug-login-502',
      title: 'Fix Login 502',
      objective: '修复登录回调 502 错误',
      scope: 'src/auth/callback.ts',
      acceptance: '回归单测全部通过',
      complexity: 'small',
      createInOrca: false
    })
    assert.equal(createRes.ok, true)
    assert.deepEqual(
      createRes.selectedRoles.map((r) => r.id),
      ['dev', 'qa']
    )
    assert.equal(createRes.artifactInfo.taskId, 'bug-login-502')

    // 2) Record human decision via RPC
    const decRes = await handlers.get('warroom.recordDecision')({
      workspacePath: tmpWs,
      taskId: 'bug-login-502',
      content: '保持现有 Cookie SameSite=Lax，不做跨域改动'
    })
    assert.equal(decRes.ok, true)

    // 3) Read artifact preview via RPC
    const preview = await handlers.get('warroom.readArtifact')({
      workspacePath: tmpWs,
      taskId: 'bug-login-502',
      relativePath: '02-decisions.md'
    })
    assert.equal(preview.ok, true)
    assert.match(preview.content, /SameSite=Lax/)

    // 4) Save node override (model downgrade + human gate)
    const ov = await handlers.get('warroom.updateNodeOverride')({
      runId: 'run-1',
      taskId: 'task-qa',
      patch: { model: 'sonnet-lite', effort: 'low', humanGate: true }
    })
    assert.equal(ov.ok, true)
    assert.equal(ov.override.model, 'sonnet-lite')
    assert.equal(ov.override.humanGate, true)
  } finally {
    await deactivate()
    await rm(tmpWs, { recursive: true, force: true })
  }
})

test('Phase 3: Worker discovers Orca Bots, audits SOUL.md size, surfaces unreadItems, and syncs roles', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises')
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'war-room-bots-'))
  const botDir = path.join(tmpRoot, '.orca', 'bots', 'bot-8')
  await mkdir(botDir, { recursive: true })
  // Write a >6KB SOUL.md to trigger soulWarn (> 2000 est tokens)
  await writeFile(path.join(botDir, 'SOUL.md'), '规'.repeat(3000), 'utf8')

  const storage = new Map()
  const handlers = new Map()
  const orca = {
    host: {
      async call(method, params = {}) {
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'workspace.list') {
          return {
            workspaces: [
              {
                id: 'ws-bot-8',
                name: '软件工程负责人',
                path: botDir,
                status: { state: 'inactive', unread: true, lastActivityAt: 1796800000000 }
              }
            ]
          }
        }
        if (method === 'agent.listSessions') return { sessions: [] }
        return {}
      }
    },
    panels: { handle: (name, fn) => handlers.set(name, fn) },
    commands: { register: () => {} },
    events: { on: () => ({ dispose() {} }) }
  }

  try {
    await activate(orca)
    assert.ok(handlers.has('warroom.loadOrchestration'))
    assert.ok(handlers.has('warroom.loadInstalledAgents'))
    assert.ok(handlers.has('warroom.loadUsage'))

    const snap = await handlers.get('warroom.getSnapshot')({ window: 'today' })
    assert.equal(snap.lazyMeta?.mode, 'core')
    assert.equal(snap.triage.unreadItems.length, 1)
    assert.equal(snap.triage.unreadItems[0].name, '软件工程负责人')
    assert.equal(snap.botHealth.length, 1)
    assert.equal(snap.botHealth[0].botId, 'bot-8')
    assert.equal(snap.botHealth[0].soulWarn, true)
    assert.equal(snap.botHealth[0].isRunning, false)

    // Verify mutation invalidates 2.5s snapshot cache immediately
    await handlers.get('warroom.saveTopology')({
      topology: { customEdges: [{ from: 'bot-8', to: 'bot-9' }] }
    })
    const snapAfterSave = await handlers.get('warroom.getSnapshot')({ window: 'today' })
    assert.equal(snapAfterSave.topology.customEdges.length, 1)
    assert.equal(snapAfterSave.topology.customEdges[0].to, 'bot-9')

    const syncRes = await handlers.get('warroom.syncRolesFromBots')({})
    assert.equal(syncRes.ok, true)
    assert.equal(syncRes.added, 1)
    assert.ok(syncRes.roles.some((r) => r.id === 'bot-8' && r.kind === 'router'))
  } finally {
    await deactivate()
    await rm(tmpRoot, { recursive: true, force: true })
  }
})
