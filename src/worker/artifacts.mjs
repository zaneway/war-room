/**
 * Unified Task Artifact Directory Manager
 *
 * Enforces file-first handoffs across dynamic roles:
 * <workspacePath>/.war-room/tasks/<taskId>/
 *   ├── 00-brief.md
 *   ├── 01-facts.md
 *   ├── 02-decisions.md
 *   ├── 03-handoff-log.md
 *   ├── 04-summary.md
 *   └── roles/<roleId>.md
 */

import { mkdir, writeFile, readFile, appendFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

/**
 * Sanitize a task or role identifier for safe filesystem paths.
 */
export function sanitizeSegment(raw) {
  return String(raw ?? 'task')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'task'
}

/**
 * Initialize the unified artifact directory for a task without clobbering existing files.
 */
export async function initTaskArtifactDir({
  workspacePath,
  artifactRootDir = '.war-room/tasks',
  taskId,
  title,
  objective = '',
  scope = '',
  acceptance = '',
  complexity = 'medium',
  roles = []
}) {
  const safeTaskId = sanitizeSegment(taskId)
  const relativeDir = path.posix.join(artifactRootDir.replace(/\\/g, '/'), safeTaskId)
  const absDir = path.resolve(workspacePath, artifactRootDir, safeTaskId)
  const rolesDir = path.join(absDir, 'roles')

  await mkdir(rolesDir, { recursive: true })

  const now = new Date().toISOString()
  const templates = {
    '00-brief.md': [
      `# Task Brief: ${title || safeTaskId}`,
      '',
      `- **Task ID**: \`${safeTaskId}\``,
      `- **Complexity**: \`${complexity}\``,
      `- **Created At**: ${now}`,
      `- **Planned Roles**: ${roles.map((r) => r.name || r.id).join(' → ') || '（按实际工作动态分配）'}`,
      '',
      '## Objective',
      objective || '（待补充）',
      '',
      '## Scope',
      scope || '（待补充）',
      '',
      '## Acceptance Criteria',
      acceptance || '（待补充）',
      ''
    ].join('\n'),

    '01-facts.md': [
      `# Shared Repo Facts: ${safeTaskId}`,
      '',
      '> 共享事实账本：首个触达仓库的角色沉淀关键目录、核心文件、接口契约与构建测试命令；后续角色先读此文件，禁止各自重复全仓扫描。',
      '',
      '## Key Files & Modules',
      '- （待首个扫描角色补充）',
      '',
      '## Build / Test Commands',
      '- （待补充）',
      '',
      '## Known Constraints & Pitfalls',
      '- （待补充）',
      ''
    ].join('\n'),

    '02-decisions.md': [
      `# Decisions & Assumptions: ${safeTaskId}`,
      '',
      '> 记录已确认决策、人工拍板结论与非阻塞假设，避免 Bot 之间反复推翻或来回追问。',
      '',
      `| Time | Actor | Type | Decision / Assumption |`,
      `| :--- | :--- | :--- | :--- |`,
      ''
    ].join('\n'),

    '03-handoff-log.md': [
      `# Handoff & Interaction Log: ${safeTaskId}`,
      '',
      '> 统一记录全部角色间的精简交接摘要（单条 ≤ 800 字）与产物文件指针，替代长对话接力。',
      ''
    ].join('\n'),

    '04-summary.md': [
      `# Lead Acceptance Summary: ${safeTaskId}`,
      '',
      '> 负责人最终验收摘要：只写结论、改动文件指针、验证结果与风险项，严禁复述各角色全文。',
      '',
      '- **Status**: pending',
      '- **Changed Files**: ',
      '- **Verification**: ',
      '- **Risks / Follow-ups**: ',
      ''
    ].join('\n')
  }

  const createdFiles = []
  for (const [filename, content] of Object.entries(templates)) {
    const filePath = path.join(absDir, filename)
    if (!existsSync(filePath)) {
      await writeFile(filePath, content, 'utf8')
      createdFiles.push(path.posix.join(relativeDir, filename))
    }
  }

  return {
    taskId: safeTaskId,
    relativeDir,
    absDir,
    createdFiles
  }
}

/**
 * Append a bounded handoff entry to 03-handoff-log.md.
 */
export async function appendHandoffEntry({
  workspacePath,
  artifactRootDir = '.war-room/tasks',
  taskId,
  fromRole,
  toRole,
  summary,
  artifactFiles = [],
  maxChars = 800
}) {
  const safeTaskId = sanitizeSegment(taskId)
  const logPath = path.resolve(workspacePath, artifactRootDir, safeTaskId, '03-handoff-log.md')
  const trimmed = String(summary ?? '').trim()
  const clipped = trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…（已按省 Token 策略截断，详见产物文件）` : trimmed
  const pointers = artifactFiles.length > 0 ? artifactFiles.map((f) => `\`${f}\``).join(', ') : '无'

  const block = [
    `## ${new Date().toISOString()} | ${fromRole} → ${toRole || 'Next'}`,
    `- **产物指针**: ${pointers}`,
    '',
    clipped,
    ''
  ].join('\n')

  await appendFile(logPath, block, 'utf8')
  return { ok: true, truncated: trimmed.length > maxChars, logPath }
}

/**
 * Append a human decision or bounded assumption row to 02-decisions.md.
 */
export async function appendDecisionEntry({
  workspacePath,
  artifactRootDir = '.war-room/tasks',
  taskId,
  actor = 'Human',
  type = 'decision',
  content
}) {
  const safeTaskId = sanitizeSegment(taskId)
  const filePath = path.resolve(workspacePath, artifactRootDir, safeTaskId, '02-decisions.md')
  const clean = String(content ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
  if (!clean) return { ok: false, error: 'empty_decision' }

  const line = `| ${new Date().toISOString()} | ${actor} | ${type} | ${clean} |\n`
  await appendFile(filePath, line, 'utf8')
  return { ok: true, filePath }
}

/**
 * List all War Room task directories present in a workspace.
 */
export async function listWorkspaceTasks({ workspacePath, artifactRootDir = '.war-room/tasks' }) {
  const root = path.resolve(workspacePath, artifactRootDir)
  if (!existsSync(root)) return { exists: false, tasks: [] }

  const entries = await readdir(root, { withFileTypes: true })
  const tasks = entries
    .filter((e) => e.isDirectory())
    .map((e) => ({
      taskId: e.name,
      relativeDir: path.posix.join(artifactRootDir.replace(/\\/g, '/'), e.name)
    }))
    .sort((a, b) => b.taskId.localeCompare(a.taskId))

  return { exists: true, root, tasks }
}

/**
 * List existing artifact files for a task so the War Room UI can display direct links/previews.
 */
export async function listTaskArtifacts({ workspacePath, artifactRootDir = '.war-room/tasks', taskId }) {
  const safeTaskId = sanitizeSegment(taskId)
  const absDir = path.resolve(workspacePath, artifactRootDir, safeTaskId)
  if (!existsSync(absDir)) return { exists: false, files: [] }

  const files = []
  const topEntries = await readdir(absDir, { withFileTypes: true })
  for (const entry of topEntries) {
    if (entry.isFile()) {
      files.push({ name: entry.name, relativePath: entry.name })
    } else if (entry.isDirectory() && entry.name === 'roles') {
      const roleEntries = await readdir(path.join(absDir, 'roles'), { withFileTypes: true })
      for (const re of roleEntries) {
        if (re.isFile()) {
          files.push({ name: `roles/${re.name}`, relativePath: `roles/${re.name}` })
        }
      }
    }
  }
  files.sort((a, b) => a.name.localeCompare(b.name))
  return { exists: true, absDir, files }
}

/**
 * Read a bounded preview of a task artifact file.
 */
export async function readArtifactPreview({ workspacePath, artifactRootDir = '.war-room/tasks', taskId, relativePath, maxBytes = 32768 }) {
  const safeTaskId = sanitizeSegment(taskId)
  const baseDir = path.resolve(workspacePath, artifactRootDir, safeTaskId)
  const target = path.resolve(baseDir, relativePath)
  if (!target.startsWith(baseDir + path.sep)) {
    throw new Error('path_outside_artifact_dir')
  }
  const content = await readFile(target, 'utf8')
  return content.slice(0, maxBytes)
}

/**
 * Save edited content back to a task artifact file safely inside the task directory.
 */
export async function saveArtifactFile({ workspacePath, artifactRootDir = '.war-room/tasks', taskId, relativePath, content }) {
  const safeTaskId = sanitizeSegment(taskId)
  const baseDir = path.resolve(workspacePath, artifactRootDir, safeTaskId)
  const target = path.resolve(baseDir, relativePath)
  if (!target.startsWith(baseDir + path.sep)) {
    throw new Error('path_outside_artifact_dir')
  }
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, String(content ?? ''), 'utf8')
  return { ok: true, filePath: target, bytes: Buffer.byteLength(String(content ?? ''), 'utf8') }
}

/**
 * Lightweight repo pre-scan to auto-populate `01-facts.md` so downstream bots
 * do not repeatedly scan the entire repository.
 */
export async function populateRepoFacts({ workspacePath, artifactRootDir = '.war-room/tasks', taskId }) {
  const safeTaskId = sanitizeSegment(taskId)
  const baseDir = path.resolve(workspacePath, artifactRootDir, safeTaskId)
  const factsPath = path.join(baseDir, '01-facts.md')
  await mkdir(baseDir, { recursive: true })

  let topEntries = []
  try {
    const entries = await readdir(workspacePath, { withFileTypes: true })
    topEntries = entries
      .filter((e) => !e.name.startsWith('.git') && e.name !== 'node_modules' && e.name !== 'dist' && e.name !== 'build')
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort()
      .slice(0, 40)
  } catch {
    topEntries = []
  }

  const commands = []
  const stackHints = []

  const pkgPath = path.join(workspacePath, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
      stackHints.push(`Node.js / JS (${pkg.name || path.basename(workspacePath)})`)
      for (const [k, v] of Object.entries(pkg.scripts ?? {})) {
        commands.push(`- \`npm run ${k}\`: \`${v}\``)
      }
    } catch {
      // ignore malformed package.json
    }
  }
  if (existsSync(path.join(workspacePath, 'go.mod'))) {
    stackHints.push('Go module (`go.mod`)')
    commands.push('- `go test ./...`')
  }
  if (existsSync(path.join(workspacePath, 'pom.xml'))) {
    stackHints.push('Java Maven (`pom.xml`)')
    commands.push('- `mvn test`')
  }
  if (existsSync(path.join(workspacePath, 'pyproject.toml')) || existsSync(path.join(workspacePath, 'requirements.txt'))) {
    stackHints.push('Python')
    commands.push('- `pytest`')
  }

  const content = [
    `# Shared Repo Facts: ${safeTaskId}`,
    '',
    `> 自动预扫于 ${new Date().toISOString()}（供全部角色共享，禁止重复全仓扫描；如有新发现请增量补充）。`,
    '',
    '## Tech Stack & Workspace',
    `- **Workspace**: \`${workspacePath}\``,
    `- **Detected Stack**: ${stackHints.join(', ') || '通用项目'}`,
    '',
    '## Top-Level Structure',
    ...(topEntries.length > 0 ? topEntries.map((e) => `- \`${e}\``) : ['- （目录为空或不可读）']),
    '',
    '## Build / Test Commands',
    ...(commands.length > 0 ? commands : ['- （未检测到标准脚本，请首个执行角色补充）']),
    '',
    '## Known Constraints & Pitfalls',
    '- （按需增量补充关键接口契约、鉴权边界与已知坑点）',
    ''
  ].join('\n')

  await writeFile(factsPath, content, 'utf8')
  return { ok: true, filePath: factsPath, content }
}

/**
 * Synthesize a strict digest-only `04-summary.md` for the Lead role from
 * existing task artifacts without restating full role documents.
 */
export async function generateLeadDigest({ workspacePath, artifactRootDir = '.war-room/tasks', taskId }) {
  const safeTaskId = sanitizeSegment(taskId)
  const baseDir = path.resolve(workspacePath, artifactRootDir, safeTaskId)
  const summaryPath = path.join(baseDir, '04-summary.md')
  const listed = await listTaskArtifacts({ workspacePath, artifactRootDir, taskId: safeTaskId })
  const roleFiles = listed.files.filter((f) => f.relativePath.startsWith('roles/'))

  let decisionLines = []
  const decPath = path.join(baseDir, '02-decisions.md')
  if (existsSync(decPath)) {
    const raw = await readFile(decPath, 'utf8')
    decisionLines = raw
      .split('\n')
      .filter((l) => l.startsWith('| 20'))
      .slice(-8)
  }

  const rolePointers = []
  for (const rf of roleFiles) {
    const raw = await readFile(path.join(baseDir, rf.relativePath), 'utf8').catch(() => '')
    const firstContentLine = raw
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith('>'))
    rolePointers.push(`- \`${rf.relativePath}\`: ${firstContentLine ? firstContentLine.slice(0, 120) : '（已落盘）'}`)
  }

  const content = [
    `# Lead Acceptance Summary: ${safeTaskId}`,
    '',
    `> 生成于 ${new Date().toISOString()}（负责人摘要协议：仅结论、文件指针、验证结果与风险项，严禁复述全文）。`,
    '',
    '- **Status**: ready_for_review',
    `- **Task Dir**: \`${path.posix.join(artifactRootDir.replace(/\\/g, '/'), safeTaskId)}\``,
    '',
    '## Role Output Pointers',
    ...(rolePointers.length > 0 ? rolePointers : ['- （尚无 roles/*.md 产出文件）']),
    '',
    '## Key Decisions Recorded (02-decisions.md)',
    ...(decisionLines.length > 0 ? decisionLines : ['- （暂无已记录的人工裁决）']),
    '',
    '## Verification & Risks',
    '- **Verification**: （请核对测试/验证角色产物中的命令与通过记录）',
    '- **Risks / Follow-ups**: （无则填“无”）',
    ''
  ].join('\n')

  await writeFile(summaryPath, content, 'utf8')
  return { ok: true, filePath: summaryPath, content }
}
