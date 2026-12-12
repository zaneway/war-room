/**
 * Orca War Room Panel UI — Regia-Inspired Visuals + Full Phase 1–3 Orchestration
 * (Zero-build isolated frame module)
 *
 * Features:
 * - One-screen triage (Blocked/Waiting, Running, Ready, Token totals + UpdatedAt)
 * - Regia-inspired Bot Roster: circular avatars (real avatar.* or role monogram + live status dot) + live work content + SOUL health
 * - Topological SVG Causal / Dependency DAG Graph per Run:
 *   distinguishes explicit dependsOn, parentTaskId, and sequential fallback; click any node to highlight upstream causes & downstream effects
 * - Human-in-the-loop node drawer: Skip/Restore, Human Gate, Reassign Agent/Model/Effort, File-First Spec & Dispatch, Insert New Node
 * - Dynamic Task Planner, Artifact Explorer & Decision Recorder, Multi-dimensional Token Usage Telemetry
 */

const state = {
  activeTab: 'board',
  usageWindow: 'today',
  usageChartRange: '7d', // '1d' | '7d' | '30d'
  usageChartDim: 'model', // 'model' | 'bot' | 'team' | 'workspace' | 'agent'
  usageDetailDim: 'all', // 'all' | 'model' | 'bot' | 'team' | 'workspace' | 'sessions'
  usageHiddenSeries: {}, // { [dim]: { [key]: true } }
  snapshot: null,
  loading: false,
  error: null,
  toast: '',
  // Phase 2 & 3 UI state
  showPlanner: false,
  plannerComplexity: 'small',
  plannerSelectedRoleIds: null,
  selectedNode: null, // { runId, taskId }
  draftSpec: '',
  insertTargetRunId: null,
  hideDoneRuns: {}, // { [runId]: boolean }
  // Regia-inspired visual modes
  botViewMode: 'cards', // 'cards' | 'table'
  selectedTeamTab: 'all', // 'all' | 'team:<botId>' | 'solo'
  showAddNodeForm: false,
  teamZooms: {}, // { [teamKey]: 0.4 ~ 1.5 }
  draftTopology: null, // unsaved team topology draft (null = clean)
  draftChangeLogs: [],
  runViewMode: {}, // { [runId]: 'dag' | 'list' }
  // Artifact explorer state
  artifactWorkspacePath: '',
  workspaceTasks: [],
  selectedArtifactTaskId: '',
  artifactFiles: [],
  selectedArtifactFile: '',
  artifactContent: '',
  // Lazy loading state (core homepage first; secondary sections & non-active tabs load on demand)
  lazy: {
    usageLoading: false,
    usageLoadedWindow: null,
    orchExpanded: false,
    orchLoading: false,
    orchLoaded: false,
    alertsExpanded: false,
    agentsLoading: false,
    agentsLoaded: false
  }
}

let lastDragEndedAt = 0

/** @type {Map<string, ReturnType<typeof computeCausalGraph>>} */
const lastGraphsByRun = new Map()
let dagResizeObserver = null

function getOrca() {
  return typeof window !== 'undefined' ? window.orca : null
}

async function callWorker(name, input = {}) {
  const orca = getOrca()
  if (!orca?.host?.call) {
    throw new Error('window.orca unavailable (open inside Orca desktop app)')
  }
  // Strip undefined properties so Orca's strict JSON schema validator for plugin.request never rejects input
  const cleanInput = input && typeof input === 'object' ? JSON.parse(JSON.stringify(input)) : {}
  const res = await orca.host.call('plugin.request', { name, input: cleanInput })
  return res?.output ?? res
}

function showToast(msg) {
  state.toast = msg
  const bar = document.getElementById('toast-bar')
  if (!bar) return
  if (!msg) {
    bar.classList.add('hidden')
    bar.textContent = ''
    return
  }
  bar.textContent = msg
  bar.classList.remove('hidden')
  setTimeout(() => {
    if (state.toast === msg) showToast('')
  }, 4500)
}

function formatTokens(n) {
  const val = Number(n) || 0
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`
  if (val >= 1_000) return `${(val / 1_000).toFixed(1)}k`
  return String(val)
}

function formatTime(iso) {
  if (!iso) return '--:--'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '--:--'
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function formatRelativeTime(ts) {
  if (!ts) return ''
  const ms = typeof ts === 'number' ? ts : new Date(ts).getTime()
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)} 天前`
  return new Date(ms).toLocaleDateString()
}

function getRemainingTone(remPct) {
  if (remPct == null) return { text: '', bar: '' }
  if (remPct <= 15) return { text: 'rem-danger', bar: 'bar-rem-danger' }
  if (remPct <= 40) return { text: 'rem-warn', bar: 'bar-rem-warn' }
  return { text: 'rem-ok', bar: 'bar-rem-ok' }
}

function formatQuotaResetHtml(resetAtIso, source, period = '5h') {
  if (!resetAtIso) {
    return `<div class="agent-reset-hint"><span>${period === '5h' ? '5h 窗暂无消耗（满额）' : '7d 窗暂无消耗'}</span></div>`
  }
  const ms = new Date(resetAtIso).getTime()
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const diffMs = ms - Date.now()
  if (diffMs <= 0) {
    return `<div class="agent-reset-hint"><span>⏱ 窗口已重置</span></div>`
  }
  const totalMin = Math.ceil(diffMs / 60000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  let countdown = ''
  if (days > 0) countdown = `${days}天${hours}小时后`
  else if (hours > 0) countdown = `${hours}小时${mins}分后`
  else countdown = `${mins}分钟后`

  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const clock =
    period === '7d' || days > 0
      ? `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`
      : `${hh}:${mm}`
  const isOfficial = source === 'official'
  const tag = isOfficial ? '官方重置' : '滚动预计'
  const title = isOfficial
    ? `来自本地日志中的官方 Plan 额度重置时间戳（${d.toLocaleString()}）`
    : `按当前 ${period === '5h' ? '5 小时' : '7 天'} 滚动窗口内最早一次消耗推算的额度开始恢复时间（${d.toLocaleString()}）`

  return `<div class="agent-reset-hint" title="${esc(title)}">
    <span class="${isOfficial ? 'agent-reset-official' : ''}">⏱ ${countdown}恢复 (${clock})</span>
    <span>${tag}</span>
  </div>`
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function hashColor(name) {
  const label = String(name ?? '')
  if (/负责人|主管|组长|lead|router/i.test(label)) return '#6366f1'
  if (/团队|group/i.test(label)) return '#3b82f6'
  if (/需求|产品|analyst/i.test(label)) return '#06b6d4'
  if (/架构|architect/i.test(label)) return '#8b5cf6'
  if (/研发|开发|dev|coder/i.test(label)) return '#10b981'
  if (/测试|qa|验证/i.test(label)) return '#f59e0b'
  if (/安全|审计|sec/i.test(label)) return '#f43f5e'
  if (/因果|研究|点子|收集/i.test(label)) return '#0ea5e9'
  let hash = 0
  for (let i = 0; i < label.length; i += 1) {
    hash = (hash * 31 + label.charCodeAt(i)) >>> 0
  }
  const hue = hash % 360
  return `hsl(${hue}, 58%, 42%)`
}

function getAvatarGlyph(name) {
  const raw = String(name ?? 'Bot').trim()
  if (!raw) return 'B'
  // Strip common prefix like "软件工程" or "软件" so role avatars are distinct at a glance
  const stripped = raw
    .replace(/^软件工程/, '')
    .replace(/^软件/, '')
    .replace(/^信息安全领域[-·\s]*/, '')
    .trim()
  const base = stripped || raw
  if (/[\u4e00-\u9fff]/.test(base)) {
    return base.slice(0, 2)
  }
  const parts = base.split(/[\s._-]+/).filter(Boolean)
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
  return base.slice(0, 2).toUpperCase()
}

function isBlockedStatus(status) {
  const st = String(status ?? '').toLowerCase()
  return [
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
  ].includes(st)
}

function getStatusDotClass(status, unread) {
  const st = String(status ?? '').toLowerCase()
  if (isBlockedStatus(st)) return 'dot-blocked'
  if (unread) return 'dot-unread'
  if (st === 'running' || st === 'working' || st === 'generating' || st === 'active') return 'dot-running'
  if (st === 'ready' || st === 'done' || st === 'completed') return 'dot-ready'
  return ''
}

function renderAvatar({ name, avatarDataUrl, status, unread, size = 'md' }) {
  const cls = size === 'sm' ? 'avatar avatar-sm' : 'avatar'
  const dotCls = getStatusDotClass(status, unread)
  const bg = hashColor(name)
  const inner = avatarDataUrl
    ? `<img src="${esc(avatarDataUrl)}" alt="${esc(name)}" />`
    : `<span>${esc(getAvatarGlyph(name))}</span>`
  return `<span class="${cls}" style="background:${avatarDataUrl ? 'transparent' : bg}" title="${esc(name)}">
    ${inner}
    <span class="avatar-dot ${dotCls}"></span>
  </span>`
}

function findBotForLabel(snap, label) {
  if (!label || !snap?.botHealth) return null
  const lower = String(label).toLowerCase()
  return (
    snap.botHealth.find(
      (b) =>
        b.name.toLowerCase() === lower ||
        b.botId.toLowerCase() === lower ||
        lower.includes(b.name.toLowerCase())
    ) ?? null
  )
}

/**
 * Compute top-to-bottom hierarchical tiers, edges, and upstream/downstream causal maps.
 * - Uses explicit `dependsOn` (solid blue) and `parentTaskId` (dashed purple) whenever present.
 * - When a Run has no explicit dependencies from Orca CLI, derives a clean top-to-bottom
 *   execution stage hierarchy (done -> running/ready/blocked -> pending) and labels it clearly.
 */
function computeCausalGraph(nodes) {
  const nodeMap = new Map(nodes.map((n) => [n.taskId, n]))
  const edges = []
  const edgeKeys = new Set()

  const addEdge = (from, to, kind) => {
    if (!from || !to || from === to) return
    if (!nodeMap.has(from) || !nodeMap.has(to)) return
    const key = `${from}->${to}`
    if (edgeKeys.has(key)) return
    edgeKeys.add(key)
    edges.push({ from, to, kind })
  }

  for (const n of nodes) {
    for (const dep of n.dependsOn ?? []) {
      addEdge(String(dep), n.taskId, 'depends')
    }
    if (n.parentTaskId) {
      addEdge(String(n.parentTaskId), n.taskId, 'parent')
    }
  }

  const hasExplicitEdges = edges.length > 0
  let layers = []
  let tierLabels = []

  if (hasExplicitEdges) {
    const parentsMapTmp = new Map(nodes.map((n) => [n.taskId, []]))
    const childrenMapTmp = new Map(nodes.map((n) => [n.taskId, []]))
    const inDegree = new Map(nodes.map((n) => [n.taskId, 0]))

    for (const e of edges) {
      childrenMapTmp.get(e.from)?.push(e.to)
      parentsMapTmp.get(e.to)?.push(e.from)
      inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1)
    }

    const level = new Map()
    const queue = []
    for (const n of nodes) {
      if ((inDegree.get(n.taskId) ?? 0) === 0) {
        level.set(n.taskId, 0)
        queue.push(n.taskId)
      }
    }

    let head = 0
    while (head < queue.length) {
      const cur = queue[head++]
      const curLvl = level.get(cur) ?? 0
      for (const nxt of childrenMapTmp.get(cur) ?? []) {
        const nextLvl = Math.max(level.get(nxt) ?? 0, curLvl + 1)
        level.set(nxt, nextLvl)
        const rem = (inDegree.get(nxt) ?? 1) - 1
        inDegree.set(nxt, rem)
        if (rem === 0) queue.push(nxt)
      }
    }

    for (const n of nodes) {
      if (!level.has(n.taskId)) {
        const maxParent = Math.max(
          -1,
          ...(parentsMapTmp.get(n.taskId) ?? []).map((p) => level.get(p) ?? -1)
        )
        level.set(n.taskId, maxParent + 1)
      }
    }

    for (const n of nodes) {
      const idx = level.get(n.taskId) ?? 0
      while (layers.length <= idx) layers.push([])
      layers[idx].push(n)
    }
    tierLabels = layers.map((_, idx) =>
      idx === 0 ? 'L1 · 根任务 / 上游前置' : idx === layers.length - 1 ? `L${idx + 1} · 下游交付 / 汇聚` : `L${idx + 1} · 中间执行层`
    )
  } else if (nodes.length > 1) {
    const doneNodes = nodes.filter((n) => n.state === 'done' || n.state === 'skipped')
    const activeNodes = nodes.filter(
      (n) => n.state === 'running' || n.state === 'blocked' || n.state === 'ready'
    )
    const pendingNodes = nodes.filter((n) => n.state === 'pending')

    const buckets = [
      { label: '已完成前置阶段', list: doneNodes },
      { label: '当前执行 / 就绪阶段', list: activeNodes },
      { label: '待上游解锁阶段', list: pendingNodes }
    ].filter((b) => b.list.length > 0)

    if (buckets.length >= 2) {
      for (let idx = 0; idx < buckets.length; idx += 1) {
        layers.push(buckets[idx].list)
        tierLabels.push(`L${idx + 1} · ${buckets[idx].label}`)
      }
    } else {
      const chunkSize = nodes.length <= 3 ? 1 : 2
      for (let i = 0; i < nodes.length; i += chunkSize) {
        layers.push(nodes.slice(i, i + chunkSize))
        tierLabels.push(`L${layers.length} · 阶段 ${layers.length}`)
      }
    }

    for (let l = 0; l < layers.length - 1; l += 1) {
      const upper = layers[l]
      const lower = layers[l + 1]
      const sources = upper.length <= 3 ? upper : [upper[0], upper[upper.length - 1]]
      for (const src of sources) {
        for (const dst of lower) {
          addEdge(src.taskId, dst.taskId, 'stage')
        }
      }
    }
  } else if (nodes.length === 1) {
    layers = [[nodes[0]]]
    tierLabels = ['L1 · 单节点任务']
  }

  const parentsMap = new Map(nodes.map((n) => [n.taskId, []]))
  const childrenMap = new Map(nodes.map((n) => [n.taskId, []]))
  for (const e of edges) {
    childrenMap.get(e.from)?.push(e.to)
    parentsMap.get(e.to)?.push(e.from)
  }

  const collectReachable = (startId, adjMap) => {
    const visited = new Set()
    const stack = [...(adjMap.get(startId) ?? [])]
    while (stack.length > 0) {
      const cur = stack.pop()
      if (visited.has(cur) || cur === startId) continue
      visited.add(cur)
      for (const nxt of adjMap.get(cur) ?? []) {
        if (!visited.has(nxt)) stack.push(nxt)
      }
    }
    return visited
  }

  return {
    layers,
    tierLabels,
    edges,
    hasExplicitEdges,
    nodeMap,
    parentsMap,
    childrenMap,
    getCauses: (taskId) => collectReachable(taskId, parentsMap),
    getEffects: (taskId) => collectReachable(taskId, childrenMap)
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v))
  }
  return el
}

function getStageZoom(stage) {
  const canvas = stage?.closest?.('[data-zoom-canvas]')
  const z = Number(canvas?.dataset?.zoom)
  return Number.isFinite(z) && z > 0 ? z : 1
}

function syncTeamCanvasBounds(stage) {
  if (!stage) return
  const z = getStageZoom(stage)
  const sr = stage.getBoundingClientRect()
  if (sr.width === 0 || sr.height === 0) return

  const content = stage.querySelector('.team-tree-content')
  const baseW = content ? content.offsetWidth : stage.clientWidth
  const baseH = content ? content.offsetHeight : stage.clientHeight

  let maxRight = 0
  let maxBottom = 0
  let hasDraggedCard = false
  stage.querySelectorAll('.bot-card[data-node-bot-id]').forEach((card) => {
    if (card.style.transform && card.style.transform !== 'none') {
      hasDraggedCard = true
    }
    const cr = card.getBoundingClientRect()
    const right = (cr.right - sr.left) / z
    const bottom = (cr.bottom - sr.top) / z
    if (right > maxRight) maxRight = right
    if (bottom > maxBottom) maxBottom = bottom
  })

  // Only expand stage dimensions when a dragged card actually extends past the natural grid bounds
  const nextMinW = hasDraggedCard && maxRight > baseW + 2 ? `${Math.ceil(maxRight + 24)}px` : ''
  const nextMinH = hasDraggedCard && maxBottom > baseH + 2 ? `${Math.ceil(maxBottom + 24)}px` : ''

  if (stage.style.minWidth !== nextMinW) {
    stage.style.minWidth = nextMinW
  }
  if (stage.style.minHeight !== nextMinH) {
    stage.style.minHeight = nextMinH
  }
}

function syncZoomSizers() {
  document.querySelectorAll('.team-tree-stage[data-team-key]').forEach((stage) => {
    syncTeamCanvasBounds(stage)
  })
  document.querySelectorAll('.team-canvas-inner[data-zoom]').forEach((canvas) => {
    const sizer = canvas.parentElement
    if (!sizer || !sizer.classList.contains('team-canvas-sizer')) return
    const z = Number(canvas.dataset.zoom) || 1
    const stage = canvas.querySelector('.team-tree-stage')
    const contentW = Math.max(canvas.offsetWidth, stage ? stage.offsetWidth : 0)
    const contentH = Math.max(canvas.offsetHeight, stage ? stage.offsetHeight : 0)

    if (Math.abs(z - 1) < 0.001) {
      const nextW = contentW > canvas.offsetWidth + 2 ? `${Math.ceil(contentW)}px` : ''
      if (sizer.style.width !== nextW) sizer.style.width = nextW
      if (sizer.style.height !== '') sizer.style.height = ''
      return
    }
    const nextH = contentH > 0 ? `${Math.ceil(contentH * z)}px` : ''
    if (sizer.style.height !== nextH) sizer.style.height = nextH
    const scaledW = Math.ceil(contentW * z)
    const vpWidth = sizer.parentElement?.clientWidth || 0
    const nextW = z > 1 || scaledW > vpWidth + 2 ? `${scaledW}px` : ''
    if (sizer.style.width !== nextW) sizer.style.width = nextW
  })
}

function buildRoundedPolyline(pts, radius = 10) {
  const f = (n) => Math.round(n * 10) / 10
  // Remove consecutive duplicate points
  const clean = []
  for (const p of pts) {
    const prev = clean[clean.length - 1]
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.5) {
      clean.push(p)
    }
  }
  if (clean.length < 2) return ''
  if (clean.length === 2) {
    return `M ${f(clean[0][0])} ${f(clean[0][1])} L ${f(clean[1][0])} ${f(clean[1][1])}`
  }
  const segs = [`M ${f(clean[0][0])} ${f(clean[0][1])}`]
  for (let i = 1; i < clean.length - 1; i++) {
    const [px, py] = clean[i - 1]
    const [cx, cy] = clean[i]
    const [nx, ny] = clean[i + 1]
    const len1 = Math.hypot(cx - px, cy - py)
    const len2 = Math.hypot(nx - cx, ny - cy)
    const r = Math.min(radius, len1 / 2, len2 / 2)
    if (r < 1) {
      segs.push(`L ${f(cx)} ${f(cy)}`)
      continue
    }
    const bx = cx - ((cx - px) / len1) * r
    const by = cy - ((cy - py) / len1) * r
    const ax = cx + ((nx - cx) / len2) * r
    const ay = cy + ((ny - cy) / len2) * r
    segs.push(`L ${f(bx)} ${f(by)}`)
    segs.push(`Q ${f(cx)} ${f(cy)} ${f(ax)} ${f(ay)}`)
  }
  const last = clean[clean.length - 1]
  segs.push(`L ${f(last[0])} ${f(last[1])}`)
  return segs.join(' ')
}

function computeSmartAnchorPair(r1, r2, stageRect, zoom = 1) {
  const z = zoom > 0 ? zoom : 1
  const toLocal = (r) => {
    const left = (r.left - stageRect.left) / z
    const top = (r.top - stageRect.top) / z
    const width = r.width / z
    const height = r.height / z
    return {
      left,
      top,
      right: left + width,
      bottom: top + height,
      cx: left + width / 2,
      cy: top + height / 2
    }
  }
  const b1 = toLocal(r1)
  const b2 = toLocal(r2)

  // 1) Target clearly below Source -> bottom to top
  if (b2.top >= b1.bottom - 10) {
    return {
      a1: { x: b1.cx, y: b1.bottom, side: 'bottom' },
      a2: { x: b2.cx, y: b2.top, side: 'top' }
    }
  }
  // 2) Target clearly above Source -> top to bottom
  if (b2.bottom <= b1.top + 10) {
    return {
      a1: { x: b1.cx, y: b1.top, side: 'top' },
      a2: { x: b2.cx, y: b2.bottom, side: 'bottom' }
    }
  }
  // 3) Target clearly to the right of Source -> right to left
  if (b2.left >= b1.right - 10) {
    return {
      a1: { x: b1.right, y: b1.cy, side: 'right' },
      a2: { x: b2.left, y: b2.cy, side: 'left' }
    }
  }
  // 4) Target clearly to the left of Source -> left to right
  if (b2.right <= b1.left + 10) {
    return {
      a1: { x: b1.left, y: b1.cy, side: 'left' },
      a2: { x: b2.right, y: b2.cy, side: 'right' }
    }
  }
  // 5) Overlapping fallback: pick dominant axis
  const dx = b2.cx - b1.cx
  const dy = b2.cy - b1.cy
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { a1: { x: b1.right, y: b1.cy, side: 'right' }, a2: { x: b2.left, y: b2.cy, side: 'left' } }
      : { a1: { x: b1.left, y: b1.cy, side: 'left' }, a2: { x: b2.right, y: b2.cy, side: 'right' } }
  }
  return dy >= 0
    ? { a1: { x: b1.cx, y: b1.bottom, side: 'bottom' }, a2: { x: b2.cx, y: b2.top, side: 'top' } }
    : { a1: { x: b1.cx, y: b1.top, side: 'top' }, a2: { x: b2.cx, y: b2.bottom, side: 'bottom' } }
}

function buildSmartOrthogonalPath(a1, a2, radius = 10, laneOffset = 0) {
  const { x: x1, y: y1, side: s1 } = a1
  const { x: x2, y: y2, side: s2 } = a2
  const stub = 16

  if (s1 === 'bottom' && s2 === 'top') {
    if (Math.abs(x2 - x1) < 2 && y2 >= y1) return buildRoundedPolyline([[x1, y1], [x2, y2]], radius)
    if (y2 >= y1 + 12) {
      const midY = Math.max(y1 + 8, Math.min(y2 - 8, (y1 + y2) / 2 + laneOffset))
      return buildRoundedPolyline([[x1, y1], [x1, midY], [x2, midY], [x2, y2]], radius)
    }
    const midX = Math.abs(x2 - x1) < 24 ? x1 + 36 : (x1 + x2) / 2
    return buildRoundedPolyline([[x1, y1], [x1, y1 + stub], [midX, y1 + stub], [midX, y2 - stub], [x2, y2 - stub], [x2, y2]], radius)
  }

  if (s1 === 'top' && s2 === 'bottom') {
    if (Math.abs(x2 - x1) < 2 && y2 <= y1) return buildRoundedPolyline([[x1, y1], [x2, y2]], radius)
    if (y2 <= y1 - 12) {
      const midY = Math.min(y1 - 8, Math.max(y2 + 8, (y1 + y2) / 2 + laneOffset))
      return buildRoundedPolyline([[x1, y1], [x1, midY], [x2, midY], [x2, y2]], radius)
    }
    const midX = Math.abs(x2 - x1) < 24 ? x1 + 36 : (x1 + x2) / 2
    return buildRoundedPolyline([[x1, y1], [x1, y1 - stub], [midX, y1 - stub], [midX, y2 + stub], [x2, y2 + stub], [x2, y2]], radius)
  }

  if (s1 === 'right' && s2 === 'left') {
    if (Math.abs(y2 - y1) < 2 && x2 >= x1) return buildRoundedPolyline([[x1, y1], [x2, y2]], radius)
    if (x2 >= x1 + 12) {
      const midX = Math.max(x1 + 8, Math.min(x2 - 8, (x1 + x2) / 2 + laneOffset))
      return buildRoundedPolyline([[x1, y1], [midX, y1], [midX, y2], [x2, y2]], radius)
    }
    const midY = Math.abs(y2 - y1) < 24 ? y1 + 36 : (y1 + y2) / 2
    return buildRoundedPolyline([[x1, y1], [x1 + stub, y1], [x1 + stub, midY], [x2 - stub, midY], [x2 - stub, y2], [x2, y2]], radius)
  }

  if (s1 === 'left' && s2 === 'right') {
    if (Math.abs(y2 - y1) < 2 && x2 <= x1) return buildRoundedPolyline([[x1, y1], [x2, y2]], radius)
    if (x2 <= x1 - 12) {
      const midX = Math.min(x1 - 8, Math.max(x2 + 8, (x1 + x2) / 2 + laneOffset))
      return buildRoundedPolyline([[x1, y1], [midX, y1], [midX, y2], [x2, y2]], radius)
    }
    const midY = Math.abs(y2 - y1) < 24 ? y1 + 36 : (y1 + y2) / 2
    return buildRoundedPolyline([[x1, y1], [x1 - stub, y1], [x1 - stub, midY], [x2 + stub, midY], [x2 + stub, y2], [x2, y2]], radius)
  }

  return buildRoundedOrthogonalPath(x1, y1, x2, y2, radius, laneOffset)
}

function buildRoundedOrthogonalPath(x1, y1, x2, y2, radius = 10, laneOffset = 0) {
  const dx = x2 - x1
  const dy = y2 - y1
  const f = (n) => Math.round(n * 10) / 10

  // Nearly aligned vertically going downward
  if (Math.abs(dx) < 2 && dy >= 0) {
    return `M ${f(x1)} ${f(y1)} L ${f(x2)} ${f(y2)}`
  }

  // Standard downward 90-degree orthogonal route with 2 rounded corners
  if (dy >= 12) {
    const rawMidY = y1 + dy * 0.5 + laneOffset
    const midY = Math.max(y1 + 8, Math.min(y2 - 8, rawMidY))
    const dirX = dx >= 0 ? 1 : -1
    const r = Math.max(
      2,
      Math.min(radius, Math.abs(dx) / 2, Math.abs(midY - y1), Math.abs(y2 - midY))
    )
    return [
      `M ${f(x1)} ${f(y1)}`,
      `L ${f(x1)} ${f(midY - r)}`,
      `Q ${f(x1)} ${f(midY)} ${f(x1 + dirX * r)} ${f(midY)}`,
      `L ${f(x2 - dirX * r)} ${f(midY)}`,
      `Q ${f(x2)} ${f(midY)} ${f(x2)} ${f(midY + r)}`,
      `L ${f(x2)} ${f(y2)}`
    ].join(' ')
  }

  // Same-row or upward route: exit downward, route via midX with 4 rounded 90-degree corners, enter top
  const stub = 16
  const yA = y1 + stub
  const yB = y2 - stub
  const midX = Math.abs(dx) < 24 ? x1 + 36 : (x1 + x2) / 2
  const pts = [
    [x1, y1],
    [x1, yA],
    [midX, yA],
    [midX, yB],
    [x2, yB],
    [x2, y2]
  ]
  const segs = [`M ${f(pts[0][0])} ${f(pts[0][1])}`]
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1]
    const [cx, cy] = pts[i]
    const [nx, ny] = pts[i + 1]
    const len1 = Math.hypot(cx - px, cy - py)
    const len2 = Math.hypot(nx - cx, ny - cy)
    const r = Math.min(radius, len1 / 2, len2 / 2)
    if (r < 1) {
      segs.push(`L ${f(cx)} ${f(cy)}`)
      continue
    }
    const bx = cx - ((cx - px) / len1) * r
    const by = cy - ((cy - py) / len1) * r
    const ax = cx + ((nx - cx) / len2) * r
    const ay = cy + ((ny - cy) / len2) * r
    segs.push(`L ${f(bx)} ${f(by)}`)
    segs.push(`Q ${f(cx)} ${f(cy)} ${f(ax)} ${f(ay)}`)
  }
  const last = pts[pts.length - 1]
  segs.push(`L ${f(last[0])} ${f(last[1])}`)
  return segs.join(' ')
}

function drawAllDagEdges() {
  const stages = document.querySelectorAll('.dag-stage[data-dag-run]')
  for (const stage of stages) {
    const runId = stage.dataset.dagRun
    const graph = lastGraphsByRun.get(runId)
    const svg = stage.querySelector('svg.dag-svg')
    if (!graph || !svg) continue

    const width = Math.max(stage.scrollWidth, stage.clientWidth, 1)
    const height = Math.max(stage.scrollHeight, stage.clientHeight, 1)
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
    svg.setAttribute('width', String(width))
    svg.setAttribute('height', String(height))

    while (svg.firstChild) svg.removeChild(svg.firstChild)

    const stageRect = stage.getBoundingClientRect()
    if (stageRect.width === 0 || stageRect.height === 0) continue

    const selectedId =
      state.selectedNode?.runId === runId ? state.selectedNode.taskId : null
    const causes = selectedId ? graph.getCauses(selectedId) : new Set()
    const effects = selectedId ? graph.getEffects(selectedId) : new Set()

    const prefix = `m-${runId.replace(/[^a-zA-Z0-9_-]/g, '')}`
    const defs = svgEl('defs')
    const markers = [
      [`${prefix}-depends`, '#5b8cff'],
      [`${prefix}-parent`, '#a855f7'],
      [`${prefix}-stage`, '#38bdf8'],
      [`${prefix}-cause`, '#3b82f6'],
      [`${prefix}-effect`, '#f59e0b']
    ]
    for (const [id, color] of markers) {
      const m = svgEl('marker', {
        id,
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '7',
        markerHeight: '7',
        orient: 'auto-start-reverse'
      })
      m.appendChild(svgEl('path', { d: 'M 0 1.2 L 9 5 L 0 8.8 z', fill: color }))
      defs.appendChild(m)
    }
    svg.appendChild(defs)

    let edgeIdx = 0
    for (const edge of graph.edges) {
      const fromEl = stage.querySelector(`[data-dag-node="${CSS.escape(edge.from)}"]`)
      const toEl = stage.querySelector(`[data-dag-node="${CSS.escape(edge.to)}"]`)
      if (!fromEl || !toEl) continue

      const r1 = fromEl.getBoundingClientRect()
      const r2 = toEl.getBoundingClientRect()

      const { a1, a2 } = computeSmartAnchorPair(r1, r2, stageRect, 1)
      const laneOffset = ((edgeIdx % 3) - 1) * 5
      edgeIdx++

      const d = buildSmartOrthogonalPath(a1, a2, 10, laneOffset)

      let stroke = '#5b8cff'
      let markerId = `${prefix}-depends`
      let dash = ''
      let opacity = '0.9'
      let strokeWidth = '2.2'

      if (edge.kind === 'parent') {
        stroke = '#a855f7'
        markerId = `${prefix}-parent`
        dash = '6 4'
      } else if (edge.kind === 'stage') {
        stroke = '#38bdf8'
        markerId = `${prefix}-stage`
        dash = '5 3'
        strokeWidth = '1.9'
        opacity = '0.78'
      }

      if (selectedId) {
        const isCauseEdge =
          (edge.to === selectedId && causes.has(edge.from)) ||
          (causes.has(edge.from) && causes.has(edge.to))
        const isEffectEdge =
          (edge.from === selectedId && effects.has(edge.to)) ||
          (effects.has(edge.from) && effects.has(edge.to))

        if (isCauseEdge) {
          stroke = '#3b82f6'
          markerId = `${prefix}-cause`
          opacity = '1'
          strokeWidth = '2.8'
        } else if (isEffectEdge) {
          stroke = '#f59e0b'
          markerId = `${prefix}-effect`
          opacity = '1'
          strokeWidth = '2.8'
        } else {
          opacity = '0.16'
        }
      }

      const fromNode = graph.nodeMap.get(edge.from)
      const toNode = graph.nodeMap.get(edge.to)
      const isUnfinishedFlow =
        (fromNode && !['done', 'skipped'].includes(fromNode.state)) ||
        (toNode && !['done', 'skipped'].includes(toNode.state))

      const pathAttrs = {
        d,
        fill: 'none',
        stroke,
        'stroke-width': strokeWidth,
        'stroke-opacity': opacity,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'marker-end': `url(#${markerId})`
      }
      if (dash) pathAttrs['stroke-dasharray'] = dash
      if (isUnfinishedFlow) pathAttrs.class = 'edge-flowing'
      svg.appendChild(svgEl('path', pathAttrs))
    }
  }
}

function drawAllTeamConnectors() {
  const topo = getTopology()
  const removedSet = new Set((topo.removedEdges || []).map((e) => `${e.from}::${e.to}`))
  const customEdges = Array.isArray(topo.customEdges) ? topo.customEdges : []

  const stages = document.querySelectorAll('.team-tree-stage[data-team-key]')
  for (const stage of stages) {
    const svg = stage.querySelector('svg.team-tree-svg')
    if (!svg) continue
    const width = Math.max(stage.clientWidth, 1)
    const height = Math.max(stage.clientHeight, 1)
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
    svg.removeAttribute('width')
    svg.removeAttribute('height')
    while (svg.firstChild) svg.removeChild(svg.firstChild)

    const stageRect = stage.getBoundingClientRect()
    if (stageRect.width === 0 || stageRect.height === 0) continue

    const cardById = new Map()
    for (const el of stage.querySelectorAll('.bot-card[data-node-bot-id]')) {
      cardById.set(el.dataset.nodeBotId, el)
    }

    const leads = Array.from(stage.querySelectorAll('[data-team-role="lead"]'))
    const members = Array.from(stage.querySelectorAll('[data-team-role="member"]'))

    const edgePairs = []
    const seen = new Set()
    for (const leadEl of leads) {
      const fromId = leadEl.dataset.nodeBotId
      for (const memEl of members) {
        const toId = memEl.dataset.nodeBotId
        if (!fromId || !toId || fromId === toId) continue
        const pairKey = `${fromId}::${toId}`
        if (removedSet.has(pairKey) || seen.has(pairKey)) continue
        seen.add(pairKey)
        edgePairs.push({ fromEl: leadEl, toEl: memEl, fromId, toId, isCustom: false })
      }
    }
    for (const ce of customEdges) {
      const fromEl = cardById.get(ce.from)
      const toEl = cardById.get(ce.to)
      if (!fromEl || !toEl || ce.from === ce.to) continue
      const pairKey = `${ce.from}::${ce.to}`
      if (seen.has(pairKey)) continue
      seen.add(pairKey)
      edgePairs.push({ fromEl, toEl, fromId: ce.from, toId: ce.to, isCustom: true })
    }

    if (edgePairs.length === 0) continue

    const key = stage.dataset.teamKey.replace(/[^a-zA-Z0-9_-]/g, '')
    const defs = svgEl('defs')
    for (const [suffix, color] of [
      ['collab', '#10b981'],
      ['active', '#22d3ee'],
      ['blocked', '#ef4444'],
      ['idle', 'rgba(148, 155, 168, 0.38)'],
      ['custom', '#c084fc'],
      ['paused', '#f59e0b']
    ]) {
      const m = svgEl('marker', {
        id: `tm-${key}-${suffix}`,
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '6.5',
        markerHeight: '6.5',
        orient: 'auto-start-reverse'
      })
      m.appendChild(svgEl('path', { d: 'M 0 1.4 L 9 5 L 0 8.6 z', fill: color }))
      defs.appendChild(m)
    }
    svg.appendChild(defs)

    const stageZoom = getStageZoom(stage)
    edgePairs.forEach((edge, idx) => {
      const r1 = edge.fromEl.getBoundingClientRect()
      const r2 = edge.toEl.getBoundingClientRect()
      const { a1, a2 } = computeSmartAnchorPair(r1, r2, stageRect, stageZoom)
      const laneOffset = ((idx % 3) - 1) * 4
      const d = buildSmartOrthogonalPath(a1, a2, 10, laneOffset)

      const isBlocked =
        edge.fromEl.dataset.botBlocked === '1' || edge.toEl.dataset.botBlocked === '1'
      const isPaused =
        edge.fromEl.dataset.paused === '1' || edge.toEl.dataset.paused === '1'
      const isUnread =
        edge.fromEl.dataset.botUnread === '1' || edge.toEl.dataset.botUnread === '1'
      const fromRunning = edge.fromEl.dataset.botRunning === '1'
      const toRunning = edge.toEl.dataset.botRunning === '1'
      const bothRunning = !isPaused && !isBlocked && fromRunning && toRunning
      const oneRunning = !isPaused && !isBlocked && !bothRunning && (fromRunning || toRunning)

      let stroke = 'rgba(148, 155, 168, 0.24)'
      let glowStroke = ''
      let glowWidth = '7'
      let markerSuffix = 'idle'
      let strokeWidth = '1.4'
      let dash = ''
      let flowClass = ''
      let pulseColor = ''
      let pulseDur = ''
      let stateLabel = '空闲'

      if (isBlocked) {
        stroke = '#ef4444'
        glowStroke = 'rgba(239, 68, 68, 0.24)'
        markerSuffix = 'blocked'
        strokeWidth = '2.4'
        dash = '5 4'
        stateLabel = '阻塞待处理'
      } else if (bothRunning) {
        stroke = '#10b981'
        glowStroke = 'rgba(16, 185, 129, 0.28)'
        glowWidth = '8.5'
        markerSuffix = 'collab'
        strokeWidth = '2.8'
        flowClass = 'edge-flowing-collab'
        pulseColor = '#34d399'
        pulseDur = '1.15s'
        stateLabel = '双向联动工作中'
      } else if (oneRunning) {
        stroke = edge.isCustom ? '#e879f9' : '#22d3ee'
        glowStroke = edge.isCustom ? 'rgba(232, 121, 249, 0.24)' : 'rgba(34, 211, 238, 0.24)'
        glowWidth = '7.5'
        markerSuffix = edge.isCustom ? 'custom' : 'active'
        strokeWidth = '2.5'
        flowClass = 'edge-flowing'
        pulseColor = edge.isCustom ? '#f0abfc' : '#67e8f9'
        pulseDur = '1.6s'
        stateLabel = '联动流转中'
      } else if (isPaused || isUnread) {
        stroke = '#f59e0b'
        markerSuffix = 'paused'
        strokeWidth = '1.9'
        dash = '4 4'
        stateLabel = isPaused ? '已暂停' : '有未读回复'
      } else if (edge.isCustom) {
        stroke = '#a855f7'
        markerSuffix = 'custom'
        strokeWidth = '2.0'
        stateLabel = '自定义连线'
      }

      const fromName = edge.fromEl.dataset.openName || edge.fromId
      const toName = edge.toEl.dataset.openName || edge.toId
      const group = svgEl('g', {
        class: 'edge-group',
        'data-edge-from': edge.fromId,
        'data-edge-to': edge.toId,
        'data-edge-from-name': fromName,
        'data-edge-to-name': toName,
        'data-edge-custom': edge.isCustom ? '1' : '0'
      })
      const title = svgEl('title')
      title.textContent = `[${stateLabel}] 点击关闭连线：${fromName} → ${toName}`
      group.appendChild(title)

      group.appendChild(
        svgEl('path', {
          d,
          class: 'edge-hit',
          fill: 'none',
          stroke: 'transparent',
          'stroke-width': '14'
        })
      )

      if (glowStroke) {
        group.appendChild(
          svgEl('path', {
            d,
            fill: 'none',
            stroke: glowStroke,
            'stroke-width': glowWidth,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'pointer-events': 'none'
          })
        )
      }

      const visAttrs = {
        d,
        class: flowClass ? `edge-visible ${flowClass}` : 'edge-visible',
        fill: 'none',
        stroke,
        'stroke-width': strokeWidth,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'marker-end': `url(#tm-${key}-${markerSuffix})`
      }
      if (dash) visAttrs['stroke-dasharray'] = dash
      group.appendChild(svgEl('path', visAttrs))

      if (pulseColor) {
        const bead = svgEl('circle', {
          r: bothRunning ? '3.6' : '3.1',
          fill: pulseColor,
          'pointer-events': 'none'
        })
        bead.appendChild(
          svgEl('animateMotion', {
            dur: pulseDur,
            repeatCount: 'indefinite',
            path: d
          })
        )
        group.appendChild(bead)
      }

      svg.appendChild(group)
    })
  }
}

let isDrawingConnectors = false
let resizeRedrawRaf = 0

function drawAllConnectors() {
  if (isDrawingConnectors) return
  isDrawingConnectors = true
  try {
    syncZoomSizers()
    drawAllDagEdges()
    drawAllTeamConnectors()
  } finally {
    isDrawingConnectors = false
  }
}

function scheduleDagRedraw() {
  const run = () => {
    drawAllConnectors()
    if (typeof ResizeObserver !== 'undefined') {
      if (dagResizeObserver) dagResizeObserver.disconnect()
      dagResizeObserver = new ResizeObserver(() => {
        if (resizeRedrawRaf) cancelAnimationFrame(resizeRedrawRaf)
        resizeRedrawRaf = requestAnimationFrame(() => {
          resizeRedrawRaf = 0
          drawAllConnectors()
        })
      })
      // Observe outer viewports (not mutated inner stages) to prevent ResizeObserver feedback loops
      document.querySelectorAll('.dag-stage[data-dag-run], .team-canvas-viewport[data-zoom-key]').forEach((el) => {
        dagResizeObserver.observe(el)
      })
    }
  }
  requestAnimationFrame(() => {
    run()
    setTimeout(drawAllConnectors, 90)
  })
}

function defaultSelectedRolesForComplexity(roles, complexity) {
  const rank = { small: 1, medium: 2, large: 3 }[complexity] ?? 2
  return (roles ?? [])
    .filter((r) => r.enabled !== false && ({ small: 1, medium: 2, large: 3 }[r.minComplexity] ?? 2) <= rank)
    .map((r) => r.id)
}

let snapshotInFlight = null
let pendingForceUsage = false
let usageInFlight = null
let orchInFlight = null
let agentsInFlight = null

async function refreshSnapshot({ forceUsage = false, mode = 'core' } = {}) {
  if (snapshotInFlight) {
    if (forceUsage) pendingForceUsage = true
    return snapshotInFlight
  }
  const effMode = forceUsage ? 'full' : mode
  state.loading = true
  state.error = null
  renderTopbar()
  snapshotInFlight = (async () => {
    try {
      const snap = await callWorker('warroom.getSnapshot', {
        window: state.usageWindow,
        forceUsage,
        mode: effMode
      })
      state.snapshot = snap
      if (snap?.lazyMeta) {
        if (snap.lazyMeta.orchestrationLoaded) state.lazy.orchLoaded = true
        if (snap.lazyMeta.installedAgentsLoaded) state.lazy.agentsLoaded = true
        if (snap.lazyMeta.usageLoaded && !snap.lazyMeta.usageStale) {
          state.lazy.usageLoadedWindow = state.usageWindow
        }
      }
      if (!state.artifactWorkspacePath && state.snapshot?.workspaces?.length > 0) {
        const firstLocal = state.snapshot.workspaces.find((w) => w.path)
        if (firstLocal?.path) {
          state.artifactWorkspacePath = firstLocal.path
        }
      }
      if (state.plannerSelectedRoleIds === null && state.snapshot?.roles) {
        state.plannerSelectedRoleIds = new Set(
          defaultSelectedRolesForComplexity(state.snapshot.roles, state.plannerComplexity)
        )
      }
    } catch (err) {
      state.error = err?.message || String(err)
    } finally {
      state.loading = false
      snapshotInFlight = null
      renderAll()
      if (pendingForceUsage) {
        pendingForceUsage = false
        void loadUsageLazy({ window: state.usageWindow, force: true })
      }
    }
  })()
  return snapshotInFlight
}

async function loadOrchestrationLazy({ force = false } = {}) {
  if (orchInFlight) return orchInFlight
  if (!force && state.lazy.orchLoaded) return
  state.lazy.orchLoading = true
  if (state.activeTab === 'board') renderBoard()
  orchInFlight = (async () => {
    try {
      const res = await callWorker('warroom.loadOrchestration', { force })
      if (state.snapshot && res) {
        state.snapshot = {
          ...state.snapshot,
          runs: res.runs ?? [],
          triage: {
            ...(state.snapshot.triage ?? {}),
            readyTasks: res.readyTasks ?? []
          },
          cliStatus: {
            ...(state.snapshot.cliStatus ?? {}),
            orchestrationOk: Boolean(res.ok),
            orchestrationLazy: false,
            orchestrationError: res.orchestrationError ?? null
          },
          lazyMeta: {
            ...(state.snapshot.lazyMeta ?? {}),
            orchestrationLoaded: true
          }
        }
        state.lazy.orchLoaded = true
      }
    } catch (err) {
      showToast(`编排任务加载失败：${err?.message || String(err)}`)
    } finally {
      state.lazy.orchLoading = false
      orchInFlight = null
      renderTopbar()
      if (state.activeTab === 'board') renderBoard()
    }
  })()
  return orchInFlight
}

async function loadInstalledAgentsLazy({ force = false } = {}) {
  if (agentsInFlight) return agentsInFlight
  if (!force && state.lazy.agentsLoaded) return
  state.lazy.agentsLoading = true
  agentsInFlight = (async () => {
    try {
      const res = await callWorker('warroom.loadInstalledAgents', { force })
      if (state.snapshot && res) {
        state.snapshot = {
          ...state.snapshot,
          installedAgents: res.agents ?? [],
          cliStatus: {
            ...(state.snapshot.cliStatus ?? {}),
            agentsOk: Boolean(res.ok),
            agentsLazy: false
          },
          lazyMeta: {
            ...(state.snapshot.lazyMeta ?? {}),
            installedAgentsLoaded: true
          }
        }
        state.lazy.agentsLoaded = true
      }
    } catch {
      // Keep existing snapshot silently
    } finally {
      state.lazy.agentsLoading = false
      agentsInFlight = null
      renderTopbar()
      if (state.activeTab === 'policy') renderPolicy()
      if (state.activeTab === 'usage') renderUsage()
    }
  })()
  return agentsInFlight
}

async function loadUsageLazy({ window = state.usageWindow, force = false, silent = false } = {}) {
  if (usageInFlight) return usageInFlight
  if (!force && state.lazy.usageLoadedWindow === window && !state.snapshot?.lazyMeta?.usageStale) {
    return
  }
  state.lazy.usageLoading = true
  if (!silent && state.activeTab === 'usage') renderUsage()
  if (!silent && state.activeTab === 'board' && state.lazy.alertsExpanded) renderBoard()
  usageInFlight = (async () => {
    try {
      const res = await callWorker('warroom.loadUsage', { window, force })
      if (state.snapshot && res?.ok) {
        state.snapshot = {
          ...state.snapshot,
          usage: res.usage,
          alerts: res.alerts ?? state.snapshot.alerts,
          botHealth: res.botHealth ?? state.snapshot.botHealth,
          triage: res.triage ?? state.snapshot.triage,
          installedAgents: res.installedAgents ?? state.snapshot.installedAgents,
          cliStatus: res.cliStatus ?? state.snapshot.cliStatus,
          lazyMeta: {
            ...(state.snapshot.lazyMeta ?? {}),
            ...(res.lazyMeta ?? {}),
            usageLoaded: true,
            usageStale: false,
            installedAgentsLoaded: true
          }
        }
        state.lazy.usageLoadedWindow = window
        state.lazy.agentsLoaded = true
      }
    } catch (err) {
      if (!silent) showToast(`Token 用量扫描失败：${err?.message || String(err)}`)
    } finally {
      state.lazy.usageLoading = false
      usageInFlight = null
      renderTopbar()
      if (state.activeTab === 'usage') renderUsage()
      else if (state.activeTab === 'board') renderBoard()
      else if (state.activeTab === 'policy') renderPolicy()
    }
  })()
  return usageInFlight
}

async function ensureTabDataLoaded(tab) {
  if (tab === 'artifacts') {
    if (state.artifactWorkspacePath && state.workspaceTasks.length === 0) {
      await loadWorkspaceTasks(state.artifactWorkspacePath)
    }
    return
  }
  if (tab === 'usage') {
    await loadUsageLazy({ window: state.usageWindow, force: false })
    return
  }
  if (tab === 'policy') {
    await loadInstalledAgentsLazy({ force: false })
  }
}

async function loadWorkspaceTasks(workspacePath) {
  if (!workspacePath) return
  state.artifactWorkspacePath = workspacePath
  const res = await callWorker('warroom.listWorkspaceTasks', { workspacePath })
  state.workspaceTasks = res?.tasks ?? []
  if (state.workspaceTasks.length > 0 && !state.workspaceTasks.some((t) => t.taskId === state.selectedArtifactTaskId)) {
    state.selectedArtifactTaskId = state.workspaceTasks[0].taskId
  }
  if (state.selectedArtifactTaskId) {
    await loadTaskArtifacts(workspacePath, state.selectedArtifactTaskId)
  } else {
    state.artifactFiles = []
    state.artifactContent = ''
    renderArtifacts()
  }
}

async function loadTaskArtifacts(workspacePath, taskId) {
  state.selectedArtifactTaskId = taskId
  const res = await callWorker('warroom.listArtifacts', { workspacePath, taskId })
  state.artifactFiles = res?.files ?? []
  if (state.artifactFiles.length > 0) {
    const first = state.artifactFiles.find((f) => f.relativePath === state.selectedArtifactFile) ?? state.artifactFiles[0]
    await openArtifactFile(first.relativePath)
  } else {
    state.selectedArtifactFile = ''
    state.artifactContent = ''
    renderArtifacts()
  }
}

async function openArtifactFile(relativePath) {
  state.selectedArtifactFile = relativePath
  const res = await callWorker('warroom.readArtifact', {
    workspacePath: state.artifactWorkspacePath,
    taskId: state.selectedArtifactTaskId,
    relativePath
  })
  state.artifactContent = res?.content ?? ''
  renderArtifacts()
}

function renderTopbar() {
  const snap = state.snapshot
  const waiting = snap?.triage?.waitingOnMe?.length ?? 0
  const running = snap?.triage?.runningAgents?.length ?? 0
  const ready = snap?.triage?.readyTasks?.length ?? 0
  const totalTok = snap?.usage?.overview?.totals?.totalTokens ?? 0

  document.getElementById('count-waiting').textContent = String(waiting)
  document.getElementById('count-running').textContent = String(running)
  document.getElementById('count-ready').textContent = String(ready)
  document.getElementById('count-tokens').textContent = formatTokens(totalTok)
  document.getElementById('usage-updated-mini').textContent = formatTime(snap?.usage?.updatedAt)

  const badge = document.getElementById('cli-badge')
  if (state.loading) {
    badge.textContent = '同步中…'
    badge.className = 'pill pill-muted'
    badge.removeAttribute('title')
  } else if (state.error) {
    badge.textContent = '连接异常'
    badge.className = 'pill pill-danger'
    badge.removeAttribute('title')
  } else {
    const agentCount = snap?.installedAgents?.length || snap?.usage?.byAgent?.length || 0
    const isLazyAgents = Boolean(snap?.cliStatus?.agentsLazy && agentCount === 0)
    badge.textContent = state.lazy.agentsLoading
      ? '检测 Agent…'
      : isLazyAgents
        ? 'Agent 用量（悬停加载）'
        : `已发现 ${agentCount} 个 Agent`
    badge.className = 'pill pill-ready has-agent-popover'
    badge.title = '悬停按需加载并查看各 Agent 5小时 / 7天 Token 消耗，点击进入 Token 统计'
  }
}

function renderPlannerCard(snap) {
  if (!state.showPlanner) return ''
  const workspaces = (snap.workspaces ?? []).filter((w) => w.path)
  const roles = snap.roles ?? []
  const selectedSet = state.plannerSelectedRoleIds ?? new Set()

  return `
    <div class="card card-accent" id="planner-card">
      <div class="card-header">
        <div>
          <h2 class="card-title">新建动态编排任务 & 初始化统一产物目录</h2>
          <span class="muted">按难度自动裁剪角色（可任意勾选增减），自动创建 .war-room/tasks/&lt;taskId&gt;/ 落盘交接</span>
        </div>
        <button class="btn btn-secondary btn-xs" id="btn-close-planner">收起</button>
      </div>
      <div class="form-grid">
        <label class="field">目标工作空间
          <select id="plan-workspace">
            ${
              workspaces.length > 0
                ? workspaces
                    .map(
                      (w) => `<option value="${esc(w.path)}" ${w.path === state.artifactWorkspacePath ? 'selected' : ''}>${esc(w.displayName || w.name || w.path)}</option>`
                    )
                    .join('')
                : `<option value="">未发现本地工作空间路径</option>`
            }
          </select>
        </label>
        <label class="field">任务 ID / 标题
          <input type="text" id="plan-title" placeholder="例如 fix-auth-timeout" />
        </label>
        <label class="field">任务难度（动态裁剪角色）
          <select id="plan-complexity">
            <option value="small" ${state.plannerComplexity === 'small' ? 'selected' : ''}>小改动（仅启用核心执行/验证）</option>
            <option value="medium" ${state.plannerComplexity === 'medium' ? 'selected' : ''}>中需求（负责人 + 执行 + 验证）</option>
            <option value="large" ${state.plannerComplexity === 'large' ? 'selected' : ''}>大需求（按需展开完整链路）</option>
          </select>
        </label>
        <label class="field">改动/关注范围（防全仓重扫）
          <input type="text" id="plan-scope" placeholder="例如 src/auth/*, tests/auth.test.ts" />
        </label>
        <label class="field">目标（Objective）
          <input type="text" id="plan-objective" placeholder="一句话说清交付目标" />
        </label>
        <label class="field">验收标准（Acceptance）
          <input type="text" id="plan-acceptance" placeholder="例如 pnpm test 通过且无回归" />
        </label>
      </div>
      <div style="margin-top:10px">
        <div class="muted" style="margin-bottom:6px">参与角色（人工可随时增减，不限固定顺序）：</div>
        <div class="row-inline">
          ${roles
            .map(
              (r) => `<label class="pill ${selectedSet.has(r.id) ? 'pill-ready' : 'pill-muted'}" style="cursor:pointer">
                <input type="checkbox" class="plan-role-cb" value="${esc(r.id)}" ${selectedSet.has(r.id) ? 'checked' : ''} style="margin-right:4px" />
                ${esc(r.name)}
              </label>`
            )
            .join('')}
        </div>
      </div>
      <div class="row-inline" style="margin-top:12px">
        <button class="btn btn-xs" id="btn-create-plan-full">创建产物目录 + 建 Orca Run</button>
        <button class="btn btn-secondary btn-xs" id="btn-create-plan-artifacts-only">仅初始化产物目录</button>
      </div>
    </div>
  `
}

function renderNodeDrawer(snap) {
  if (!state.selectedNode) return ''
  const run = (snap.runs ?? []).find((r) => r.id === state.selectedNode.runId)
  const node = run?.nodes?.find((n) => n.taskId === state.selectedNode.taskId)
  if (!run || !node) return ''

  const installed = snap.installedAgents ?? []
  const agentOpts =
    `<option value="">跟随默认 Agent</option>` +
    installed
      .map(
        (a) => `<option value="${esc(a.id)}" ${node.agentId === a.id ? 'selected' : ''}>${esc(a.name)} (${esc(a.id)})</option>`
      )
      .join('')

  return `
    <div class="card card-accent" id="node-drawer">
      <div class="card-header">
        <div>
          <h2 class="card-title">节点人工干预：${esc(node.title)}</h2>
          <span class="muted">Run: ${esc(run.id)} · Task: ${esc(node.taskId)} · 当前状态：${esc(node.state)}</span>
        </div>
        <button class="btn btn-secondary btn-xs" id="btn-close-drawer">关闭</button>
      </div>
      <div class="form-grid">
        <label class="field">改派 Agent（动态读取 Orca 配置）
          <select id="drawer-agent">${agentOpts}</select>
        </label>
        <label class="field">覆盖模型（Model）
          <input type="text" id="drawer-model" value="${esc(node.model || '')}" placeholder="留空跟随默认，如轻量模型" />
        </label>
        <label class="field">思考力度（Effort）
          <select id="drawer-effort">
            <option value="" ${!node.effort ? 'selected' : ''}>默认</option>
            <option value="low" ${node.effort === 'low' ? 'selected' : ''}>low（省 Token）</option>
            <option value="medium" ${node.effort === 'medium' ? 'selected' : ''}>medium</option>
            <option value="high" ${node.effort === 'high' ? 'selected' : ''}>high</option>
          </select>
        </label>
        <label class="field">关联产物目录 Task ID
          <input type="text" id="drawer-artifact-task" value="${esc(state.selectedArtifactTaskId || run.id)}" />
        </label>
      </div>
      <div class="row-inline" style="margin-top:8px">
        <button class="btn btn-secondary btn-xs" id="btn-save-node-override">保存改派与模型覆盖</button>
        <button class="btn btn-secondary btn-xs" id="btn-gen-handoff-spec">生成省 Token 文件交接 Spec</button>
      </div>
      <div style="margin-top:10px">
        <label class="field">派发 Spec（文件交接模式，可手工精简后派发）
          <textarea id="drawer-spec" class="spec-editor">${esc(state.draftSpec || node.spec || '')}</textarea>
        </label>
      </div>
      <div class="row-inline" style="margin-top:8px">
        <button class="btn btn-xs" id="btn-dispatch-node">按此配置派发执行（Dispatch）</button>
      </div>
    </div>
  `
}

function renderInsertNodeCard(snap) {
  if (!state.insertTargetRunId) return ''
  const roles = snap.roles ?? []
  return `
    <div class="card card-accent">
      <div class="card-header">
        <h2 class="card-title">向 Run ${esc(state.insertTargetRunId)} 动态插入角色节点</h2>
        <button class="btn btn-secondary btn-xs" id="btn-close-insert">取消</button>
      </div>
      <div class="form-grid">
        <label class="field">选择角色
          <select id="insert-role">
            ${roles.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}
            <option value="custom">自定义临时角色</option>
          </select>
        </label>
        <label class="field">节点标题
          <input type="text" id="insert-title" placeholder="例如 补充安全回归核查" />
        </label>
        <label class="field">目标（Objective）
          <input type="text" id="insert-objective" placeholder="该节点要完成的明确目标" />
        </label>
        <label class="field">范围与验收
          <input type="text" id="insert-scope" placeholder="涉及文件路径或检查项" />
        </label>
      </div>
      <div class="row-inline" style="margin-top:10px">
        <button class="btn btn-xs" id="btn-confirm-insert">确认插入节点</button>
      </div>
    </div>
  `
}

function normalizeTopology(t) {
  return {
    customNodes: Array.isArray(t?.customNodes) ? t.customNodes.map((n) => ({ ...n })) : [],
    hiddenBotIds: Array.isArray(t?.hiddenBotIds) ? [...t.hiddenBotIds] : [],
    customEdges: Array.isArray(t?.customEdges) ? t.customEdges.map((e) => ({ ...e })) : [],
    removedEdges: Array.isArray(t?.removedEdges) ? t.removedEdges.map((e) => ({ ...e })) : [],
    positions:
      t?.positions && typeof t.positions === 'object'
        ? Object.fromEntries(
            Object.entries(t.positions).map(([k, v]) => [k, { x: Number(v?.x) || 0, y: Number(v?.y) || 0 }])
          )
        : {},
    pausedBots:
      t?.pausedBots && typeof t.pausedBots === 'object'
        ? Object.fromEntries(Object.entries(t.pausedBots).map(([k, v]) => [k, { ...(v || {}) }]))
        : {},
    pendingChanges: Array.isArray(t?.pendingChanges) ? t.pendingChanges.map((c) => ({ ...c })) : []
  }
}

function getSavedTopology() {
  return normalizeTopology(state.snapshot?.topology)
}

function hasUnsavedTopologyChanges() {
  return state.draftTopology !== null
}

function getTopology() {
  return state.draftTopology ? normalizeTopology(state.draftTopology) : getSavedTopology()
}

async function mutateTopology(mutator, changeDesc = '', { layoutOnly = false } = {}) {
  const next = state.draftTopology ? normalizeTopology(state.draftTopology) : getSavedTopology()
  mutator(next)
  state.draftTopology = next
  if (changeDesc) {
    const logs = Array.isArray(state.draftChangeLogs) ? [...state.draftChangeLogs] : []
    // Dedupe repeated position drags for the same card so logs stay tidy
    if (layoutOnly && logs.length > 0 && logs[logs.length - 1].desc === changeDesc) {
      logs[logs.length - 1].at = new Date().toISOString()
    } else {
      logs.push({
        id: `chg-${Date.now().toString(36)}`,
        desc: changeDesc,
        layoutOnly: Boolean(layoutOnly),
        at: new Date().toISOString()
      })
    }
    state.draftChangeLogs = logs
  }
  renderBoard()
}

function isBotBlocked(b, snap = state.snapshot) {
  if (!b) return false
  if (b.isBlocked || b.isQuotaExhausted || isBlockedStatus(b.state)) return true
  const waiting = snap?.triage?.waitingOnMe ?? []
  return waiting.some(
    (w) =>
      (b.workspaceId && w.workspaceId === b.workspaceId) ||
      (b.path && w.workspacePath === b.path) ||
      (b.name && w.workspaceName === b.name)
  )
}

function getBotBlockTag(b) {
  if (b?.isQuotaExhausted) return '阻塞·Token耗尽暂停'
  if (b?.blockReason) return `阻塞·${b.blockReason}`
  return '阻塞·待拍板'
}

function renderBotCard(b, extraAttrs = '') {
  const topo = getTopology()
  const isPaused = Boolean(topo.pausedBots?.[b.botId]?.paused)
  const isBlocked = isBotBlocked(b, state.snapshot)
  const blockTag = getBotBlockTag(b)
  const pos = topo.positions?.[b.botId]
  const posStyle =
    pos && (Number(pos.x) || Number(pos.y))
      ? `style="transform: translate(${Math.round(Number(pos.x) || 0)}px, ${Math.round(Number(pos.y) || 0)}px)"`
      : ''

  const rel = formatRelativeTime(b.latestWorkAt)
  const taskSummary = b.currentTaskSummary || b.latestWorkTitle || ''
  const workText = taskSummary
    ? esc(taskSummary)
    : `<span class="bot-work-empty">暂无正在进行的任务记录</span>`
  const botSessions = Array.isArray(b.sessions) ? b.sessions : []
  const isActivelyRunning =
    !isPaused &&
    !isBlocked &&
    (Boolean(b.isRunning) ||
      ['running', 'working', 'generating', 'in_progress', 'dispatched'].includes(
        String(b.state ?? '').toLowerCase()
      ) ||
      botSessions.some(
        (s) => Boolean(s.running) || ['running', 'working', 'generating'].includes(String(s.status ?? '').toLowerCase())
      ))
  const taskLabel = isBlocked
    ? `<div class="bot-task-label" style="color:var(--danger)">● ${esc(b.isQuotaExhausted ? '阻塞 · Token 耗尽已暂停' : b.blockReason ? `阻塞 · ${b.blockReason}` : '阻塞 · 需要决策 / 拍板')}</div>`
    : isPaused
      ? `<div class="bot-task-label" style="color:var(--warn)">⏸ 已暂停（当前步骤完成后落盘停止）</div>`
      : isActivelyRunning
        ? `<div class="bot-task-label bot-task-label-live">● 当前任务概要</div>`
        : `<div class="bot-task-label">最近任务概要</div>`
  const modelBadge = b.latestModel
    ? `<span class="model-pill" title="当前使用模型：${esc(b.latestModel)}">◆ ${esc(b.latestModel)}</span>`
    : ''
  const soulPill =
    b.soulEstTokens > 0
      ? `<span class="pill ${b.soulWarn ? 'pill-danger' : 'pill-ready'}" title="SOUL.md 常驻系统提示词估算 Token 数，每轮对话都会固定带入上下文">提示词 ${formatTokens(b.soulEstTokens)}</span>`
      : ''
  const sessions = Array.isArray(b.sessions) ? b.sessions : []
  const sessionBarHtml =
    sessions.length > 0
      ? `<div class="session-bar">
          <span class="muted" style="font-size:10.5px">${sessions.length > 1 ? `多会话 (${sessions.length})` : '会话 (1)'}</span>
          <div class="session-squares">
            ${sessions
              .map((s, idx) => {
                const st = String(s.status ?? '').toLowerCase()
                const isSessBlocked = isBlockedStatus(st) || Boolean(s.isQuotaExhausted)
                const isSessUnread = Boolean(s.unread)
                const isSessRunning = Boolean(s.running) || ['running', 'working', 'generating'].includes(st)
                const cls = isSessBlocked
                  ? 'sq-blocked'
                  : isSessUnread
                    ? 'sq-unread'
                    : isSessRunning
                      ? 'sq-running'
                      : (s.totalTokens ?? 0) > 0
                        ? 'sq-active'
                        : 'sq-idle'
                const sTitle = s.title || `会话 #${idx + 1}`
                return `<span class="session-sq ${cls}" data-session-bot="${esc(b.botId)}" data-session-idx="${idx}" data-open-bot-id="${esc(b.botId)}" data-open-ws-id="${esc(b.workspaceId || '')}" data-open-ws-path="${esc(b.path || '')}" data-open-session-id="${esc(s.sessionId || '')}" data-open-terminal-id="${esc(s.terminalId || '')}" data-open-session-title="${esc(sTitle)}" data-open-name="${esc(b.name)}" data-open-mode="session"></span>`
              })
              .join('')}
          </div>
        </div>`
      : ''

  const stateCardCls = isBlocked ? 'bot-card-blocked' : b.unread ? 'bot-card-unread' : ''
  return `<div class="bot-card ${stateCardCls} ${isPaused && !isBlocked ? 'bot-card-paused' : ''}" ${extraAttrs} ${posStyle} data-node-bot-id="${esc(b.botId)}" data-paused="${isPaused ? '1' : '0'}" data-bot-running="${isActivelyRunning ? '1' : '0'}" data-bot-blocked="${isBlocked ? '1' : '0'}" data-bot-unread="${b.unread ? '1' : '0'}" data-open-bot-id="${esc(b.botId)}" data-open-ws-id="${esc(b.workspaceId || '')}" data-open-ws-path="${esc(b.path || '')}" data-open-terminal-id="${esc(b.primaryTerminalId || '')}" data-open-name="${esc(b.name)}" data-open-mode="default" title="点击进入「${esc(b.name)}」默认会话；点击下方方块精准跳转对应会话">
    <div class="bot-card-controls">
      <span class="drag-handle" title="按住拖拽调整框图位置">⋮⋮</span>
      <button class="bot-close-btn" data-action="close-bot-card" data-bot-id="${esc(b.botId)}" data-bot-name="${esc(b.name)}" title="关闭此框图（可随时恢复）">×</button>
    </div>
    <div class="bot-card-head">
      ${renderAvatar({
        name: b.name,
        avatarDataUrl: b.avatarDataUrl,
        status: isBlocked ? 'blocked' : isPaused ? 'paused' : b.state,
        unread: b.unread
      })}
      <div class="bot-meta">
        <div class="bot-name-row">
          <strong class="bot-jump-link">${esc(b.name)}</strong>
          ${isBlocked ? `<span class="pill pill-danger">${esc(blockTag)}</span>` : ''}
          ${isPaused && !isBlocked ? `<span class="pill pill-warn">已暂停</span>` : ''}
          ${b.isCustomNode ? `<span class="pill pill-ready">自定义</span>` : ''}
          ${b.unread ? `<span class="pill pill-warn">未读</span>` : ''}
          ${!b.isCustomNode ? `<span class="bot-open-hint">进入会话 ↗</span>` : ''}
        </div>
        <div class="row-inline" style="gap:5px;margin-top:2px">
          ${modelBadge}
          <span class="muted" style="font-size:10.5px">${esc(b.botId)}${rel ? ` · ${esc(rel)}` : ''}</span>
        </div>
      </div>
    </div>
    <div class="bot-work-box" title="${esc(taskSummary)}">
      ${taskLabel}
      <div>${workText}</div>
    </div>
    <div class="bot-foot">
      <div class="row-inline" style="gap:5px">
        ${b.todayTokens > 0 ? `<span class="pill pill-running">${formatTokens(b.todayTokens)} tok</span>` : `<span class="pill pill-muted">${esc(isPaused ? 'paused' : b.state)}</span>`}
        ${soulPill}
      </div>
      <div class="row-inline" style="gap:4px">
        ${
          !b.isCustomNode
            ? `<button class="btn ${isPaused ? 'btn-primary' : 'btn-secondary'} btn-xs" title="${isPaused ? '读取 HANDOFF_LATEST.md 恢复继续执行' : '完成当前步骤并落盘 HANDOFF_LATEST.md 后暂停'}" data-action="toggle-pause-bot" data-bot-id="${esc(b.botId)}" data-bot-name="${esc(b.name)}" data-bot-path="${esc(b.path || '')}" data-bot-task="${esc(taskSummary)}" data-paused="${isPaused ? '1' : '0'}">${isPaused ? '▶ 继续' : '⏸ 暂停'}</button>`
            : ''
        }
        ${
          !b.isCustomNode && (b.todayTokens > 0 || b.soulWarn)
            ? `<button class="btn btn-secondary btn-xs" title="完成当前步骤并落盘结论后，在新会话继续以节省 Token" data-action="rotate-bot" data-bot-id="${esc(b.botId)}" data-bot-name="${esc(b.name)}">新开会话</button>`
            : ''
        }
      </div>
    </div>
    ${sessionBarHtml}
    <div class="link-port-out" data-port-bot="${esc(b.botId)}" title="按住此圆点拖拽到其他框图新建连线"></div>
  </div>`
}

function groupBotsByTeam(botHealth) {
  const isLogicalTeam = (b) =>
    Boolean(b.isTeamGroup) ||
    b.botId === 'group-bot' ||
    /^group[-_]/i.test(String(b.botId ?? '')) ||
    (Number(b.soulBytes ?? b.soulEstTokens ?? 0) === 0 && /团队|小组|team|group/i.test(String(b.name ?? '')))

  const teamEntries = botHealth.filter(isLogicalTeam)
  const individualBots = botHealth.filter((b) => !isLogicalTeam(b))
  const assignedIds = new Set()
  const teamNameByBotId = new Map()

  const teams = teamEntries.map((team) => {
    const explicit = new Set((team.memberBotIds ?? []).map((x) => String(x).toLowerCase()))
    const stem = String(team.name ?? '')
      .replace(/团队|小组|team|group/gi, '')
      .trim()
    const shortPrefix = stem.length >= 2 ? stem.slice(0, 2) : stem
    const isEngineeringTeam = /软件|工程|研发|开发|eng|dev/i.test(team.name)

    const members = individualBots.filter((b) => {
      if (assignedIds.has(b.botId)) return false
      if (explicit.size > 0) {
        return explicit.has(b.botId.toLowerCase()) || explicit.has(b.name.toLowerCase())
      }
      if (stem && b.name.includes(stem)) return true
      if (shortPrefix && b.name.startsWith(shortPrefix)) return true
      if (isEngineeringTeam && /软件|需求|架构|研发|开发|测试|安全工程|负责人/i.test(b.name)) return true
      return false
    })

    for (const m of members) {
      assignedIds.add(m.botId)
      teamNameByBotId.set(m.botId, team.name)
    }

    const leads = members.filter((b) => /负责人|主管|组长|lead|router/i.test(b.name))
    const specialists = members.filter((b) => !leads.includes(b))
    const totalTokens = members.reduce((sum, m) => sum + (Number(m.todayTokens) || 0), 0)
    const unreadCount = members.filter((m) => m.unread).length

    return {
      team,
      members,
      leads,
      specialists,
      totalTokens,
      unreadCount
    }
  })

  const soloBots = individualBots.filter((b) => !assignedIds.has(b.botId))
  return { teams, soloBots, individualBots, teamNameByBotId }
}

function renderBotRosterSection(snap) {
  const botHealth = snap.botHealth ?? []
  const topo = getTopology()
  if (botHealth.length === 0 && topo.customNodes.length === 0) return ''

  const mode = state.botViewMode
  const hiddenSet = new Set(topo.hiddenBotIds || [])
  const grouped = groupBotsByTeam(botHealth)

  // Merge user-created custom nodes into their selected team or solo list
  const customBots = (topo.customNodes || []).map((n) => ({
    botId: n.id,
    name: n.name,
    isCustomNode: true,
    teamId: n.teamId || '',
    customRole: n.role || 'member',
    state: 'custom',
    unread: false,
    todayTokens: 0,
    soulEstTokens: 0,
    soulWarn: false,
    latestModel: n.latestModel || '',
    currentTaskSummary: n.currentTaskSummary || '',
    hasUnfinishedTask: Boolean(n.currentTaskSummary),
    sessions: []
  }))

  const teams = grouped.teams.map((t) => {
    const teamCustoms = customBots.filter((c) => c.teamId === t.team.botId)
    const allMembers = [...t.members, ...teamCustoms].filter((b) => !hiddenSet.has(b.botId))
    const leads = [
      ...t.leads.filter((b) => !hiddenSet.has(b.botId)),
      ...teamCustoms.filter((c) => c.customRole === 'lead' && !hiddenSet.has(c.botId))
    ]
    const specialists = [
      ...t.specialists.filter((b) => !hiddenSet.has(b.botId)),
      ...teamCustoms.filter((c) => c.customRole !== 'lead' && !hiddenSet.has(c.botId))
    ]
    for (const c of teamCustoms) grouped.teamNameByBotId.set(c.botId, t.team.name)
    return {
      ...t,
      members: allMembers,
      leads,
      specialists
    }
  })

  const matchedTeamIds = new Set(grouped.teams.map((t) => t.team.botId))
  const soloBots = [
    ...grouped.soloBots,
    ...customBots.filter((c) => !c.teamId || !matchedTeamIds.has(c.teamId))
  ].filter((b) => !hiddenSet.has(b.botId))

  const individualBots = [...grouped.individualBots, ...customBots].filter(
    (b) => !hiddenSet.has(b.botId)
  )
  const closedBots = grouped.individualBots.filter((b) => hiddenSet.has(b.botId))
  const teamNameByBotId = grouped.teamNameByBotId

  const tabItems = [
    { id: 'all', label: `全部 (${individualBots.length})`, dangerDot: false, activeDot: false, warnDot: false },
    ...teams.map(({ team, members, unreadCount }) => ({
      id: `team:${team.botId}`,
      label: `${team.name} (${members.length})`,
      dangerDot: isBotBlocked(team, snap) || members.some((m) => isBotBlocked(m, snap)),
      warnDot: Boolean(team.unread || unreadCount > 0),
      activeDot: members.some((m) => m.hasUnfinishedTask)
    }))
  ]
  if (soloBots.length > 0) {
    tabItems.push({
      id: 'solo',
      label: `独立个人 Bot (${soloBots.length})`,
      dangerDot: soloBots.some((b) => isBotBlocked(b, snap)),
      warnDot: soloBots.some((b) => b.unread),
      activeDot: soloBots.some((b) => b.hasUnfinishedTask)
    })
  }

  const validTabIds = new Set(tabItems.map((t) => t.id))
  const activeTeamTab = validTabIds.has(state.selectedTeamTab) ? state.selectedTeamTab : 'all'

  const visibleTeams =
    activeTeamTab === 'all'
      ? teams
      : activeTeamTab.startsWith('team:')
        ? teams.filter(({ team }) => `team:${team.botId}` === activeTeamTab)
        : []
  const visibleSoloBots = activeTeamTab === 'all' || activeTeamTab === 'solo' ? soloBots : []
  const visibleTableBots =
    activeTeamTab === 'all'
      ? individualBots
      : activeTeamTab === 'solo'
        ? soloBots
        : visibleTeams.flatMap((t) => t.members)

  const tabsHtml =
    tabItems.length > 1
      ? `<div class="team-tabs" role="tablist">
          ${tabItems
            .map(
              (t) => `<button class="team-tab ${activeTeamTab === t.id ? 'active' : ''}" data-team-tab="${esc(t.id)}">
                ${t.dangerDot ? `<span class="team-tab-dot team-tab-dot-danger" title="有阻塞待拍板"></span>` : t.warnDot ? `<span class="team-tab-dot team-tab-dot-warn" title="有未读回复"></span>` : t.activeDot ? `<span class="team-tab-dot"></span>` : ''}
                <span>${esc(t.label)}</span>
              </button>`
            )
            .join('')}
        </div>`
      : ''

  const addNodeFormHtml = state.showAddNodeForm
    ? `<div class="add-node-inline">
        <div style="font-size:12px;font-weight:600;margin-bottom:8px">新建工作框图（创建后可拖拽定位、拉线关联，并落盘下发到实际 Bot）</div>
        <div class="row-inline" style="flex-wrap:wrap;gap:8px">
          <input id="add-node-name" class="input" placeholder="框图名称（如：安全审查节点）" style="min-width:170px;flex:1" />
          <select id="add-node-team" class="input" style="min-width:140px">
            <option value="">独立个人 Bot</option>
            ${grouped.teams.map(({ team }) => `<option value="${esc(team.botId)}" ${activeTeamTab === `team:${team.botId}` ? 'selected' : ''}>${esc(team.name)}</option>`).join('')}
          </select>
          <select id="add-node-role" class="input" style="min-width:120px">
            <option value="member">L2 · 执行成员</option>
            <option value="lead">L1 · 负责人/调度</option>
          </select>
          <input id="add-node-model" class="input" placeholder="模型（可选）" style="min-width:130px" />
          <input id="add-node-task" class="input" placeholder="任务概要（可选）" style="min-width:200px;flex:1.5" />
          <button class="btn btn-primary btn-xs" data-action="confirm-add-node">确认新建</button>
          <button class="btn btn-secondary btn-xs" data-action="cancel-add-node">取消</button>
        </div>
      </div>`
    : ''

  const isDirty = hasUnsavedTopologyChanges()
  const unsavedLogs = state.draftChangeLogs || []
  const pendingChanges = topo.pendingChanges || []
  const pendingBarHtml = isDirty
    ? `<div class="pending-sync-bar">
        <div style="flex:1 1 200px;min-width:0">
          <strong>✎ 有 ${unsavedLogs.length || 1} 项未保存的团队修改（保存后才正式生效）：</strong>
          <span class="muted">${esc(unsavedLogs.slice(-3).map((c) => c.desc).join('；'))}${unsavedLogs.length > 3 ? ` 等 ${unsavedLogs.length} 项` : ''}</span>
        </div>
        <div class="row-inline" style="gap:6px">
          <button class="btn btn-primary btn-xs" data-action="save-topology" title="保存修改并在相关 Bot 完成当前步骤落盘后生效">保存并生效</button>
          <button class="btn btn-secondary btn-xs" data-action="reset-topology" title="放弃未保存的修改，恢复至上次保存状态">重置未保存修改</button>
        </div>
      </div>`
    : pendingChanges.length > 0
      ? `<div class="pending-sync-bar">
          <div style="flex:1 1 200px;min-width:0">
            <strong>⚡ 有 ${pendingChanges.length} 项已保存的拓扑调整待下发给 Bot：</strong>
            <span class="muted">${esc(pendingChanges.slice(-3).map((c) => c.desc).join('；'))}${pendingChanges.length > 3 ? ` 等 ${pendingChanges.length} 项` : ''}</span>
          </div>
          <div class="row-inline" style="gap:6px">
            <button class="btn btn-primary btn-xs" data-action="apply-topology" title="要求相关 Bot 完成当前步骤并落盘 HANDOFF_LATEST.md 后，再按新拓扑变化执行">安全落盘应用到实际任务</button>
            <button class="btn btn-secondary btn-xs" data-action="clear-pending-changes">清空</button>
          </div>
        </div>`
      : ''

  const closedBarHtml =
    closedBots.length > 0
      ? `<div class="closed-bots-bar">
          <span class="muted" style="font-size:11.5px">已关闭的框图（点击恢复）：</span>
          ${closedBots
            .map(
              (b) =>
                `<button class="btn btn-secondary btn-xs" data-action="restore-bot-card" data-bot-id="${esc(b.botId)}" data-bot-name="${esc(b.name)}">+ 恢复 ${esc(b.name)}</button>`
            )
            .join('')}
        </div>`
      : ''

  const hasCustomPositions = Object.keys(topo.positions || {}).length > 0

  const bodyHtml =
    mode === 'table'
      ? `<table>
          <thead><tr><th>Bot</th><th>所属团队</th><th>当前模型</th><th>最近工作内容</th><th>今日 Token</th><th>常驻提示词 (SOUL.md)</th><th>状态</th></tr></thead>
          <tbody>
            ${visibleTableBots
              .map((b) => {
                const blocked = isBotBlocked(b, snap)
                const paused = Boolean(topo.pausedBots?.[b.botId]?.paused)
                const statusPill = blocked
                  ? `<span class="pill pill-danger">${esc(getBotBlockTag(b))}</span>`
                  : b.unread
                    ? `<span class="pill pill-warn">未读</span>`
                    : `<span class="pill pill-muted">${esc(paused ? 'paused' : b.state)}</span>`
                return `<tr>
                  <td>
                    <div class="row-inline bot-jump-link" data-open-bot-id="${esc(b.botId)}" data-open-ws-id="${esc(b.workspaceId || '')}" data-open-ws-path="${esc(b.path || '')}" data-open-terminal-id="${esc(b.primaryTerminalId || '')}" data-open-name="${esc(b.name)}" title="点击跳转到「${esc(b.name)}」的会话">
                      ${renderAvatar({ name: b.name, avatarDataUrl: b.avatarDataUrl, status: blocked ? 'blocked' : b.state, unread: b.unread, size: 'sm' })}
                      <strong>${esc(b.name)}</strong>
                      ${blocked ? `<span class="pill pill-danger">阻塞</span>` : ''}
                      ${b.unread ? `<span class="pill pill-warn">未读</span>` : ''}
                    </div>
                  </td>
                  <td>${teamNameByBotId.get(b.botId) ? `<span class="team-badge">${esc(teamNameByBotId.get(b.botId))}</span>` : `<span class="muted">独立个人</span>`}</td>
                  <td>${b.latestModel ? `<span class="model-pill">◆ ${esc(b.latestModel)}</span>` : '<span class="muted">-</span>'}</td>
                  <td class="muted">${esc(b.currentTaskSummary || b.latestWorkTitle || '暂无近期会话')}</td>
                  <td>${b.todayTokens ? `<strong>${formatTokens(b.todayTokens)}</strong>` : '<span class="muted">0</span>'}</td>
                  <td>${b.soulEstTokens > 0 ? `${formatTokens(b.soulEstTokens)} tok ${b.soulWarn ? `<span class="pill pill-danger">偏长</span>` : `<span class="pill pill-ready">精简</span>`}` : '<span class="muted">-</span>'}</td>
                  <td>${statusPill}</td>
                </tr>`
              })
              .join('')}
          </tbody>
        </table>`
      : `<div class="org-tree">
          ${visibleTeams
            .map(({ team, members, leads, specialists, totalTokens, unreadCount }, teamIdx) => {
              const hasTeamFlow = members.some((m) => m.isRunning && !topo.pausedBots?.[m.botId]?.paused)
              const zoomKey = `team:${team.botId}`
              const z = Math.round(Math.max(0.4, Math.min(1.5, Number(state.teamZooms?.[zoomKey]) || 1)) * 100) / 100
              const zoomPct = Math.round(z * 100)
              const canvasStyle =
                z === 1
                  ? ''
                  : z < 1
                    ? `width:${(100 / z).toFixed(2)}%;transform:scale(${z});transform-origin:top left`
                    : `width:100%;transform:scale(${z});transform-origin:top left`
              return `<div class="team-group-box">
                <div class="team-group-head">
                  <div class="team-group-title bot-jump-link" data-open-bot-id="${esc(team.botId)}" data-open-ws-id="${esc(team.workspaceId || '')}" data-open-ws-path="${esc(team.path || '')}" data-open-name="${esc(team.name)}" title="点击进入「${esc(team.name)}」群聊会话">
                    ${renderAvatar({ name: team.name, avatarDataUrl: team.avatarDataUrl, status: team.state, unread: team.unread, size: 'sm' })}
                    <span>${esc(team.name)}</span>
                    <span class="team-badge">逻辑团队</span>
                    ${hasTeamFlow ? `<span class="team-flow-tag">⚡ 任务流转中</span>` : ''}
                    ${team.unread ? `<span class="pill pill-warn">群内有未读</span>` : ''}
                    <span class="muted" style="font-size:11px;font-weight:400">进入群聊 ↗</span>
                  </div>
                  <div class="row-inline" style="gap:6px">
                    <div class="zoom-control-group" title="缩放该团队内的 Bot 画布（也可在此区域按住 Ctrl/⌘ + 滚轮缩放）">
                      <button class="btn btn-secondary btn-xs" data-action="team-zoom-out" data-zoom-key="${esc(zoomKey)}" ${zoomPct <= 40 ? 'disabled' : ''} title="缩小团队画布">−</button>
                      <button class="btn btn-secondary btn-xs zoom-label" data-action="team-zoom-reset" data-zoom-key="${esc(zoomKey)}" title="重置为 100%">${zoomPct}%</button>
                      <button class="btn btn-secondary btn-xs" data-action="team-zoom-in" data-zoom-key="${esc(zoomKey)}" ${zoomPct >= 150 ? 'disabled' : ''} title="放大团队画布">+</button>
                    </div>
                    <span class="pill pill-muted">${members.length} 个成员 Bot</span>
                    ${totalTokens > 0 ? `<span class="pill pill-running">团队今日 ${formatTokens(totalTokens)} tok</span>` : ''}
                    ${unreadCount > 0 ? `<span class="pill pill-warn">${unreadCount} 人未读</span>` : ''}
                  </div>
                </div>
                <div class="team-canvas-viewport" data-zoom-key="${esc(zoomKey)}">
                  <div class="team-canvas-sizer">
                    <div class="team-canvas-inner" data-zoom-canvas="${esc(zoomKey)}" data-zoom="${z}" style="${canvasStyle}">
                      <div class="team-tree-stage" data-team-key="t-${teamIdx}">
                        <svg class="team-tree-svg"></svg>
                        <div class="team-tree-content">
                          ${
                            leads.length > 0
                              ? `<div>
                                   <div class="org-tier-label">L1 · 团队负责人 / 调度路由（${leads.length}）</div>
                                   <div class="org-root-row">${leads.map((b) => renderBotCard(b, 'data-team-role="lead"')).join('')}</div>
                                 </div>`
                              : ''
                          }
                          ${
                            specialists.length > 0
                              ? `<div>
                                   <div class="org-tier-label">L2 · 专业执行与验证成员（${specialists.length}）</div>
                                   <div class="org-children-grid">
                                     ${specialists.map((b) => renderBotCard(b, 'data-team-role="member"')).join('')}
                                   </div>
                                 </div>`
                              : leads.length === 0
                                ? `<div class="muted">暂无已匹配的团队成员 Bot</div>`
                                : ''
                          }
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>`
            })
            .join('')}
          ${
            visibleSoloBots.length > 0
              ? (() => {
                  const zoomKey = 'solo'
                  const z = Math.round(Math.max(0.4, Math.min(1.5, Number(state.teamZooms?.[zoomKey]) || 1)) * 100) / 100
                  const zoomPct = Math.round(z * 100)
                  const canvasStyle =
                    z === 1
                      ? ''
                      : z < 1
                        ? `width:${(100 / z).toFixed(2)}%;transform:scale(${z});transform-origin:top left`
                        : `width:100%;transform:scale(${z});transform-origin:top left`
                  return `<div class="${visibleTeams.length > 0 ? 'org-solo-section' : ''}">
                    <div class="row-inline" style="justify-content:space-between;margin-bottom:6px">
                      <div class="org-tier-label" style="margin-bottom:0">独立个人 Bot（${visibleSoloBots.length}）</div>
                      <div class="zoom-control-group" title="缩放独立 Bot 画布（也可按住 Ctrl/⌘ + 滚轮缩放）">
                        <button class="btn btn-secondary btn-xs" data-action="team-zoom-out" data-zoom-key="solo" ${zoomPct <= 40 ? 'disabled' : ''}>−</button>
                        <button class="btn btn-secondary btn-xs zoom-label" data-action="team-zoom-reset" data-zoom-key="solo">${zoomPct}%</button>
                        <button class="btn btn-secondary btn-xs" data-action="team-zoom-in" data-zoom-key="solo" ${zoomPct >= 150 ? 'disabled' : ''}>+</button>
                      </div>
                    </div>
                    <div class="team-canvas-viewport" data-zoom-key="solo">
                      <div class="team-canvas-sizer">
                        <div class="team-canvas-inner" data-zoom-canvas="solo" data-zoom="${z}" style="${canvasStyle}">
                          <div class="team-tree-stage" data-team-key="solo">
                            <svg class="team-tree-svg"></svg>
                            <div class="team-tree-content">
                              <div class="bot-roster-grid">${visibleSoloBots.map((b) => renderBotCard(b)).join('')}</div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>`
                })()
              : ''
          }
        </div>`

  const summaryPill = teams.length > 0 ? `${teams.length} 个团队 · ${individualBots.length} 个 Bot` : `共 ${individualBots.length} 个 Bot`

  return `<div class="card" id="section-bots">
    <div class="card-header">
      <div>
        <h2 class="card-title">Bot 团队分类与实时工作（头像 · 团队归属 · 工作内容）</h2>
        <span class="muted">团队内支持自由拖拽扩充画布、独立缩放、拉线关联；修改在点击「保存」后生效，「重置」可恢复未保存修改</span>
      </div>
      <div class="row-inline" style="gap:6px">
        <button class="btn btn-secondary btn-xs" data-action="open-add-node">+ 新建框图</button>
        <button class="btn ${isDirty ? 'btn-primary' : 'btn-secondary'} btn-xs" data-action="save-topology" ${isDirty ? '' : 'disabled'} title="保存当前团队框图与连线修改并生效">${isDirty ? `保存 (${unsavedLogs.length || 1})` : '保存'}</button>
        <button class="btn btn-secondary btn-xs" data-action="reset-topology" ${isDirty ? '' : 'disabled'} title="放弃未保存的修改，恢复至上次保存状态">重置</button>
        ${hasCustomPositions ? `<button class="btn btn-secondary btn-xs" data-action="reset-layout" title="将所有框图恢复到默认网格位置">还原默认布局</button>` : ''}
        <button class="btn btn-secondary btn-xs" data-action="toggle-bot-view">${mode === 'cards' ? '切换审计表格' : '切换团队层级视图'}</button>
        <span class="pill pill-muted">${summaryPill}</span>
      </div>
    </div>
    ${tabsHtml}
    ${addNodeFormHtml}
    ${pendingBarHtml}
    ${closedBarHtml}
    ${bodyHtml}
  </div>`
}

function renderRunCausalCard(snap, run) {
  const doneCount = run.nodes.filter((n) => n.state === 'done').length
  const runCount = run.nodes.filter((n) => n.state === 'running').length
  const readyCount = run.nodes.filter((n) => n.state === 'ready').length
  const hasAnyExplicitDeps = run.nodes.some((n) => (n.dependsOn?.length ?? 0) > 0 || n.parentTaskId)
  const defaultHide = !hasAnyExplicitDeps && run.nodes.length > 8 && doneCount > 0 && doneCount < run.nodes.length
  const hideDone =
    state.hideDoneRuns[run.id] !== undefined ? state.hideDoneRuns[run.id] : defaultHide
  const displayedNodes = hideDone ? run.nodes.filter((n) => n.state !== 'done') : run.nodes
  const viewMode = state.runViewMode[run.id] ?? 'dag'

  const graph = computeCausalGraph(displayedNodes)
  lastGraphsByRun.set(run.id, graph)

  const selectedId =
    state.selectedNode?.runId === run.id ? state.selectedNode.taskId : null
  const causes = selectedId ? graph.getCauses(selectedId) : new Set()
  const effects = selectedId ? graph.getEffects(selectedId) : new Set()
  const selectedNodeObj = selectedId
    ? displayedNodes.find((n) => n.taskId === selectedId) ?? null
    : null

  const shortTitle = (id) => {
    const t = graph.nodeMap.get(id)?.title ?? id
    return t.length > 14 ? `${t.slice(0, 14)}…` : t
  }

  const renderNodeCardInner = (n, { isDag }) => {
    const botMatch = findBotForLabel(snap, n.assignee || n.title)
    const avatarName = n.assignee || botMatch?.name || n.title
    const parentIds = graph.parentsMap.get(n.taskId) ?? []
    const childIds = graph.childrenMap.get(n.taskId) ?? []
    const isSel = selectedId === n.taskId
    const isCause = selectedId && causes.has(n.taskId)
    const isEffect = selectedId && effects.has(n.taskId)
    const isDimmed = selectedId && !isSel && !isCause && !isEffect

    const previewText = n.waitingReason
      ? `等待原因：${n.waitingReason}`
      : n.workSummary || '暂无工作内容摘要'

    const statePillCls =
      n.state === 'blocked'
        ? 'danger'
        : n.state === 'running'
          ? 'running'
          : n.state === 'ready'
            ? 'ready'
            : 'muted'

    const inChip =
      parentIds.length > 0
        ? `<span class="causal-chip causal-chip-in" title="上游依赖：${esc(parentIds.map((id) => graph.nodeMap.get(id)?.title || id).join('、'))}">↖ 依赖: ${esc(shortTitle(parentIds[0]))}${parentIds.length > 1 ? ` +${parentIds.length - 1}` : ''}</span>`
        : ''
    const outChip =
      childIds.length > 0
        ? `<span class="causal-chip causal-chip-out" title="下游触发：${esc(childIds.map((id) => graph.nodeMap.get(id)?.title || id).join('、'))}">↘ 触发: ${esc(shortTitle(childIds[0]))}${childIds.length > 1 ? ` +${childIds.length - 1}` : ''}</span>`
        : ''

    return `<div
      class="dag-node node-${esc(n.state)} ${isSel ? 'node-selected' : ''} ${isCause ? 'node-cause' : ''} ${isEffect ? 'node-effect' : ''} ${isDimmed ? 'node-dimmed' : ''}"
      ${isDag ? `data-dag-node="${esc(n.taskId)}"` : ''}
      data-card-run="${esc(run.id)}"
      data-card-task="${esc(n.taskId)}"
    >
      ${isDag && parentIds.length > 0 ? `<span class="dag-port dag-port-in"></span>` : ''}
      ${isDag && childIds.length > 0 ? `<span class="dag-port dag-port-out"></span>` : ''}
      <div class="dag-node-head">
        ${renderAvatar({
          name: avatarName,
          avatarDataUrl: botMatch?.avatarDataUrl ?? null,
          status: n.state,
          unread: false,
          size: 'sm'
        })}
        <div class="dag-node-title" title="${esc(n.title)}">${esc(n.title)}</div>
        <span class="pill pill-${statePillCls}">${esc(n.state)}</span>
      </div>
      <div class="dag-work-preview" title="${esc(previewText)}">${esc(previewText)}</div>
      <div class="dag-dep-row">
        ${inChip}
        ${outChip}
        <span class="pill pill-muted">${esc(n.agentId || '动态分配')}${n.model ? ` · ${esc(n.model)}` : ''}</span>
        ${n.humanGate ? `<span class="pill pill-warn">人工 Gate</span>` : ''}
      </div>
      <div class="node-actions">
        <button class="btn btn-xs" data-action="select-node" data-run="${esc(run.id)}" data-task="${esc(n.taskId)}">干预 / 派发</button>
        <button class="btn btn-secondary btn-xs" data-action="toggle-skip" data-run="${esc(run.id)}" data-task="${esc(n.taskId)}" data-skipped="${n.skipped ? '1' : '0'}">${n.skipped ? '恢复' : '跳过'}</button>
        <button class="btn btn-secondary btn-xs" data-action="toggle-gate" data-run="${esc(run.id)}" data-task="${esc(n.taskId)}" data-gate="${n.humanGate ? '1' : '0'}">${n.humanGate ? '关 Gate' : '设 Gate'}</button>
      </div>
    </div>`
  }

  const renderTreeView = () => {
    const rendered = new Set()
    const roots = displayedNodes.filter((n) => (graph.parentsMap.get(n.taskId)?.length ?? 0) === 0)
    const startNodes = roots.length > 0 ? roots : displayedNodes.slice(0, 1)

    const renderBranch = (node, depth = 0) => {
      if (rendered.has(node.taskId) || depth > 8) return ''
      rendered.add(node.taskId)
      const kids = (graph.childrenMap.get(node.taskId) ?? [])
        .map((id) => graph.nodeMap.get(id))
        .filter((k) => k && !rendered.has(k.taskId))
      return `<div class="tree-branch">
        ${renderNodeCardInner(node, { isDag: false })}
        ${
          kids.length > 0
            ? `<div class="tree-children">
                ${kids.map((k) => `<div class="tree-child-wrap">${renderBranch(k, depth + 1)}</div>`).join('')}
              </div>`
            : ''
        }
      </div>`
    }

    const htmlParts = startNodes.map((r) => renderBranch(r, 0))
    for (const n of displayedNodes) {
      if (!rendered.has(n.taskId)) htmlParts.push(renderBranch(n, 0))
    }
    return `<div class="causal-tree">${htmlParts.join('')}</div>`
  }

  const bodyHtml =
    displayedNodes.length === 0
      ? `<p class="muted">当前筛选下没有可显示的节点。</p>`
      : viewMode === 'tree'
        ? renderTreeView()
        : `<div class="dag-legend">
            <span class="legend-item"><span class="legend-line legend-depends"></span>强依赖 (dependsOn)</span>
            <span class="legend-item"><span class="legend-line legend-parent"></span>父子拆分 (parent)</span>
            ${
              !graph.hasExplicitEdges && displayedNodes.length > 1
                ? `<span class="legend-item"><span class="legend-line legend-sequence"></span>状态阶段流转（CLI 暂未返回显式 dependsOn）</span>`
                : ''
            }
            <span>· 点击任意节点高亮上下游因果链</span>
            ${
              selectedNodeObj
                ? `<span class="pill pill-running">已选中：${esc(selectedNodeObj.title)}（上游因 ${causes.size} · 下游果 ${effects.size}）</span>
                   <button class="btn btn-secondary btn-xs" id="btn-clear-causal">清除高亮</button>`
                : ''
            }
          </div>
          <div class="dag-viewport">
            <div class="dag-stage" data-dag-run="${esc(run.id)}">
              <svg class="dag-svg"></svg>
              <div class="dag-tiers">
                ${graph.layers
                  .map(
                    (tierNodes, tierIdx) => `<div class="dag-tier">
                      <div class="dag-tier-header">${esc(graph.tierLabels[tierIdx] || `L${tierIdx + 1}`)}（${tierNodes.length}）</div>
                      <div class="dag-tier-nodes">
                        ${tierNodes.map((n) => renderNodeCardInner(n, { isDag: true })).join('')}
                      </div>
                    </div>`
                  )
                  .join('')}
              </div>
            </div>
          </div>`

  return `<div class="card">
    <div class="card-header">
      <div>
        <h2 class="card-title">${esc(run.objective)}</h2>
        <span class="muted">Run: ${esc(run.id)} · ${doneCount} 完成 / ${runCount} 运行中 / ${readyCount} 就绪 · 下一步：${esc(run.nextNodeTitle || (runCount > 0 ? '等待运行中节点完成' : '无待执行节点'))}</span>
      </div>
      <div class="row-inline">
        <button class="btn btn-secondary btn-xs" data-action="toggle-run-view" data-run="${esc(run.id)}">${viewMode === 'dag' ? '缩进层级树' : '连线因果图'}</button>
        ${
          doneCount > 0
            ? `<button class="btn btn-secondary btn-xs" data-action="toggle-hide-done" data-run="${esc(run.id)}" data-hide="${hideDone ? '1' : '0'}">${hideDone ? `展开全部阶段 (+${doneCount})` : '仅看活跃节点'}</button>`
            : ''
        }
        <button class="btn btn-secondary btn-xs" data-action="open-insert" data-run="${esc(run.id)}">+ 插入角色节点</button>
        <span class="pill pill-running">${esc(run.status)}</span>
      </div>
    </div>
    ${bodyHtml}
  </div>`
}

function renderBoard() {
  const el = document.getElementById('view-board')
  const snap = state.snapshot
  if (!snap) {
    el.innerHTML = `<div class="card"><p class="muted">${esc(state.error || '正在加载战情数据…')}</p></div>`
    return
  }

  lastGraphsByRun.clear()

  const { waitingOnMe = [], unreadItems = [], runningAgents = [], readyTasks = [] } = snap.triage
  const runs = snap.runs ?? []

  const waitingHtml =
    waitingOnMe.length === 0 && unreadItems.length === 0
      ? `<p class="muted">当前没有 Bot 在等你审批、回答或未读消息。</p>`
      : `${
          waitingOnMe.length > 0
            ? `<table>
                <thead><tr><th>Bot / 标题（点击进入会话）</th><th>工作空间 / 分支</th><th>Agent</th><th>状态</th></tr></thead>
                <tbody>
                  ${waitingOnMe
                    .map((w) => {
                      const botMatch = findBotForLabel(snap, w.workspaceName || w.title)
                      return `<tr class="bot-jump-link" data-open-bot-id="${esc(botMatch?.botId || '')}" data-open-ws-id="${esc(w.workspaceId || '')}" data-open-ws-path="${esc(w.workspacePath || botMatch?.path || '')}" data-open-terminal-id="${esc(w.terminalId || '')}" data-open-name="${esc(w.workspaceName || w.title)}" title="点击跳转到「${esc(w.workspaceName || w.title)}」处理阻塞">
                        <td>
                          <div class="row-inline">
                            ${renderAvatar({ name: w.workspaceName || w.title, avatarDataUrl: botMatch?.avatarDataUrl ?? null, status: 'blocked', size: 'sm' })}
                            <strong>${esc(w.title)}</strong>
                            <span class="muted" style="font-size:11px">↗</span>
                          </div>
                        </td>
                        <td>${esc(w.workspaceName)} ${w.branch ? `<span class="muted">(${esc(w.branch)})</span>` : ''}</td>
                        <td>${esc(w.agentKind)}</td>
                        <td><span class="pill pill-danger" title="${esc(w.reason || w.status)}">${esc(w.isQuotaExhausted ? '阻塞·Token耗尽暂停' : w.blockReason ? `阻塞·${w.blockReason}` : `阻塞·待拍板 (${w.status})`)}</span></td>
                      </tr>`
                    })
                    .join('')}
                </tbody>
              </table>`
            : ''
        }
        ${
          unreadItems.length > 0
            ? `<div style="margin-top:${waitingOnMe.length > 0 ? '10px' : '0'}">
                <div class="muted" style="margin-bottom:6px">有未读回复 / 待查看（${unreadItems.length} 项）：</div>
                <div class="row-inline" style="flex-wrap:wrap;gap:6px">
                  ${unreadItems
                    .map((u) => {
                      const botMatch = findBotForLabel(snap, u.name)
                      const pillCls = u.isBlocked ? 'pill-danger' : 'pill-warn'
                      return `<span class="pill ${pillCls} bot-jump-link" style="gap:6px;padding:3px 9px 3px 4px" data-open-bot-id="${esc(u.botId || botMatch?.botId || '')}" data-open-ws-id="${esc(u.workspaceId || '')}" data-open-ws-path="${esc(u.path || '')}" data-open-terminal-id="${esc(u.terminalId || botMatch?.primaryTerminalId || '')}" data-open-name="${esc(u.name)}" title="点击跳转到「${esc(u.name)}」">
                        ${renderAvatar({ name: u.name, avatarDataUrl: botMatch?.avatarDataUrl ?? null, status: u.isBlocked ? 'blocked' : u.state, unread: true, size: 'sm' })}
                        ${u.isBot ? 'Bot' : '工作区'} · ${esc(u.name)}${u.isBlocked ? '（阻塞）' : ''} ↗
                      </span>`
                    })
                    .join('')}
                </div>
              </div>`
            : ''
        }`

  const alerts = snap.alerts ?? []
  const usageStale = Boolean(snap.lazyMeta?.usageStale)
  const alertsHtml = !state.lazy.alertsExpanded
    ? `<div class="card" id="section-alerts">
        <div class="card-header" style="margin-bottom:0">
          <div class="row-inline" style="gap:8px">
            <h2 class="card-title">省 Token 实时诊断与治理建议</h2>
            <span class="pill ${alerts.length > 0 ? 'pill-warn' : 'pill-muted'}">${alerts.length > 0 ? `${alerts.length} 条建议` : usageStale ? '按需懒加载' : '状态良好'}</span>
          </div>
          <button class="btn btn-secondary btn-xs" data-action="toggle-lazy-alerts">${state.lazy.usageLoading ? '扫描中…' : '展开诊断 ▾'}</button>
        </div>
      </div>`
    : `<div class="card" id="section-alerts">
        <div class="card-header">
          <div>
            <h2 class="card-title">省 Token 实时诊断与治理建议</h2>
            <span class="muted">${state.lazy.usageLoading ? '正在按需扫描最新 Token 用量日志…' : '自动检测长会话膨胀、负责人占比过高与 SOUL.md 偏长问题'}</span>
          </div>
          <div class="row-inline" style="gap:6px">
            <span class="pill ${alerts.length > 0 ? 'pill-warn' : 'pill-muted'}">${alerts.length} 条建议</span>
            <button class="btn btn-secondary btn-xs" data-action="toggle-lazy-alerts">收起 ▴</button>
          </div>
        </div>
        ${
          alerts.length === 0
            ? `<p class="muted">${state.lazy.usageLoading ? '正在扫描用量诊断…' : '当前未检测到会话膨胀或 SOUL 偏长告警。'}</p>`
            : `<div class="alert-list">${alerts
                .map(
                  (a) => `<div class="alert-item alert-${esc(a.severity)}">
                    <div>
                      <strong>${esc(a.title)}</strong>
                      <div class="muted">${esc(a.detail)}</div>
                    </div>
                    <div class="row-inline">
                      ${
                        a.botId
                          ? `<button class="btn btn-xs" title="为该 Bot 开启全新对话，清空膨胀的历史上下文以节省 Token" data-action="rotate-bot" data-bot-id="${esc(a.botId)}" data-bot-name="${esc(a.botName || a.botId)}">新开会话</button>`
                          : ''
                      }
                      ${
                        a.kind === 'lead_heavy' || a.kind === 'soul_bloat'
                          ? `<button class="btn btn-secondary btn-xs" data-tab="policy">查看省 Token 模板</button>`
                          : ''
                      }
                    </div>
                  </div>`
                )
                .join('')}</div>`
        }
      </div>`

  const visibleRuns = runs.filter(
    (r) => !(r.nodes.length === 0 && (r.id === 'run_unbound' || r.id === 'run_legacy_local'))
  )

  let orchAndReadyHtml = ''
  if (!state.lazy.orchExpanded) {
    const orchSummary = state.lazy.orchLoaded
      ? `${visibleRuns.length} 个编排任务 · ${readyTasks.length} 项就绪`
      : '按需懒加载（点击后拉取编排任务图与就绪队列）'
    orchAndReadyHtml = `<div class="card" id="section-ready">
      <div class="card-header" style="margin-bottom:0">
        <div class="row-inline" style="gap:8px;flex-wrap:wrap">
          <h2 class="card-title">编排因果依赖关系图 & 就绪队列</h2>
          <span class="pill pill-muted">${esc(orchSummary)}</span>
        </div>
        <button class="btn btn-secondary btn-xs" data-action="toggle-lazy-orch">展开并加载 ▾</button>
      </div>
    </div>`
  } else if (state.lazy.orchLoading && !state.lazy.orchLoaded) {
    orchAndReadyHtml = `<div class="card" id="section-ready">
      <div class="card-header">
        <h2 class="card-title">编排因果依赖关系图 & 就绪队列</h2>
        <button class="btn btn-secondary btn-xs" data-action="toggle-lazy-orch">收起 ▴</button>
      </div>
      <p class="muted">正在按需拉取 Orca 编排任务与依赖关系…</p>
    </div>`
  } else {
    const runsHtml =
      visibleRuns.length === 0
        ? `<div class="card">
            <div class="card-header">
              <h2 class="card-title">编排因果依赖关系图（按实际任务动态渲染）</h2>
              <div class="row-inline" style="gap:6px">
                <button class="btn btn-secondary btn-xs" data-action="refresh-lazy-orch">${state.lazy.orchLoading ? '刷新中…' : '刷新编排'}</button>
                <button class="btn btn-secondary btn-xs" data-action="toggle-lazy-orch">收起 ▴</button>
              </div>
            </div>
            <p class="muted">当前未检测到活跃的 Orchestration Run。点击右上角「+ 新建动态任务」即可按难度动态组装角色并初始化统一产物目录。下方为本机正在运行的 Bot 队伍（${runningAgents.length} 个）：</p>
            ${
              runningAgents.length > 0
                ? `<div class="swimlane">${runningAgents
                    .map((a) => {
                      const botMatch = findBotForLabel(snap, a.workspaceName || a.title)
                      return `<div class="node-card node-running">
                        <div class="dag-node-head">
                          ${renderAvatar({ name: a.workspaceName || a.title, avatarDataUrl: botMatch?.avatarDataUrl ?? null, status: a.status, size: 'sm' })}
                          <div class="dag-node-title">${esc(a.title)}</div>
                          <span class="pill pill-running">${esc(a.status)}</span>
                        </div>
                        <div class="muted">${esc(a.workspaceName)} · ${esc(a.agentKind)}</div>
                      </div>`
                    })
                    .join('')}</div>`
                : ''
            }
          </div>`
        : visibleRuns.map((run) => renderRunCausalCard(snap, run)).join('')

    const readyHtml =
      readyTasks.length === 0
        ? `<p class="muted">暂无等待派发的就绪任务。</p>`
        : `<div class="row-inline">${readyTasks
            .map(
              (t) => `<button class="pill pill-ready" style="background:transparent;cursor:pointer" data-action="select-node" data-run="${esc(t.runId)}" data-task="${esc(t.taskId)}">${esc(t.title)} (${esc(t.runId)}) → 去派发</button>`
            )
            .join('')}</div>`

    orchAndReadyHtml = `
      ${runsHtml}
      <div class="card" id="section-ready">
        <div class="card-header">
          <h2 class="card-title">就绪队列（Ready）</h2>
          <div class="row-inline" style="gap:6px">
            <span class="pill pill-ready">${readyTasks.length} 项就绪</span>
            <button class="btn btn-secondary btn-xs" data-action="toggle-lazy-orch">收起 ▴</button>
          </div>
        </div>
        ${readyHtml}
      </div>
    `
  }

  el.innerHTML = `
    ${renderPlannerCard(snap)}
    ${renderInsertNodeCard(snap)}
    ${renderNodeDrawer(snap)}
    <div class="card" id="section-waiting">
      <div class="card-header">
        <h2 class="card-title">谁在等我（阻塞待拍板 / 未读回复）</h2>
        <div class="row-inline" style="gap:6px">
          <span class="pill ${waitingOnMe.length > 0 ? 'pill-danger' : 'pill-muted'}">${waitingOnMe.length} 阻塞·待拍板</span>
          <span class="pill ${unreadItems.length > 0 ? 'pill-warn' : 'pill-muted'}">${unreadItems.length} 未读</span>
        </div>
      </div>
      ${waitingHtml}
    </div>
    ${renderBotRosterSection(snap)}
    ${alertsHtml}
    ${orchAndReadyHtml}
  `

  scheduleDagRedraw()
}

function renderArtifacts() {
  const el = document.getElementById('view-artifacts')
  const snap = state.snapshot
  if (!snap) return

  const workspaces = (snap.workspaces ?? []).filter((w) => w.path)

  el.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">统一任务产物目录与人工拍板（File-First Handoff）</h2>
          <span class="muted">所有角色交接、共享事实（01-facts.md）与人工裁决（02-decisions.md）均落盘可查，支持在线编辑保存与一键预扫。</span>
        </div>
        <div class="row-inline">
          <select id="art-ws-select">
            ${
              workspaces.length > 0
                ? workspaces
                    .map(
                      (w) => `<option value="${esc(w.path)}" ${w.path === state.artifactWorkspacePath ? 'selected' : ''}>${esc(w.displayName || w.name || w.path)}</option>`
                    )
                    .join('')
                : `<option value="">无本地工作空间</option>`
            }
          </select>
          <select id="art-task-select">
            ${
              state.workspaceTasks.length > 0
                ? state.workspaceTasks
                    .map(
                      (t) => `<option value="${esc(t.taskId)}" ${t.taskId === state.selectedArtifactTaskId ? 'selected' : ''}>${esc(t.taskId)}</option>`
                    )
                    .join('')
                : `<option value="">暂无任务目录</option>`
            }
          </select>
          <button class="btn btn-secondary btn-xs" id="btn-reload-artifacts">加载产物</button>
        </div>
      </div>

      ${
        state.selectedArtifactTaskId
          ? `<div class="row-inline" style="margin-bottom:8px">
              <button class="btn btn-secondary btn-xs" id="btn-scan-facts">自动预扫写入 01-facts.md</button>
              <button class="btn btn-secondary btn-xs" id="btn-gen-digest">生成负责人摘要 04-summary.md</button>
              ${
                state.selectedArtifactFile
                  ? `<button class="btn btn-xs" id="btn-save-artifact">保存当前文件 (${esc(state.selectedArtifactFile)})</button>`
                  : ''
              }
            </div>
            <div class="row-inline" style="margin-bottom:10px">
              <input type="text" id="decision-input" placeholder="输入人工拍板结论或约束（直接写入 02-decisions.md，终结 Bot 来回追问）" style="flex:1;min-width:260px" />
              <button class="btn btn-xs" id="btn-record-decision">写入决策账本</button>
            </div>`
          : ''
      }

      <div class="split-pane">
        <div class="file-list">
          ${
            state.artifactFiles.length > 0
              ? state.artifactFiles
                  .map(
                    (f) => `<button class="file-item ${f.relativePath === state.selectedArtifactFile ? 'active' : ''}" data-art-file="${esc(f.relativePath)}">${esc(f.name)}</button>`
                  )
                  .join('')
              : `<span class="muted">选择工作空间后点击「加载产物」，或在战情图新建任务初始化目录。</span>`
          }
        </div>
        <div>
          <textarea id="artifact-editor" class="spec-editor" style="min-height:300px" placeholder="选择左侧产物文件查看或编辑内容…">${esc(state.artifactContent || '')}</textarea>
        </div>
      </div>
    </div>
  `
}

const CHART_PALETTE = [
  '#5b8cff',
  '#10b981',
  '#f59e0b',
  '#a855f7',
  '#ec4899',
  '#06b6d4',
  '#f97316',
  '#84cc16',
  '#94a3b8'
]

let lastChartContext = null

function buildSmoothLinePath(points) {
  if (points.length === 0) return ''
  if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)]
    const p1 = points[i]
    const p2 = points[i + 1]
    const p3 = points[Math.min(points.length - 1, i + 2)]
    const cp1x = p1.x + (p2.x - p0.x) / 6
    const cp1y = p1.y + (p2.y - p0.y) / 6
    const cp2x = p2.x - (p3.x - p1.x) / 6
    const cp2y = p2.y - (p3.y - p1.y) / 6
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`
  }
  return d
}

function buildUsageTrendChartHtml(usage) {
  const range = state.usageChartRange || '7d'
  const dim = state.usageChartDim || 'model'
  const ts = usage?.timeSeries?.[range]
  const labels = ts?.labels ?? []
  const allSeries = ts?.byDimension?.[dim]?.series ?? []
  const hiddenMap = state.usageHiddenSeries?.[dim] ?? {}

  if (labels.length === 0) {
    lastChartContext = null
    return `<p class="muted">暂无 ${esc(range)} 时间序列数据，请点击「重新扫描」。</p>`
  }

  const coloredSeries = allSeries.map((s, idx) => ({
    ...s,
    color: CHART_PALETTE[idx % CHART_PALETTE.length],
    hidden: Boolean(hiddenMap[s.key])
  }))
  const visibleSeries = coloredSeries.filter((s) => !s.hidden)

  const width = 760
  const height = 230
  const padL = 56
  const padR = 18
  const padT = 18
  const padB = 30
  const plotW = width - padL - padR
  const plotH = height - padT - padB
  const n = labels.length

  let maxVal = 0
  for (const s of visibleSeries) {
    for (const v of s.values) {
      if (v > maxVal) maxVal = v
    }
  }
  if (maxVal <= 0) maxVal = 1000
  const mag = Math.pow(10, Math.floor(Math.log10(maxVal)))
  const niceMax = Math.ceil((maxVal * 1.12) / mag) * mag

  const xFor = (i) => (n <= 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW)
  const yFor = (v) => padT + plotH - (Math.max(0, v) / niceMax) * plotH
  const baselineY = padT + plotH

  const yTicks = 4
  let gridHtml = ''
  for (let t = 0; t <= yTicks; t += 1) {
    const val = (niceMax / yTicks) * t
    const y = yFor(val)
    gridHtml += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="rgba(255,255,255,0.08)" stroke-dasharray="${t === 0 ? '' : '3 3'}" />
      <text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#949ba8" font-size="10.5">${esc(formatTokens(Math.round(val)))}</text>`
  }

  const xStep = n <= 8 ? 1 : n <= 16 ? 2 : n <= 25 ? 4 : 5
  let xLabelsHtml = ''
  for (let i = 0; i < n; i += 1) {
    if (i === 0 || i === n - 1 || i % xStep === 0) {
      const x = xFor(i)
      xLabelsHtml += `<text x="${x.toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="#949ba8" font-size="10.5">${esc(labels[i])}</text>`
    }
  }

  let defsHtml = '<defs>'
  let pathsHtml = ''
  visibleSeries.forEach((s, sIdx) => {
    const pts = s.values.map((v, i) => ({ x: xFor(i), y: yFor(v), v }))
    const lineD = buildSmoothLinePath(pts)
    if (sIdx === 0) {
      const gradId = `ug-${range}-${dim}`
      defsHtml += `<linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${s.color}" stop-opacity="0.28" />
        <stop offset="100%" stop-color="${s.color}" stop-opacity="0.01" />
      </linearGradient>`
      const areaD = `${lineD} L ${pts[pts.length - 1].x.toFixed(1)} ${baselineY} L ${pts[0].x.toFixed(1)} ${baselineY} Z`
      pathsHtml += `<path d="${areaD}" fill="url(#${gradId})" />`
    }
    pathsHtml += `<path d="${lineD}" fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />`
    for (const pt of pts) {
      if (pt.v > 0) {
        pathsHtml += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="2.8" fill="${s.color}" stroke="#111318" stroke-width="1.2" />`
      }
    }
  })
  defsHtml += '</defs>'

  const colW = n > 1 ? plotW / (n - 1) : plotW
  let hoverColsHtml = ''
  for (let i = 0; i < n; i += 1) {
    const cx = xFor(i)
    const rx = Math.max(padL, cx - colW / 2)
    const rw = Math.min(width - padR - rx, colW)
    hoverColsHtml += `<rect class="chart-hover-col" x="${rx.toFixed(1)}" y="${padT}" width="${Math.max(8, rw).toFixed(1)}" height="${plotH}" data-chart-idx="${i}" />`
  }

  lastChartContext = { range, dim, labels, visibleSeries }

  const legendHtml =
    coloredSeries.length === 0
      ? `<div class="muted" style="margin-top:8px;font-size:11.5px">当前周期内暂无消耗记录（曲线为 0）。</div>`
      : `<div class="usage-legend">${coloredSeries
          .map(
            (s) => `<button class="usage-legend-item ${s.hidden ? 'is-hidden' : ''}" data-legend-dim="${esc(dim)}" data-legend-key="${esc(s.key)}" title="点击显示或隐藏该曲线">
              <span class="usage-legend-dot" style="background:${s.color}"></span>
              <span>${esc(s.key)}</span>
              <strong class="muted">${formatTokens(s.total)}</strong>
            </button>`
          )
          .join('')}</div>`

  return `
    <div class="usage-chart-wrap">
      <svg class="usage-chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
        ${defsHtml}
        ${gridHtml}
        ${xLabelsHtml}
        ${pathsHtml}
        ${hoverColsHtml}
      </svg>
    </div>
    ${legendHtml}
  `
}

function renderUsage() {
  const el = document.getElementById('view-usage')
  const usage = state.snapshot?.usage
  const policy = state.snapshot?.policy ?? {}
  if (!usage) {
    el.innerHTML = `<div class="card">
      <div class="card-header">
        <h2 class="card-title">Token 用量监控</h2>
        <button class="btn btn-secondary btn-xs" id="btn-usage-rescan">${state.lazy.usageLoading ? '正在扫描…' : '立即扫描'}</button>
      </div>
      <p class="muted">${state.lazy.usageLoading ? '正在按需扫描本机各 Agent Token 用量日志，请稍候…' : '暂无缓存的 Token 统计数据，点击右上角「立即扫描」按需加载。'}</p>
    </div>`
    return
  }

  const grandTotal = usage.overview?.totals?.totalTokens || 0
  const windows = [
    { id: 'today', label: '今日' },
    { id: '1d', label: '近 1 天' },
    { id: '7d', label: '近 7 天' },
    { id: '30d', label: '近 30 天' },
    { id: 'all', label: '全部' }
  ]
  const chartRanges = [
    { id: '1d', label: '1 天 (按小时)' },
    { id: '7d', label: '7 天' },
    { id: '30d', label: '30 天' }
  ]
  const chartDims = [
    { id: 'model', label: '按模型' },
    { id: 'bot', label: '按 Bot' },
    { id: 'team', label: '按团队' },
    { id: 'workspace', label: '按工作区' },
    { id: 'agent', label: '按 Agent' }
  ]
  const detailDims = [
    { id: 'all', label: '全部维度' },
    { id: 'model', label: '按模型' },
    { id: 'bot', label: '按 Bot' },
    { id: 'team', label: '按团队' },
    { id: 'workspace', label: '按工作区' },
    { id: 'sessions', label: '最耗单会话' }
  ]

  // 1. Per-Agent 5h / 7d rolling stats
  const agentsList = Array.isArray(usage.byAgent) ? usage.byAgent : []
  const max5h = Math.max(1, ...agentsList.map((a) => a.tokens5h || 0))
  const max7d = Math.max(1, ...agentsList.map((a) => a.tokens7d || 0))
  const agentCardsHtml =
    agentsList.length === 0
      ? `<p class="muted">暂未发现已安装 Agent 的 Token 统计。</p>`
      : `<div class="agent-stat-grid">${agentsList
          .map((a) => {
            const rem5h = a.remainingPercent5h != null ? a.remainingPercent5h : a.usedPercent5h != null ? Math.max(0, 100 - a.usedPercent5h) : null
            const rem7d = a.remainingPercent7d != null ? a.remainingPercent7d : a.usedPercent7d != null ? Math.max(0, 100 - a.usedPercent7d) : null
            const tone5h = getRemainingTone(rem5h)
            const tone7d = getRemainingTone(rem7d)
            const pct5h = rem5h != null ? rem5h : Math.min(100, Math.round(((a.tokens5h || 0) / max5h) * 100))
            const pct7d = rem7d != null ? rem7d : Math.min(100, Math.round(((a.tokens7d || 0) / max7d) * 100))
            const topModels = (a.models7d?.length ? a.models7d : a.models ?? []).slice(0, 2)
            return `<div class="agent-stat-card">
              <div class="agent-pop-row">
                <strong>${esc(a.name)}${a.planType ? ` <span class="pill pill-muted" style="font-size:10px">${esc(a.planType)}</span>` : ''}</strong>
                <span class="pill ${a.tokens5h > 0 ? 'pill-running' : a.hasLogs ? 'pill-ready' : 'pill-muted'}">${a.tokens5h > 0 ? '5h 内活跃' : a.hasLogs ? '有日志' : '暂无日志'}</span>
              </div>
              <div class="agent-cycle-grid">
                <div class="agent-cycle-box">
                  <div class="agent-cycle-label"><span>5 小时周期</span><span>${rem5h != null ? `<span class="${tone5h.text}" title="5 小时窗口已用 ${100 - rem5h}%">剩余 ${rem5h}%</span>` : `${a.sessionCount5h || 0} 会话`}</span></div>
                  <div class="agent-cycle-val">${formatTokens(a.tokens5h || 0)}</div>
                  <div class="agent-cycle-bar"><div class="agent-cycle-bar-fill ${rem5h != null ? tone5h.bar : ''}" style="width:${rem5h != null ? rem5h : a.tokens5h > 0 ? Math.max(6, pct5h) : 0}%"></div></div>
                  ${formatQuotaResetHtml(a.reset5hAt, a.reset5hSource, '5h')}
                </div>
                <div class="agent-cycle-box">
                  <div class="agent-cycle-label"><span>7 天周期</span><span>${rem7d != null ? `<span class="${tone7d.text}" title="7 天窗口已用 ${100 - rem7d}%">剩余 ${rem7d}%</span>` : `${a.sessionCount7d || 0} 会话`}</span></div>
                  <div class="agent-cycle-val">${formatTokens(a.tokens7d || 0)}</div>
                  <div class="agent-cycle-bar"><div class="agent-cycle-bar-fill ${rem7d != null ? tone7d.bar : 'agent-cycle-bar-fill-7d'}" style="width:${rem7d != null ? rem7d : a.tokens7d > 0 ? Math.max(6, pct7d) : 0}%"></div></div>
                  ${formatQuotaResetHtml(a.reset7dAt, a.reset7dSource, '7d')}
                </div>
              </div>
              <div class="row-inline" style="justify-content:space-between;font-size:11px">
                <span class="muted">当前窗：<strong>${formatTokens(a.windowTokens || 0)}</strong> · Cache ${Math.round((a.cacheReadRatio || 0) * 100)}%</span>
                <span class="muted">${a.latestTs ? formatRelativeTime(a.latestTs) : ''}</span>
              </div>
              ${
                topModels.length > 0
                  ? `<div class="row-inline" style="gap:4px">${topModels.map((m) => `<span class="model-pill">◆ ${esc(m.model)}</span>`).join('')}</div>`
                  : ''
              }
            </div>`
          })
          .join('')}</div>`

  const modelCards =
    usage.overview.byModel.length === 0
      ? `<p class="muted">当前时间窗内未扫描到可解析的本地模型 Token 日志。</p>`
      : `<div class="grid-cards">${usage.overview.byModel
          .map((m) => {
            const pq = m.planQuota
            const q5 = pq?.remainingPercent5h
            const q7 = pq?.remainingPercent7d
            const t5 = getRemainingTone(q5)
            const t7 = getRemainingTone(q7)
            const quotaHtml =
              pq && (q5 != null || q7 != null)
                ? `<div class="model-quota-box">
                    <div class="model-quota-row">
                      <span class="muted">Token Plan${pq.planType ? ` (${esc(pq.planType)})` : ''}</span>
                      <span class="muted" style="font-size:10.5px">${esc(pq.agentName || pq.agentId)}</span>
                    </div>
                    ${
                      q5 != null
                        ? `<div>
                            <div class="model-quota-row"><span>5 小时内剩余</span><span class="${t5.text}">${q5}%</span></div>
                            <div class="agent-cycle-bar"><div class="agent-cycle-bar-fill ${t5.bar}" style="width:${q5}%"></div></div>
                            ${formatQuotaResetHtml(pq.reset5hAt, pq.reset5hSource, '5h')}
                          </div>`
                        : ''
                    }
                    ${
                      q7 != null
                        ? `<div>
                            <div class="model-quota-row"><span>7 天内剩余</span><span class="${t7.text}">${q7}%</span></div>
                            <div class="agent-cycle-bar"><div class="agent-cycle-bar-fill ${t7.bar}" style="width:${q7}%"></div></div>
                            ${formatQuotaResetHtml(pq.reset7dAt, pq.reset7dSource, '7d')}
                          </div>`
                        : ''
                    }
                  </div>`
                : ''
            return `<div class="node-card">
              <strong>${esc(m.model)}</strong>
              <div>总计：<strong>${formatTokens(m.totalTokens)}</strong></div>
              <div class="muted">In: ${formatTokens(m.inputTokens)} · Out: ${formatTokens(m.outputTokens)}</div>
              <div class="muted">Cache Read: ${formatTokens(m.cacheReadInputTokens)} (${Math.round(m.cacheReadRatio * 100)}%)</div>
              ${quotaHtml}
            </div>`
          })
          .join('')}</div>`

  const teamRows = (usage.byTeam ?? [])
    .map((t) => {
      const pct = grandTotal > 0 ? Math.round((t.totalTokens / grandTotal) * 100) : 0
      const modelChips = t.models
        .map((m) => `<span class="pill pill-muted">${esc(m.model)}: ${formatTokens(m.totalTokens)}</span>`)
        .join(' ')
      return `<tr>
        <td><span class="team-badge">${esc(t.team)}</span></td>
        <td>${(t.bots ?? []).map((b) => `<span class="pill pill-muted">${esc(b)}</span>`).join(' ')}</td>
        <td>${t.sessionCount}</td>
        <td>${modelChips}</td>
        <td>
          <span class="share-bar"><span class="share-bar-fill" style="width:${pct}%"></span></span>
          <strong>${formatTokens(t.totalTokens)}</strong> <span class="muted">(${pct}%)</span>
        </td>
      </tr>`
    })
    .join('')

  const botRows = usage.byBot
    .map((b) => {
      const pct = grandTotal > 0 ? Math.round((b.totalTokens / grandTotal) * 100) : 0
      const bloated =
        b.peakSessionTokens >= (policy.contextWarnTokens ?? 120000) ||
        b.peakSessionTurns >= (policy.contextWarnTurns ?? 50)
      const modelChips = b.models
        .map((m) => `<span class="pill pill-muted">${esc(m.model)}: ${formatTokens(m.totalTokens)}</span>`)
        .join(' ')
      const botMatch = findBotForLabel(state.snapshot, b.bot)
      return `<tr>
        <td>
          <div class="row-inline ${botMatch ? 'bot-jump-link' : ''}" ${botMatch ? `data-open-bot-id="${esc(botMatch.botId)}" data-open-ws-id="${esc(botMatch.workspaceId || '')}" data-open-ws-path="${esc(botMatch.path || '')}" data-open-name="${esc(b.bot)}" title="点击跳转到「${esc(b.bot)}」的会话"` : ''}>
            ${renderAvatar({ name: b.bot, avatarDataUrl: botMatch?.avatarDataUrl ?? null, status: botMatch?.state, unread: botMatch?.unread, size: 'sm' })}
            <strong>${esc(b.bot)}</strong>
            ${bloated ? `<span class="pill pill-warn">长会话偏高</span>` : ''}
          </div>
        </td>
        <td>${b.team ? `<span class="team-badge">${esc(b.team)}</span>` : '<span class="muted">-</span>'}</td>
        <td>${esc(b.agentId)}</td>
        <td>${b.sessionCount}</td>
        <td>${formatTokens(b.peakSessionTokens)} (${b.peakSessionTurns} 轮)</td>
        <td>${modelChips}</td>
        <td>
          <span class="share-bar"><span class="share-bar-fill" style="width:${pct}%"></span></span>
          <strong>${formatTokens(b.totalTokens)}</strong> <span class="muted">(${pct}%)</span>
        </td>
      </tr>`
    })
    .join('')

  const wsRows = usage.byWorkspace
    .map((w) => {
      const pct = grandTotal > 0 ? Math.round((w.totalTokens / grandTotal) * 100) : 0
      const modelChips = w.models
        .map((m) => `<span class="pill pill-muted">${esc(m.model)}: ${formatTokens(m.totalTokens)}</span>`)
        .join(' ')
      return `<tr>
        <td><strong>${esc(w.workspaceName)}</strong> ${w.branch ? `<span class="muted">(${esc(w.branch)})</span>` : ''}</td>
        <td>${w.bots.map((b) => `<span class="pill pill-muted">${esc(b)}</span>`).join(' ')}</td>
        <td>${modelChips}</td>
        <td>
          <span class="share-bar"><span class="share-bar-fill" style="width:${pct}%"></span></span>
          <strong>${formatTokens(w.totalTokens)}</strong> <span class="muted">(${pct}%)</span>
        </td>
      </tr>`
    })
    .join('')

  const topSessionRows = (usage.topSessions ?? [])
    .map((s) => {
      const bloated =
        s.totalTokens >= (policy.contextWarnTokens ?? 120000) ||
        s.turns >= (policy.contextWarnTurns ?? 50)
      return `<tr>
        <td><strong>${esc(s.bot)}</strong> ${bloated ? `<span class="pill pill-danger">建议新开会话</span>` : ''}</td>
        <td>${esc(s.workspaceName)}</td>
        <td class="muted">${esc(s.model)}</td>
        <td>${s.turns} 轮</td>
        <td>${Math.round(s.cacheReadRatio * 100)}%</td>
        <td><strong>${formatTokens(s.totalTokens)}</strong></td>
        <td>${
          s.botId
            ? `<button class="btn btn-secondary btn-xs" title="为该 Bot 开启全新对话，清空膨胀的历史上下文以节省 Token" data-action="rotate-bot" data-bot-id="${esc(s.botId)}" data-bot-name="${esc(s.bot)}">新开会话</button>`
            : `<span class="muted">工作区会话</span>`
        }</td>
      </tr>`
    })
    .join('')

  const unavailNote =
    usage.unavailableAgents?.length > 0
      ? `<p class="muted" style="margin-top:8px">以下已安装 Agent 暂未检测到标准本地 JSONL Token 日志：${usage.unavailableAgents.map((a) => esc(a.name)).join('、')}</p>`
      : ''

  const showDim = (id) => state.usageDetailDim === 'all' || state.usageDetailDim === id

  el.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">各 Agent Token 消耗（5 小时 / 7 天滚动周期）</h2>
          <span class="muted">${state.lazy.usageLoading ? '正在后台刷新最新用量日志… · ' : ''}数据更新时间：${esc(new Date(usage.updatedAt).toLocaleString())} · 当前窗扫描会话：${usage.sessionCount} · 当前窗总量：<strong>${formatTokens(grandTotal)}</strong></span>
        </div>
        <div class="row-inline">
          ${windows
            .map(
              (w) => `<button class="btn ${state.usageWindow === w.id ? '' : 'btn-secondary'} btn-xs" data-window="${w.id}">${w.label}</button>`
            )
            .join('')}
          <button class="btn btn-secondary btn-xs" id="btn-usage-rescan">${state.lazy.usageLoading ? '扫描中…' : '重新扫描'}</button>
        </div>
      </div>
      ${agentCardsHtml}
      ${unavailNote}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Token 消耗趋势曲线（1 天 / 7 天 / 30 天）</h2>
          <span class="muted">支持按模型、Bot、团队、工作区与 Agent 切换曲线；悬停节点查看明细，点击图例可隐藏/显示单条曲线</span>
        </div>
      </div>
      <div class="usage-chart-controls">
        <div class="segmented" role="group">
          ${chartRanges
            .map(
              (r) => `<button class="seg-btn ${state.usageChartRange === r.id ? 'active' : ''}" data-chart-range="${r.id}">${r.label}</button>`
            )
            .join('')}
        </div>
        <div class="segmented" role="group">
          ${chartDims
            .map(
              (d) => `<button class="seg-btn ${state.usageChartDim === d.id ? 'active' : ''}" data-chart-dim="${d.id}">${d.label}</button>`
            )
            .join('')}
        </div>
      </div>
      ${buildUsageTrendChartHtml(usage)}
    </div>

    <div class="team-tabs" role="tablist" style="margin-bottom:0">
      ${detailDims
        .map(
          (d) => `<button class="team-tab ${state.usageDetailDim === d.id ? 'active' : ''}" data-usage-detail-dim="${d.id}">${d.label}</button>`
        )
        .join('')}
    </div>

    ${
      showDim('model')
        ? `<div class="card">
            <div class="card-header"><h2 class="card-title">按模型查看消耗总量</h2></div>
            ${modelCards}
          </div>`
        : ''
    }

    ${
      showDim('team')
        ? `<div class="card">
            <div class="card-header"><h2 class="card-title">按团队查看各模型消耗</h2></div>
            ${
              teamRows
                ? `<table>
                    <thead><tr><th>逻辑团队 / 分组</th><th>成员 Bot</th><th>会话数</th><th>各模型明细</th><th>总 Token（占比）</th></tr></thead>
                    <tbody>${teamRows}</tbody>
                  </table>`
                : `<p class="muted">暂无按团队维度的记录。</p>`
            }
          </div>`
        : ''
    }

    ${
      showDim('bot')
        ? `<div class="card">
            <div class="card-header"><h2 class="card-title">按 Bot 查看各模型消耗</h2></div>
            ${
              botRows
                ? `<table>
                    <thead><tr><th>Bot / 角色</th><th>所属团队</th><th>Agent</th><th>会话数</th><th>单会话峰值</th><th>各模型明细</th><th>总 Token（占比）</th></tr></thead>
                    <tbody>${botRows}</tbody>
                  </table>`
                : `<p class="muted">暂无按 Bot 维度的记录。</p>`
            }
          </div>`
        : ''
    }

    ${
      showDim('workspace')
        ? `<div class="card">
            <div class="card-header"><h2 class="card-title">按工作区查看各模型消耗</h2></div>
            ${
              wsRows
                ? `<table>
                    <thead><tr><th>工作空间</th><th>涉及 Bot</th><th>各模型明细</th><th>总 Token（占比）</th></tr></thead>
                    <tbody>${wsRows}</tbody>
                  </table>`
                : `<p class="muted">暂无按工作空间维度的记录。</p>`
            }
          </div>`
        : ''
    }

    ${
      showDim('sessions')
        ? `<div class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">最耗 Token 单会话排行（定位长会话膨胀源）</h2>
                <span class="muted">Cache Read 占比 > 90% 且轮数偏高的会话，建议先落盘结论再轮换新会话</span>
              </div>
            </div>
            ${
              topSessionRows
                ? `<table>
                    <thead><tr><th>Bot / 角色</th><th>工作空间</th><th>模型</th><th>轮数</th><th>Cache Read</th><th>总 Token</th><th>治理</th></tr></thead>
                    <tbody>${topSessionRows}</tbody>
                  </table>`
                : `<p class="muted">暂无单会话记录。</p>`
            }
          </div>`
        : ''
    }
  `
}

function renderPolicy() {
  const el = document.getElementById('view-policy')
  const snap = state.snapshot
  if (!snap) return

  const roles = snap.roles ?? []
  const policy = snap.policy ?? {}
  const installed = snap.installedAgents ?? []

  const agentOptions = (selectedId) =>
    `<option value="">跟随 Orca 默认 Agent</option>` +
    installed
      .map(
        (a) =>
          `<option value="${esc(a.id)}" ${selectedId === a.id ? 'selected' : ''}>${esc(a.name)} (${esc(a.id)})</option>`
      )
      .join('')

  el.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">动态角色注册表（可随时增删改）</h2>
          <span class="muted">角色清单用于动态裁剪推荐与路由配置；战情图始终按实际运行任务渲染。</span>
        </div>
        <div class="row-inline">
          <button class="btn btn-secondary btn-xs" id="btn-sync-bots">从本机 Orca Bots 同步角色</button>
          <button class="btn btn-secondary btn-xs" id="btn-add-role">+ 新增角色</button>
          <button class="btn btn-xs" id="btn-save-roles">保存角色配置</button>
        </div>
      </div>
      <table>
        <thead><tr><th>启用</th><th>角色名</th><th>定位</th><th>触发难度</th><th>绑定 Agent（动态读取）</th><th>默认模型</th><th>操作</th></tr></thead>
        <tbody id="roles-tbody">
          ${roles
            .map(
              (r, idx) => `<tr data-idx="${idx}">
                <td><input type="checkbox" class="r-enabled" ${r.enabled !== false ? 'checked' : ''} /></td>
                <td><input type="text" class="r-name" value="${esc(r.name)}" style="width:90px" /></td>
                <td>
                  <select class="r-kind">
                    <option value="router" ${r.kind === 'router' ? 'selected' : ''}>负责人/路由</option>
                    <option value="specialist" ${r.kind === 'specialist' ? 'selected' : ''}>专业角色</option>
                    <option value="executor" ${r.kind === 'executor' ? 'selected' : ''}>执行研发</option>
                    <option value="verifier" ${r.kind === 'verifier' ? 'selected' : ''}>验证/审计</option>
                  </select>
                </td>
                <td>
                  <select class="r-complexity">
                    <option value="small" ${r.minComplexity === 'small' ? 'selected' : ''}>小改动起</option>
                    <option value="medium" ${r.minComplexity === 'medium' ? 'selected' : ''}>中需求起</option>
                    <option value="large" ${r.minComplexity === 'large' ? 'selected' : ''}>大需求起</option>
                  </select>
                </td>
                <td><select class="r-agent">${agentOptions(r.agentId)}</select></td>
                <td><input type="text" class="r-model" value="${esc(r.defaultModel || '')}" placeholder="留空用默认" style="width:120px" /></td>
                <td><button class="btn btn-secondary btn-xs" data-del-role="${idx}">删除</button></td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">省 Token 协作策略（固化规则）</h2>
        <button class="btn btn-xs" id="btn-save-policy">保存策略</button>
      </div>
      <div class="form-grid">
        <label class="field">统一产物根目录
          <input type="text" id="p-artifact-root" value="${esc(policy.artifactRootDir || '.war-room/tasks')}" />
        </label>
        <label class="field">交接摘要字数上限
          <input type="number" id="p-max-handoff" value="${Number(policy.maxHandoffChars ?? 800)}" />
        </label>
        <label class="field">Bot 间追问熔断上限（轮）
          <input type="number" id="p-max-questions" value="${Number(policy.maxInterBotQuestions ?? 1)}" />
        </label>
        <label class="field">单会话 Token 膨胀告警阈值
          <input type="number" id="p-warn-tokens" value="${Number(policy.contextWarnTokens ?? 120000)}" />
        </label>
        <label class="field">单会话轮数告警阈值（轮）
          <input type="number" id="p-warn-turns" value="${Number(policy.contextWarnTurns ?? 50)}" />
        </label>
        <label class="field">SOUL.md 体积告警阈值（tok）
          <input type="number" id="p-warn-soul" value="${Number(policy.soulWarnTokens ?? 2000)}" />
        </label>
      </div>
      <div class="row-inline" style="margin-top:10px">
        <label><input type="checkbox" id="p-lead-only" ${policy.leadRoutingOnly !== false ? 'checked' : ''} /> 负责人仅做路由与验收摘要（不复述全文）</label>
        <label><input type="checkbox" id="p-shared-facts" ${policy.enforceSharedFacts !== false ? 'checked' : ''} /> 强制共享 01-facts.md 账本（禁止各自重扫仓库）</label>
        <label><input type="checkbox" id="p-default-gate" ${policy.requireHumanGateByDefault ? 'checked' : ''} /> 默认开启人工 Gate 确认</label>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">省 Token 协作协议模板（可直接复制到各 Bot 的 SOUL.md）</h2>
          <span class="muted">根据上方当前策略参数动态生成</span>
        </div>
      </div>
      <div class="form-grid">
        <div class="field">
          <div class="row-inline" style="justify-content:space-between">
            <strong>负责人（Router / Lead）协议片段</strong>
            <button class="btn btn-secondary btn-xs" data-copy-template="lead">复制模板</button>
          </div>
          <textarea class="template-box" readonly>${esc(snap.soulTemplates?.lead || '')}</textarea>
        </div>
        <div class="field">
          <div class="row-inline" style="justify-content:space-between">
            <strong>执行 / 专业角色协议片段</strong>
            <button class="btn btn-secondary btn-xs" data-copy-template="worker">复制模板</button>
          </div>
          <textarea class="template-box" readonly>${esc(snap.soulTemplates?.worker || '')}</textarea>
        </div>
      </div>
    </div>
  `
}

function renderAll() {
  renderTopbar()
  document.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.tab === state.activeTab)
  })
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${state.activeTab}`)
  })
  // Only render the currently visible tab to avoid unnecessary DOM/SVG work on hidden views
  if (state.activeTab === 'board') renderBoard()
  else if (state.activeTab === 'artifacts') renderArtifacts()
  else if (state.activeTab === 'usage') renderUsage()
  else if (state.activeTab === 'policy') renderPolicy()
}

function collectRolesFromDom() {
  const rows = Array.from(document.querySelectorAll('#roles-tbody tr'))
  const current = state.snapshot?.roles ?? []
  return rows.map((tr, i) => {
    const base = current[i] ?? { id: `role-${Date.now()}-${i}` }
    return {
      ...base,
      enabled: tr.querySelector('.r-enabled')?.checked ?? true,
      name: tr.querySelector('.r-name')?.value?.trim() || base.name || '未命名角色',
      kind: tr.querySelector('.r-kind')?.value || 'specialist',
      minComplexity: tr.querySelector('.r-complexity')?.value || 'medium',
      agentId: tr.querySelector('.r-agent')?.value || '',
      defaultModel: tr.querySelector('.r-model')?.value?.trim() || ''
    }
  })
}

document.addEventListener('change', async (ev) => {
  const el = ev.target
  if (el.id === 'plan-complexity' && state.snapshot) {
    state.plannerComplexity = el.value
    state.plannerSelectedRoleIds = new Set(
      defaultSelectedRolesForComplexity(state.snapshot.roles, state.plannerComplexity)
    )
    renderBoard()
    return
  }
  if (el.classList?.contains('plan-role-cb')) {
    if (!state.plannerSelectedRoleIds) state.plannerSelectedRoleIds = new Set()
    if (el.checked) state.plannerSelectedRoleIds.add(el.value)
    else state.plannerSelectedRoleIds.delete(el.value)
    return
  }
  if (el.id === 'art-ws-select') {
    await loadWorkspaceTasks(el.value)
    return
  }
  if (el.id === 'art-task-select') {
    await loadTaskArtifacts(state.artifactWorkspacePath, el.value)
  }
})

document.addEventListener('click', async (ev) => {
  if (Date.now() - lastDragEndedAt < 250) return

  const target = ev.target.closest('button')

  // Allow clicking SVG edges to close them, or clicking Bot cards / names / team titles to jump into Orca chat
  if (!target) {
    const edgeEl = ev.target.closest('.edge-group[data-edge-from][data-edge-to]')
    if (edgeEl) {
      const from = edgeEl.dataset.edgeFrom
      const to = edgeEl.dataset.edgeTo
      const fromName = edgeEl.dataset.edgeFromName || from
      const toName = edgeEl.dataset.edgeToName || to
      const isCustom = edgeEl.dataset.edgeCustom === '1'
      await mutateTopology((t) => {
        if (isCustom) {
          t.customEdges = (t.customEdges || []).filter((e) => !(e.from === from && e.to === to))
        } else {
          const exists = (t.removedEdges || []).some((e) => e.from === from && e.to === to)
          if (!exists) t.removedEdges = [...(t.removedEdges || []), { from, to }]
        }
      }, `关闭连线：${fromName} → ${toName}`)
      showToast(`已暂存关闭连线：${fromName} → ${toName}（点击「保存」生效，或点「重置」恢复）`)
      return
    }

    if (ev.target.closest('input, select, textarea, .drag-handle, .link-port-out, .add-node-inline')) {
      return
    }

    const jumpEl = ev.target.closest('[data-open-bot-id], [data-open-ws-id], [data-open-ws-path]')
    if (jumpEl) {
      const botId = jumpEl.dataset.openBotId || ''
      const workspaceId = jumpEl.dataset.openWsId || ''
      const workspacePath = jumpEl.dataset.openWsPath || ''
      const terminalId = jumpEl.dataset.openTerminalId || ''
      const sessionId = jumpEl.dataset.openSessionId || ''
      const sessionTitle = jumpEl.dataset.openSessionTitle || ''
      const targetMode = jumpEl.dataset.openMode || (sessionId ? 'session' : 'default')
      const label = jumpEl.dataset.openName || botId || '会话'
      const pop = document.getElementById('session-popover')
      if (pop) pop.classList.add('hidden')
      if (botId.startsWith('custom-')) {
        showToast(`「${label}」为自定义规划框图，点击「安全落盘应用」即可下发到实际 Bot 任务`)
        return
      }
      const targetLabel = targetMode === 'session' && sessionTitle ? `${label} · ${sessionTitle}` : `${label} 默认会话`
      showToast(`正在跳转到「${targetLabel}」…`)
      try {
        const payload = { targetMode }
        if (botId) payload.botId = botId
        if (workspaceId) payload.workspaceId = workspaceId
        if (workspacePath) payload.workspacePath = workspacePath
        if (terminalId) payload.terminalId = terminalId
        if (targetMode === 'session' && sessionId) payload.sessionId = sessionId
        const res = await callWorker('warroom.openBotSession', payload)
        if (res?.ok) {
          const hint =
            targetMode === 'session' && res.method === 'host_workspace_open'
              ? `已打开「${label}」工作区（当前 Orca Host 未暴露独立会话聚焦接口，请在标签中查看「${sessionTitle || sessionId}」）`
              : `已跳转到「${targetLabel}」`
          showToast(hint)
        } else {
          showToast(`无法自动跳转「${targetLabel}」：${res?.error || '请在 Orca 左侧栏直接点击'}`)
        }
      } catch (err) {
        showToast(`跳转失败：${err?.message || String(err)}`)
      }
      return
    }

    const dagCard = ev.target.closest('[data-card-run][data-card-task]')
    if (dagCard) {
      const runId = dagCard.dataset.cardRun
      const taskId = dagCard.dataset.cardTask
      if (state.selectedNode?.runId === runId && state.selectedNode?.taskId === taskId) {
        state.selectedNode = null
      } else {
        state.selectedNode = { runId, taskId }
        state.draftSpec = ''
      }
      renderBoard()
    }
    return
  }

  if (target.dataset.tab) {
    state.activeTab = target.dataset.tab
    renderAll()
    await ensureTabDataLoaded(state.activeTab)
    return
  }

  if (target.dataset.action === 'toggle-lazy-alerts') {
    state.lazy.alertsExpanded = !state.lazy.alertsExpanded
    renderBoard()
    if (state.lazy.alertsExpanded && state.snapshot?.lazyMeta?.usageStale) {
      await loadUsageLazy({ window: state.usageWindow, force: false })
    }
    return
  }

  if (target.dataset.action === 'toggle-lazy-orch') {
    state.lazy.orchExpanded = !state.lazy.orchExpanded
    renderBoard()
    if (state.lazy.orchExpanded && !state.lazy.orchLoaded) {
      await loadOrchestrationLazy({ force: false })
    }
    return
  }

  if (target.dataset.action === 'refresh-lazy-orch') {
    await loadOrchestrationLazy({ force: true })
    return
  }

  if (target.dataset.jump) {
    state.activeTab = 'board'
    if (target.dataset.jump === 'ready') {
      state.lazy.orchExpanded = true
      renderAll()
      if (!state.lazy.orchLoaded) await loadOrchestrationLazy({ force: false })
    } else {
      renderAll()
    }
    document.getElementById(`section-${target.dataset.jump}`)?.scrollIntoView({ behavior: 'smooth' })
    return
  }

  if (target.id === 'btn-toggle-planner') {
    state.activeTab = 'board'
    state.showPlanner = !state.showPlanner
    renderAll()
    return
  }

  if (target.id === 'btn-close-planner') {
    state.showPlanner = false
    renderBoard()
    return
  }

  if (target.id === 'btn-clear-causal' || target.id === 'btn-close-drawer') {
    state.selectedNode = null
    renderBoard()
    return
  }

  if (target.dataset.teamTab) {
    state.selectedTeamTab = target.dataset.teamTab
    renderBoard()
    return
  }

  if (target.dataset.action === 'toggle-bot-view') {
    state.botViewMode = state.botViewMode === 'cards' ? 'table' : 'cards'
    renderBoard()
    return
  }

  if (target.dataset.action === 'team-zoom-out') {
    const key = target.dataset.zoomKey || 'default'
    const cur = Number(state.teamZooms?.[key]) || 1
    state.teamZooms = {
      ...(state.teamZooms || {}),
      [key]: Math.round(Math.max(0.4, cur - 0.1) * 10) / 10
    }
    renderBoard()
    return
  }

  if (target.dataset.action === 'team-zoom-in') {
    const key = target.dataset.zoomKey || 'default'
    const cur = Number(state.teamZooms?.[key]) || 1
    state.teamZooms = {
      ...(state.teamZooms || {}),
      [key]: Math.round(Math.min(1.5, cur + 0.1) * 10) / 10
    }
    renderBoard()
    return
  }

  if (target.dataset.action === 'team-zoom-reset') {
    const key = target.dataset.zoomKey || 'default'
    state.teamZooms = { ...(state.teamZooms || {}), [key]: 1 }
    renderBoard()
    return
  }

  if (target.dataset.action === 'toggle-pause-bot') {
    const botId = target.dataset.botId
    const botName = target.dataset.botName || botId
    const botPath = target.dataset.botPath || ''
    const currentTask = target.dataset.botTask || ''
    const wantPaused = target.dataset.paused !== '1'
    target.disabled = true
    showToast(
      wantPaused
        ? `正在通知「${botName}」完成当前步骤并落盘后暂停…`
        : `正在通知「${botName}」从 HANDOFF_LATEST.md 恢复继续…`
    )
    try {
      const res = await callWorker('warroom.setBotPaused', {
        botId,
        botName,
        botPath,
        currentTask,
        paused: wantPaused
      })
      if (res?.topology && state.snapshot) {
        state.snapshot.topology = res.topology
      }
      renderBoard()
      if (res?.ok) {
        showToast(
          wantPaused
            ? `已标记暂停「${botName}」并发送安全落盘指令（完成当前步骤后停止）`
            : `已恢复「${botName}」并发送续接指令（将读取 HANDOFF_LATEST.md 继续）`
        )
      } else {
        if (res?.handoffPrompt && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(res.handoffPrompt).catch(() => {})
        }
        showToast(
          `状态已更新；自动发送失败（${res?.error || '未连接 CLI'}），已将落盘指令复制到剪贴板`
        )
      }
    } catch (err) {
      showToast(`操作失败：${err?.message || String(err)}`)
    } finally {
      target.disabled = false
    }
    return
  }

  if (target.dataset.action === 'close-bot-card') {
    const botId = target.dataset.botId
    const botName = target.dataset.botName || botId
    await mutateTopology((t) => {
      if (botId.startsWith('custom-')) {
        t.customNodes = (t.customNodes || []).filter((n) => n.id !== botId)
        t.customEdges = (t.customEdges || []).filter((e) => e.from !== botId && e.to !== botId)
        if (t.positions) delete t.positions[botId]
      } else {
        const set = new Set(t.hiddenBotIds || [])
        set.add(botId)
        t.hiddenBotIds = Array.from(set)
      }
    }, `关闭框图：${botName}`)
    showToast(`已暂存关闭框图「${botName}」（点击「保存」生效，或点「重置」恢复）`)
    return
  }

  if (target.dataset.action === 'restore-bot-card') {
    const botId = target.dataset.botId
    const botName = target.dataset.botName || botId
    await mutateTopology((t) => {
      t.hiddenBotIds = (t.hiddenBotIds || []).filter((id) => id !== botId)
    }, `恢复框图：${botName}`)
    showToast(`已暂存恢复框图「${botName}」（点击「保存」生效）`)
    return
  }

  if (target.dataset.action === 'open-add-node') {
    state.showAddNodeForm = !state.showAddNodeForm
    renderBoard()
    return
  }

  if (target.dataset.action === 'cancel-add-node') {
    state.showAddNodeForm = false
    renderBoard()
    return
  }

  if (target.dataset.action === 'confirm-add-node') {
    const name = document.getElementById('add-node-name')?.value?.trim() || ''
    const teamId = document.getElementById('add-node-team')?.value || ''
    const role = document.getElementById('add-node-role')?.value || 'member'
    const latestModel = document.getElementById('add-node-model')?.value?.trim() || ''
    const currentTaskSummary = document.getElementById('add-node-task')?.value?.trim() || ''
    if (!name) {
      showToast('请输入新框图的名称')
      return
    }
    const newNode = {
      id: `custom-${Date.now().toString(36)}`,
      name,
      teamId,
      role,
      latestModel,
      currentTaskSummary
    }
    state.showAddNodeForm = false
    await mutateTopology((t) => {
      t.customNodes = [...(t.customNodes || []), newNode]
    }, `新建框图：${name}${currentTaskSummary ? `（任务：${currentTaskSummary}）` : ''}`)
    showToast(`已暂存新建框图「${name}」（点击「保存」正式生效）`)
    return
  }

  if (target.dataset.action === 'save-topology') {
    if (!state.draftTopology) {
      showToast('当前没有未保存的修改')
      return
    }
    const toSave = normalizeTopology(state.draftTopology)
    const unsavedLogs = [...(state.draftChangeLogs || [])]
    const structuralChanges = unsavedLogs.filter((c) => !c.layoutOnly)
    // Preserve latest persisted pausedBots so saving layout/edges never overwrites runtime pause state
    const savedPaused = getSavedTopology().pausedBots
    toSave.pausedBots = { ...(toSave.pausedBots || {}), ...savedPaused }
    if (structuralChanges.length > 0) {
      toSave.pendingChanges = [...(toSave.pendingChanges || []), ...structuralChanges]
    }

    target.disabled = true
    showToast('正在保存团队拓扑修改…')
    try {
      const saveRes = await callWorker('warroom.saveTopology', { topology: toSave })
      if (saveRes?.topology && state.snapshot) {
        state.snapshot.topology = saveRes.topology
      } else if (state.snapshot) {
        state.snapshot.topology = toSave
      }
      state.draftTopology = null
      state.draftChangeLogs = []

      if (structuralChanges.length > 0) {
        const hiddenSet = new Set(toSave.hiddenBotIds || [])
        const allBots = state.snapshot?.botHealth ?? []
        const { individualBots } = groupBotsByTeam(allBots)
        const targets = individualBots
          .filter((b) => !hiddenSet.has(b.botId) && !b.isCustomNode)
          .map((b) => ({ botId: b.botId, name: b.name, path: b.path || '' }))
        const applyRes = await callWorker('warroom.applyTopologyChanges', {
          changes: toSave.pendingChanges || structuralChanges,
          targets
        })
        if (applyRes?.topology && state.snapshot) {
          state.snapshot.topology = applyRes.topology
        }
        renderBoard()
        showToast(
          applyRes?.delivered > 0
            ? `已保存并生效：通知 ${applyRes.delivered}/${applyRes.total} 个 Bot 在完成当前步骤并落盘后按新拓扑继续`
            : `已保存团队修改并生效（当前无在线 CLI 会话需推送）`
        )
      } else {
        renderBoard()
        showToast('已保存团队布局与设置')
      }
    } catch (err) {
      showToast(`保存失败：${err?.message || String(err)}`)
    } finally {
      target.disabled = false
    }
    return
  }

  if (target.dataset.action === 'reset-topology') {
    if (!state.draftTopology) {
      showToast('当前没有未保存的修改')
      return
    }
    state.draftTopology = null
    state.draftChangeLogs = []
    state.showAddNodeForm = false
    renderBoard()
    showToast('已重置，恢复至上次保存的状态')
    return
  }

  if (target.dataset.action === 'reset-layout') {
    await mutateTopology(
      (t) => {
        t.positions = {}
      },
      '还原默认框图布局',
      { layoutOnly: true }
    )
    showToast('已暂存还原默认布局（点击「保存」生效，或点「重置」恢复）')
    return
  }

  if (target.dataset.action === 'clear-pending-changes') {
    const next = getSavedTopology()
    next.pendingChanges = []
    try {
      const res = await callWorker('warroom.saveTopology', { topology: next })
      if (res?.topology && state.snapshot) state.snapshot.topology = res.topology
    } catch (err) {
      showToast(`清空失败：${err?.message || String(err)}`)
      return
    }
    renderBoard()
    showToast('已清空待应用的拓扑调整记录')
    return
  }

  if (target.dataset.action === 'apply-topology') {
    const topo = getTopology()
    const changes = topo.pendingChanges || []
    if (changes.length === 0) {
      showToast('当前没有待应用的拓扑变更')
      return
    }
    const hiddenSet = new Set(topo.hiddenBotIds || [])
    const allBots = state.snapshot?.botHealth ?? []
    const { individualBots } = groupBotsByTeam(allBots)
    const targets = individualBots
      .filter((b) => !hiddenSet.has(b.botId) && !b.isCustomNode)
      .map((b) => ({ botId: b.botId, name: b.name, path: b.path || '' }))
    target.disabled = true
    showToast(`正在向 ${targets.length} 个 Bot 发送安全落盘拓扑变更指令…`)
    try {
      const res = await callWorker('warroom.applyTopologyChanges', { changes, targets })
      if (res?.topology && state.snapshot) {
        state.snapshot.topology = res.topology
      }
      renderBoard()
      showToast(
        res?.delivered > 0
          ? `已通知 ${res.delivered}/${res.total} 个 Bot：将在完成当前步骤并落盘 HANDOFF_LATEST.md 后按新拓扑继续`
          : `拓扑记录已保存（${res?.delivered || 0}/${res?.total || 0} 个 Bot 在线送达）`
      )
    } catch (err) {
      showToast(`应用拓扑变更失败：${err?.message || String(err)}`)
    } finally {
      target.disabled = false
    }
    return
  }

  if (target.dataset.action === 'toggle-run-view') {
    const runId = target.dataset.run
    const current = state.runViewMode[runId] ?? 'dag'
    state.runViewMode[runId] = current === 'dag' ? 'tree' : 'dag'
    renderBoard()
    return
  }

  if (target.id === 'btn-create-plan-full' || target.id === 'btn-create-plan-artifacts-only') {
    const createInOrca = target.id === 'btn-create-plan-full'
    const workspacePath = document.getElementById('plan-workspace')?.value || ''
    const title = document.getElementById('plan-title')?.value?.trim() || ''
    const objective = document.getElementById('plan-objective')?.value?.trim() || ''
    const scope = document.getElementById('plan-scope')?.value?.trim() || ''
    const acceptance = document.getElementById('plan-acceptance')?.value?.trim() || ''
    const allRoleIds = (state.snapshot?.roles ?? []).map((r) => r.id)
    const selectedIds = Array.from(state.plannerSelectedRoleIds ?? [])
    const excludeRoleIds = allRoleIds.filter((id) => !selectedIds.includes(id))

    const res = await callWorker('warroom.createRunWithPlan', {
      workspacePath,
      taskId: title || `task-${Date.now().toString(36)}`,
      title: title || objective.slice(0, 32),
      objective,
      scope,
      acceptance,
      complexity: state.plannerComplexity,
      overrides: { includeRoleIds: selectedIds, excludeRoleIds },
      createInOrca
    })

    if (!res?.ok) {
      showToast(`创建失败：缺少必填字段 ${(res?.missing ?? []).join(', ') || res?.error}`)
      return
    }
    state.showPlanner = false
    if (res.artifactInfo?.taskId) {
      state.selectedArtifactTaskId = res.artifactInfo.taskId
    }
    showToast(
      createInOrca
        ? `已创建产物目录 ${res.artifactInfo?.relativeDir ?? ''}，并同步 Run ${res.runId ?? '(CLI 未连接)'}`
        : `已初始化统一产物目录：${res.artifactInfo?.relativeDir}`
    )
    if (createInOrca) {
      state.lazy.orchExpanded = true
      await Promise.all([refreshSnapshot(), loadOrchestrationLazy({ force: true })])
    } else {
      await refreshSnapshot()
    }
    return
  }

  if (target.dataset.action === 'select-node') {
    state.selectedNode = { runId: target.dataset.run, taskId: target.dataset.task }
    state.draftSpec = ''
    renderBoard()
    document.getElementById('node-drawer')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    return
  }

  if (target.id === 'btn-save-node-override' && state.selectedNode) {
    const agentId = document.getElementById('drawer-agent')?.value || null
    const model = document.getElementById('drawer-model')?.value?.trim() || null
    const effort = document.getElementById('drawer-effort')?.value || null
    await callWorker('warroom.updateNodeOverride', {
      runId: state.selectedNode.runId,
      taskId: state.selectedNode.taskId,
      patch: { agentId, model, effort }
    })
    showToast('已保存节点 Agent 与模型覆盖配置')
    await refreshSnapshot()
    return
  }

  if (target.id === 'btn-gen-handoff-spec' && state.selectedNode && state.snapshot) {
    const run = state.snapshot.runs.find((r) => r.id === state.selectedNode.runId)
    const node = run?.nodes.find((n) => n.taskId === state.selectedNode.taskId)
    const artTask = document.getElementById('drawer-artifact-task')?.value?.trim() || run?.id || 'task'
    const role =
      state.snapshot.roles.find((r) => r.id === node?.roleId) ?? {
        id: node?.roleId || 'worker',
        name: node?.title || '执行角色',
        kind: 'executor'
      }
    const preview = await callWorker('warroom.previewSpec', {
      taskId: artTask,
      role,
      artifactDir: `${state.snapshot.policy?.artifactRootDir || '.war-room/tasks'}/${artTask}`,
      objective: node?.title || run?.objective || '',
      scope: '按 00-brief.md 与 01-facts.md 范围执行',
      acceptance: '提供可复现验证命令与结果并更新产物文件'
    })
    state.draftSpec = preview?.spec || ''
    renderBoard()
    return
  }

  if (target.id === 'btn-dispatch-node' && state.selectedNode) {
    const agentId = document.getElementById('drawer-agent')?.value || undefined
    const model = document.getElementById('drawer-model')?.value?.trim() || undefined
    const effort = document.getElementById('drawer-effort')?.value || undefined
    const customSpec = document.getElementById('drawer-spec')?.value?.trim() || ''
    const artTask = document.getElementById('drawer-artifact-task')?.value?.trim() || undefined

    const res = await callWorker('warroom.dispatchNode', {
      taskId: state.selectedNode.taskId,
      agentId,
      model,
      effort,
      objective: customSpec.slice(0, 120) || state.selectedNode.taskId,
      scope: 'see spec',
      acceptance: 'see spec',
      customSpec,
      workspacePath: state.artifactWorkspacePath || undefined,
      artifactTaskId: artTask
    })
    showToast(res?.ok ? '已派发节点执行并写入交接日志' : `派发失败：${res?.error || '未知错误'}`)
    await Promise.all([refreshSnapshot(), loadOrchestrationLazy({ force: true })])
    return
  }

  if (target.dataset.action === 'open-insert') {
    state.insertTargetRunId = target.dataset.run
    renderBoard()
    return
  }

  if (target.id === 'btn-close-insert') {
    state.insertTargetRunId = null
    renderBoard()
    return
  }

  if (target.id === 'btn-confirm-insert' && state.insertTargetRunId) {
    const roleId = document.getElementById('insert-role')?.value
    const role = (state.snapshot?.roles ?? []).find((r) => r.id === roleId) ?? {
      id: 'custom',
      name: document.getElementById('insert-title')?.value?.trim() || '动态角色',
      kind: 'specialist'
    }
    const title = document.getElementById('insert-title')?.value?.trim() || ''
    const objective = document.getElementById('insert-objective')?.value?.trim() || ''
    const scope = document.getElementById('insert-scope')?.value?.trim() || ''

    const res = await callWorker('warroom.insertTaskNode', {
      runId: state.insertTargetRunId,
      role,
      title,
      objective,
      scope
    })
    state.insertTargetRunId = null
    showToast(res?.ok ? '已动态插入新角色节点' : `插入失败：${res?.error || 'CLI 未连接'}`)
    state.lazy.orchExpanded = true
    await Promise.all([refreshSnapshot(), loadOrchestrationLazy({ force: true })])
    return
  }

  if (target.id === 'btn-reload-artifacts') {
    const wsPath = document.getElementById('art-ws-select')?.value || state.artifactWorkspacePath
    await loadWorkspaceTasks(wsPath)
    return
  }

  if (target.dataset.artFile) {
    await openArtifactFile(target.dataset.artFile)
    return
  }

  if (target.id === 'btn-scan-facts') {
    const res = await callWorker('warroom.populateRepoFacts', {
      workspacePath: state.artifactWorkspacePath,
      taskId: state.selectedArtifactTaskId
    })
    if (res?.ok) {
      showToast('已自动预扫工作区并写入 01-facts.md 共享事实账本')
      await openArtifactFile('01-facts.md')
    }
    return
  }

  if (target.id === 'btn-gen-digest') {
    const res = await callWorker('warroom.generateLeadDigest', {
      workspacePath: state.artifactWorkspacePath,
      taskId: state.selectedArtifactTaskId
    })
    if (res?.ok) {
      showToast('已按负责人摘要协议生成 04-summary.md')
      await openArtifactFile('04-summary.md')
    }
    return
  }

  if (target.id === 'btn-save-artifact' && state.selectedArtifactFile) {
    const content = document.getElementById('artifact-editor')?.value ?? ''
    const res = await callWorker('warroom.saveArtifact', {
      workspacePath: state.artifactWorkspacePath,
      taskId: state.selectedArtifactTaskId,
      relativePath: state.selectedArtifactFile,
      content
    })
    if (res?.ok) {
      state.artifactContent = content
      showToast(`已保存 ${state.selectedArtifactFile}（${res.bytes} 字节）`)
    }
    return
  }

  if (target.id === 'btn-record-decision') {
    const content = document.getElementById('decision-input')?.value?.trim()
    if (!content) return
    const res = await callWorker('warroom.recordDecision', {
      workspacePath: state.artifactWorkspacePath,
      taskId: state.selectedArtifactTaskId,
      content
    })
    if (res?.ok) {
      showToast('已写入 02-decisions.md 决策账本')
      await openArtifactFile('02-decisions.md')
    }
    return
  }

  if (target.dataset.action === 'toggle-hide-done') {
    const runId = target.dataset.run
    state.hideDoneRuns[runId] = target.dataset.hide !== '1'
    renderBoard()
    return
  }

  if (target.dataset.action === 'rotate-bot') {
    const botId = target.dataset.botId
    const botName = target.dataset.botName || botId
    const botMeta = (state.snapshot?.botHealth ?? []).find((b) => b.botId === botId)
    showToast(`正在通知「${botName}」完成当前任务并落盘交接…`)
    const res = await callWorker('warroom.rotateBotChat', {
      botId,
      botName,
      botPath: botMeta?.path || undefined,
      currentTask: botMeta?.currentTaskSummary || botMeta?.latestWorkTitle || undefined
    })
    if (res?.ok) {
      showToast(`已向「${botName}」发送安全切换指令：完成当前任务并落盘至 HANDOFF_LATEST.md 后将在新会话继续`)
      await refreshSnapshot({ forceUsage: false })
    } else {
      if (res?.handoffPrompt && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(res.handoffPrompt).catch(() => {})
        showToast(`未能自动投递，已将「完成任务→落盘→新开会话」交接指令复制到剪贴板，请直接粘贴发给「${botName}」`)
      } else {
        showToast(`未能自动投递安全切换指令：${res?.error || '请进入该 Bot 会话要求先落盘再执行 orca bot new-chat'}`)
      }
    }
    return
  }

  if (target.dataset.copyTemplate && state.snapshot?.soulTemplates) {
    const text = state.snapshot.soulTemplates[target.dataset.copyTemplate] || ''
    if (text && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text).catch(() => {})
      showToast('已复制省 Token 协议模板到剪贴板')
    } else {
      showToast('请直接全选下方文本框复制模板')
    }
    return
  }

  if (target.id === 'btn-usage-rescan') {
    await loadUsageLazy({ window: state.usageWindow, force: true })
    return
  }

  if (target.id === 'btn-refresh') {
    if (state.activeTab === 'usage') {
      await loadUsageLazy({ window: state.usageWindow, force: true })
    } else if (state.activeTab === 'artifacts') {
      await refreshSnapshot({ mode: 'core' })
      if (state.artifactWorkspacePath) await loadWorkspaceTasks(state.artifactWorkspacePath)
    } else if (state.activeTab === 'policy') {
      await Promise.all([refreshSnapshot({ mode: 'core' }), loadInstalledAgentsLazy({ force: true })])
    } else {
      await refreshSnapshot({ mode: 'core' })
      if (state.lazy.orchExpanded) void loadOrchestrationLazy({ force: true })
      if (state.lazy.alertsExpanded) void loadUsageLazy({ window: state.usageWindow, force: false, silent: true })
    }
    return
  }

  if (target.dataset.window) {
    state.usageWindow = target.dataset.window
    if (['1d', '7d', '30d'].includes(target.dataset.window)) {
      state.usageChartRange = target.dataset.window
    } else if (target.dataset.window === 'today') {
      state.usageChartRange = '1d'
    }
    await loadUsageLazy({ window: state.usageWindow, force: false })
    return
  }

  if (target.dataset.chartRange) {
    state.usageChartRange = target.dataset.chartRange
    renderUsage()
    return
  }

  if (target.dataset.chartDim) {
    state.usageChartDim = target.dataset.chartDim
    renderUsage()
    return
  }

  if (target.dataset.legendKey && target.dataset.legendDim) {
    const dim = target.dataset.legendDim
    const key = target.dataset.legendKey
    if (!state.usageHiddenSeries[dim]) state.usageHiddenSeries[dim] = {}
    state.usageHiddenSeries[dim][key] = !state.usageHiddenSeries[dim][key]
    renderUsage()
    return
  }

  if (target.dataset.usageDetailDim) {
    state.usageDetailDim = target.dataset.usageDetailDim
    renderUsage()
    return
  }

  if (target.dataset.action === 'toggle-skip') {
    const skipped = target.dataset.skipped !== '1'
    await callWorker('warroom.updateNodeOverride', {
      runId: target.dataset.run,
      taskId: target.dataset.task,
      patch: { skipped }
    })
    await refreshSnapshot()
    return
  }

  if (target.dataset.action === 'toggle-gate') {
    const humanGate = target.dataset.gate !== '1'
    await callWorker('warroom.updateNodeOverride', {
      runId: target.dataset.run,
      taskId: target.dataset.task,
      patch: { humanGate }
    })
    await refreshSnapshot()
    return
  }

  if (target.id === 'btn-sync-bots') {
    const res = await callWorker('warroom.syncRolesFromBots', {})
    if (res?.ok) {
      showToast(`已从本机 Orca Bots 同步：新增 ${res.added} 个角色（共 ${res.total} 个）`)
      await refreshSnapshot()
    }
    return
  }

  if (target.id === 'btn-add-role' && state.snapshot) {
    state.snapshot.roles.push({
      id: `role-${Date.now().toString(36)}`,
      name: '新角色',
      kind: 'specialist',
      agentId: '',
      defaultModel: '',
      defaultEffort: 'medium',
      minComplexity: 'medium',
      enabled: true
    })
    renderPolicy()
    return
  }

  if (target.dataset.delRole != null && state.snapshot) {
    state.snapshot.roles.splice(Number(target.dataset.delRole), 1)
    renderPolicy()
    return
  }

  if (target.id === 'btn-save-roles' && state.snapshot) {
    const updated = collectRolesFromDom()
    await callWorker('warroom.saveRoles', { roles: updated })
    state.snapshot.roles = updated
    showToast('已保存动态角色注册表')
    await refreshSnapshot()
    return
  }

  if (target.id === 'btn-save-policy') {
    const policy = {
      artifactRootDir: document.getElementById('p-artifact-root')?.value?.trim() || '.war-room/tasks',
      maxHandoffChars: Number(document.getElementById('p-max-handoff')?.value || 800),
      maxInterBotQuestions: Number(document.getElementById('p-max-questions')?.value || 1),
      contextWarnTokens: Number(document.getElementById('p-warn-tokens')?.value || 120000),
      contextWarnTurns: Number(document.getElementById('p-warn-turns')?.value || 50),
      soulWarnTokens: Number(document.getElementById('p-warn-soul')?.value || 2000),
      leadRoutingOnly: Boolean(document.getElementById('p-lead-only')?.checked),
      enforceSharedFacts: Boolean(document.getElementById('p-shared-facts')?.checked),
      requireHumanGateByDefault: Boolean(document.getElementById('p-default-gate')?.checked)
    }
    await callWorker('warroom.savePolicy', { policy })
    showToast('已保存省 Token 协作策略')
    await refreshSnapshot()
  }
})

function ensureSessionPopover() {
  let el = document.getElementById('session-popover')
  if (!el) {
    el = document.createElement('div')
    el.id = 'session-popover'
    el.className = 'session-popover hidden'
    document.body.appendChild(el)
  }
  return el
}

function ensureAgentPopover() {
  let el = document.getElementById('agent-popover')
  if (!el) {
    el = document.createElement('div')
    el.id = 'agent-popover'
    el.className = 'agent-popover hidden'
    document.body.appendChild(el)
  }
  return el
}

function ensureChartTooltip() {
  let el = document.getElementById('chart-tooltip')
  if (!el) {
    el = document.createElement('div')
    el.id = 'chart-tooltip'
    el.className = 'chart-tooltip hidden'
    document.body.appendChild(el)
  }
  return el
}

let agentPopoverHideTimer = null

function showAgentPopover(anchorEl) {
  const snap = state.snapshot
  if (!snap) return
  if (agentPopoverHideTimer) {
    clearTimeout(agentPopoverHideTimer)
    agentPopoverHideTimer = null
  }
  const pop = ensureAgentPopover()
  const byAgent = Array.isArray(snap.usage?.byAgent) ? snap.usage.byAgent : []
  const list = byAgent.length > 0
    ? byAgent
    : (snap.installedAgents ?? []).map((a) => ({
        agentId: a.id,
        name: a.name || a.id,
        hasLogs: false,
        tokens5h: 0,
        tokens7d: 0,
        sessionCount5h: 0,
        sessionCount7d: 0,
        models7d: []
      }))

  const max5h = Math.max(1, ...list.map((a) => a.tokens5h || 0))
  const max7d = Math.max(1, ...list.map((a) => a.tokens7d || 0))

  pop.innerHTML = `
    <div class="agent-popover-head">
      <strong>已发现 ${list.length} 个 Agent · Token 消耗</strong>
      <span class="pill pill-muted">5 小时 / 7 天周期</span>
    </div>
    <div class="agent-popover-list">
      ${
        list.length === 0
          ? `<div class="muted">${state.lazy.usageLoading || state.lazy.agentsLoading ? '正在按需检测本地 Agent 与 Token 用量…' : '暂未发现本地 Agent。'}</div>`
          : list
              .map((a) => {
                const rem5h = a.remainingPercent5h != null ? a.remainingPercent5h : a.usedPercent5h != null ? Math.max(0, 100 - a.usedPercent5h) : null
                const rem7d = a.remainingPercent7d != null ? a.remainingPercent7d : a.usedPercent7d != null ? Math.max(0, 100 - a.usedPercent7d) : null
                const tone5h = getRemainingTone(rem5h)
                const tone7d = getRemainingTone(rem7d)
                const pct5h = rem5h != null ? rem5h : Math.min(100, Math.round(((a.tokens5h || 0) / max5h) * 100))
                const pct7d = rem7d != null ? rem7d : Math.min(100, Math.round(((a.tokens7d || 0) / max7d) * 100))
                const topModel = (a.models7d?.[0] || a.models?.[0])?.model || ''
                return `<div class="agent-pop-item">
                  <div class="agent-pop-row">
                    <strong>${esc(a.name)}${a.planType ? ` <span class="pill pill-muted" style="font-size:10px">${esc(a.planType)}</span>` : ''}</strong>
                    ${
                      topModel
                        ? `<span class="model-pill">◆ ${esc(topModel)}</span>`
                        : `<span class="muted" style="font-size:11px">${a.hasLogs ? '暂无近期消耗' : '暂无本地日志'}</span>`
                    }
                  </div>
                  <div class="agent-cycle-grid">
                    <div class="agent-cycle-box">
                      <div class="agent-cycle-label"><span>5 小时周期</span><span>${rem5h != null ? `<span class="${tone5h.text}" title="5 小时窗口已用 ${100 - rem5h}%">剩余 ${rem5h}%</span>` : `${a.sessionCount5h || 0} 会话`}</span></div>
                      <div class="agent-cycle-val">${formatTokens(a.tokens5h || 0)}</div>
                      <div class="agent-cycle-bar"><div class="agent-cycle-bar-fill ${rem5h != null ? tone5h.bar : ''}" style="width:${rem5h != null ? rem5h : a.tokens5h > 0 ? Math.max(6, pct5h) : 0}%"></div></div>
                      ${formatQuotaResetHtml(a.reset5hAt, a.reset5hSource, '5h')}
                    </div>
                    <div class="agent-cycle-box">
                      <div class="agent-cycle-label"><span>7 天周期</span><span>${rem7d != null ? `<span class="${tone7d.text}" title="7 天窗口已用 ${100 - rem7d}%">剩余 ${rem7d}%</span>` : `${a.sessionCount7d || 0} 会话`}</span></div>
                      <div class="agent-cycle-val">${formatTokens(a.tokens7d || 0)}</div>
                      <div class="agent-cycle-bar"><div class="agent-cycle-bar-fill ${rem7d != null ? tone7d.bar : 'agent-cycle-bar-fill-7d'}" style="width:${rem7d != null ? rem7d : a.tokens7d > 0 ? Math.max(6, pct7d) : 0}%"></div></div>
                      ${formatQuotaResetHtml(a.reset7dAt, a.reset7dSource, '7d')}
                    </div>
                  </div>
                </div>`
              })
              .join('')
      }
    </div>
    <div class="agent-popover-foot">
      <span>更新于 ${esc(formatTime(snap.usage?.updatedAt))}</span>
      <span>点击顶部标签进入 Token 统计 →</span>
    </div>
  `
  pop.classList.remove('hidden')

  const rect = anchorEl.getBoundingClientRect()
  const popRect = pop.getBoundingClientRect()
  let left = rect.left
  left = Math.max(10, Math.min(left, window.innerWidth - popRect.width - 10))
  const top = Math.min(window.innerHeight - popRect.height - 10, rect.bottom + 8)
  pop.style.left = `${left}px`
  pop.style.top = `${Math.max(10, top)}px`
}

function scheduleHideAgentPopover() {
  if (agentPopoverHideTimer) clearTimeout(agentPopoverHideTimer)
  agentPopoverHideTimer = setTimeout(() => {
    const pop = document.getElementById('agent-popover')
    if (pop) pop.classList.add('hidden')
  }, 150)
}

document.getElementById('cli-badge')?.addEventListener('click', () => {
  if (!state.snapshot) return
  state.activeTab = 'usage'
  const pop = document.getElementById('agent-popover')
  if (pop) pop.classList.add('hidden')
  renderAll()
  void ensureTabDataLoaded('usage')
})

document.addEventListener('mouseover', (ev) => {
  // 1. Topbar [已发现 x 个 Agent] hover popover
  const badge = ev.target.closest('#cli-badge.has-agent-popover')
  if (badge) {
    showAgentPopover(badge)
    if (!state.lazy.agentsLoaded || state.snapshot?.lazyMeta?.usageStale) {
      void loadUsageLazy({ window: state.usageWindow, force: false, silent: true }).then(() => {
        const pop = document.getElementById('agent-popover')
        if (pop && !pop.classList.contains('hidden')) showAgentPopover(badge)
      })
    }
    return
  }
  if (ev.target.closest('#agent-popover')) {
    if (agentPopoverHideTimer) {
      clearTimeout(agentPopoverHideTimer)
      agentPopoverHideTimer = null
    }
    return
  }

  // 2. Usage Trend Chart hover tooltip
  const col = ev.target.closest('.chart-hover-col[data-chart-idx]')
  if (col && lastChartContext) {
    const idx = Number(col.dataset.chartIdx)
    const { labels, visibleSeries, range } = lastChartContext
    const label = labels[idx]
    if (label == null) return
    const tip = ensureChartTooltip()
    let slotTotal = 0
    const rows = visibleSeries
      .map((s) => {
        const val = s.values[idx] || 0
        slotTotal += val
        return { key: s.key, color: s.color, val }
      })
      .filter((r) => r.val > 0)
      .sort((a, b) => b.val - a.val)

    tip.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:10px;border-bottom:1px solid rgba(255,255,255,0.1);padding-bottom:4px;margin-bottom:4px">
        <strong>${esc(label)}${range === '1d' ? ' (小时)' : ''}</strong>
        <strong>合计 ${formatTokens(slotTotal)}</strong>
      </div>
      ${
        rows.length === 0
          ? `<div class="muted">该时段无消耗</div>`
          : rows
              .map(
                (r) => `<div class="chart-tooltip-row">
                  <span style="display:inline-flex;align-items:center;gap:5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                    <span class="usage-legend-dot" style="background:${r.color}"></span>
                    ${esc(r.key)}
                  </span>
                  <strong>${formatTokens(r.val)}</strong>
                </div>`
              )
              .join('')
      }
    `
    tip.classList.remove('hidden')
    const rect = col.getBoundingClientRect()
    const tipRect = tip.getBoundingClientRect()
    let left = rect.left + rect.width / 2 + 12
    if (left + tipRect.width > window.innerWidth - 10) {
      left = rect.left - tipRect.width - 10
    }
    left = Math.max(10, left)
    const top = Math.max(10, Math.min(ev.clientY - tipRect.height / 2, window.innerHeight - tipRect.height - 10))
    tip.style.left = `${left}px`
    tip.style.top = `${top}px`
    return
  }

  // 3. Regia-style session mini-square popover
  const sq = ev.target.closest('.session-sq[data-session-bot]')
  if (!sq) return
  const botId = sq.dataset.sessionBot
  const idx = Number(sq.dataset.sessionIdx)
  const bot = (state.snapshot?.botHealth ?? []).find((b) => b.botId === botId)
  const sess = bot?.sessions?.[idx]
  if (!bot || !sess) return

  const pop = ensureSessionPopover()
  const st = String(sess.status ?? '').toLowerCase()
  const isBlk = isBlockedStatus(st) || Boolean(sess.isQuotaExhausted)
  const isUnread = Boolean(sess.unread)
  const isRun = Boolean(sess.running) || ['running', 'working', 'generating'].includes(st)
  const pillCls = isBlk ? 'pill-danger' : isUnread ? 'pill-warn' : isRun ? 'pill-running' : 'pill-muted'
  const pillLabel = isBlk
    ? sess.isQuotaExhausted
      ? '阻塞 · Token 耗尽'
      : '阻塞 · 待处理'
    : isUnread
      ? '未读回复'
      : isRun
        ? '进行中'
        : '空闲 / 已完成'
  const rel = formatRelativeTime(sess.updatedAt)

  pop.innerHTML = `
    <div class="session-popover-head">
      <strong>${esc(bot.name)} · 会话 #${idx + 1}</strong>
      <span class="pill ${pillCls}">${pillLabel}</span>
    </div>
    <div class="session-popover-row">
      <span class="session-popover-key">模型：</span>
      <span class="model-pill">◆ ${esc(sess.model || bot.latestModel || '默认模型')}</span>
    </div>
    <div class="session-popover-row">
      <span class="session-popover-key">消耗：</span>
      <span>${sess.totalTokens > 0 ? `${formatTokens(sess.totalTokens)} tok` : '0 tok'}${sess.turns > 0 ? ` · ${sess.turns} 轮` : ''}${rel ? ` · ${esc(rel)}` : ''}</span>
    </div>
    <div class="session-popover-task">${esc(sess.title || '暂无任务摘要')}</div>
    <div class="muted" style="font-size:10.5px;margin-top:6px">点击方块精准跳转到此会话 ↗</div>
  `
  pop.classList.remove('hidden')

  const rect = sq.getBoundingClientRect()
  const popRect = pop.getBoundingClientRect()
  let left = rect.left + rect.width / 2 - popRect.width / 2
  left = Math.max(10, Math.min(left, window.innerWidth - popRect.width - 10))
  let top = rect.top - popRect.height - 8
  if (top < 10) top = rect.bottom + 8
  pop.style.left = `${left}px`
  pop.style.top = `${top}px`
})

document.addEventListener('mouseout', (ev) => {
  if (ev.target.closest('#cli-badge.has-agent-popover') || ev.target.closest('#agent-popover')) {
    const next = ev.relatedTarget
    if (!next || (!next.closest?.('#cli-badge') && !next.closest?.('#agent-popover'))) {
      scheduleHideAgentPopover()
    }
  }
  if (ev.target.closest('.chart-hover-col[data-chart-idx]')) {
    const next = ev.relatedTarget
    if (!next || !next.closest?.('.chart-hover-col')) {
      const tip = document.getElementById('chart-tooltip')
      if (tip) tip.classList.add('hidden')
    }
  }
  const sq = ev.target.closest('.session-sq[data-session-bot]')
  if (!sq) return
  const pop = document.getElementById('session-popover')
  if (pop) pop.classList.add('hidden')
})

// Interactive drag-to-reposition Bot cards & drag-to-connect ports
let activeDrag = null
let activeLink = null

document.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return

  // 1) Drag from bottom output port to create a new connection
  const port = ev.target.closest('.link-port-out[data-port-bot]')
  if (port) {
    ev.preventDefault()
    ev.stopPropagation()
    const fromCard = port.closest('.bot-card[data-node-bot-id]')
    const stage = port.closest('.team-tree-stage')
    const svg = stage?.querySelector('svg.team-tree-svg')
    if (!fromCard || !stage || !svg) return

    const zoom = getStageZoom(stage)
    const stageRect = stage.getBoundingClientRect()
    const portRect = port.getBoundingClientRect()
    const startX = (portRect.left - stageRect.left + portRect.width / 2) / zoom
    const startY = (portRect.top - stageRect.top + portRect.height / 2) / zoom

    const preview = svgEl('path', {
      id: 'live-link-preview',
      d: `M ${startX} ${startY} L ${startX} ${startY}`,
      fill: 'none',
      stroke: '#a855f7',
      'stroke-width': '2.4',
      'stroke-dasharray': '6 4',
      'stroke-linecap': 'round'
    })
    svg.appendChild(preview)

    activeLink = {
      fromBotId: port.dataset.portBot,
      fromName: fromCard.dataset.openName || port.dataset.portBot,
      stage,
      svg,
      zoom,
      preview,
      startX,
      startY,
      hoverCard: null
    }
    return
  }

  // 2) Drag a Bot card (immediately via .drag-handle, or after >6px movement on card)
  const card = ev.target.closest('.bot-card[data-node-bot-id]')
  if (!card) return
  if (ev.target.closest('button, input, select, textarea, .session-sq, .link-port-out')) return

  const botId = card.dataset.nodeBotId
  const topo = getTopology()
  const pos = topo.positions?.[botId] || { x: 0, y: 0 }
  const origX = Number(pos.x) || 0
  const origY = Number(pos.y) || 0
  const stage = card.closest('.team-tree-stage')
  const zoom = getStageZoom(stage)
  let bounds = null
  if (stage) {
    const sr = stage.getBoundingClientRect()
    const cr = card.getBoundingClientRect()
    // Base (un-transformed) position of card inside stage in unscaled stage coordinates
    const baseLeft = (cr.left - sr.left) / zoom - origX
    const baseTop = (cr.top - sr.top) / zoom - origY
    // Only guard left/top edges so cards stay reachable; right/bottom expand canvas freely
    bounds = {
      minX: Math.round(4 - baseLeft),
      minY: Math.round(4 - baseTop)
    }
  }
  activeDrag = {
    card,
    stage,
    botId,
    zoom,
    startX: ev.clientX,
    startY: ev.clientY,
    origX,
    origY,
    curX: origX,
    curY: origY,
    bounds,
    started: Boolean(ev.target.closest('.drag-handle'))
  }
  if (activeDrag.started) {
    ev.preventDefault()
    card.classList.add('is-dragging')
  }
})

document.addEventListener('pointermove', (ev) => {
  if (activeLink) {
    const stageRect = activeLink.stage.getBoundingClientRect()
    const z = activeLink.zoom || 1
    const curX = (ev.clientX - stageRect.left) / z
    const curY = (ev.clientY - stageRect.top) / z
    activeLink.preview.setAttribute(
      'd',
      buildRoundedOrthogonalPath(activeLink.startX, activeLink.startY, curX, curY, 10)
    )
    const elUnder = document.elementFromPoint(ev.clientX, ev.clientY)
    const targetCard = elUnder?.closest?.('.bot-card[data-node-bot-id]') || null
    if (activeLink.hoverCard && activeLink.hoverCard !== targetCard) {
      activeLink.hoverCard.classList.remove('link-drop-target')
    }
    if (targetCard && targetCard.dataset.nodeBotId !== activeLink.fromBotId) {
      targetCard.classList.add('link-drop-target')
      activeLink.hoverCard = targetCard
    } else {
      activeLink.hoverCard = null
    }
    return
  }

  if (activeDrag) {
    const z = activeDrag.zoom || 1
    const dx = (ev.clientX - activeDrag.startX) / z
    const dy = (ev.clientY - activeDrag.startY) / z
    if (!activeDrag.started && Math.hypot(dx, dy) > 6) {
      activeDrag.started = true
      activeDrag.card.classList.add('is-dragging')
    }
    if (activeDrag.started) {
      let nx = Math.round(activeDrag.origX + dx)
      let ny = Math.round(activeDrag.origY + dy)
      if (activeDrag.bounds) {
        nx = Math.max(activeDrag.bounds.minX, nx)
        ny = Math.max(activeDrag.bounds.minY, ny)
      }
      activeDrag.curX = nx
      activeDrag.curY = ny
      activeDrag.card.style.transform = `translate(${activeDrag.curX}px, ${activeDrag.curY}px)`
      drawAllConnectors()
    }
  }
})

document.addEventListener(
  'wheel',
  (ev) => {
    if (!(ev.ctrlKey || ev.metaKey)) return
    const vp = ev.target.closest('.team-canvas-viewport[data-zoom-key]')
    if (!vp) return
    ev.preventDefault()
    const key = vp.dataset.zoomKey
    const cur = Number(state.teamZooms?.[key]) || 1
    const step = ev.deltaY > 0 ? -0.1 : 0.1
    const next = Math.round(Math.max(0.4, Math.min(1.5, cur + step)) * 10) / 10
    if (next !== cur) {
      state.teamZooms = { ...(state.teamZooms || {}), [key]: next }
      renderBoard()
    }
  },
  { passive: false }
)

document.addEventListener('pointerup', async () => {
  if (activeLink) {
    const link = activeLink
    activeLink = null
    link.preview?.remove()
    if (link.hoverCard) {
      link.hoverCard.classList.remove('link-drop-target')
      const toBotId = link.hoverCard.dataset.nodeBotId
      const toName = link.hoverCard.dataset.openName || toBotId
      if (toBotId && toBotId !== link.fromBotId) {
        lastDragEndedAt = Date.now()
        await mutateTopology((t) => {
          t.removedEdges = (t.removedEdges || []).filter(
            (e) => !(e.from === link.fromBotId && e.to === toBotId)
          )
          const exists = (t.customEdges || []).some(
            (e) => e.from === link.fromBotId && e.to === toBotId
          )
          if (!exists) {
            t.customEdges = [...(t.customEdges || []), { from: link.fromBotId, to: toBotId }]
          }
        }, `新增连线：${link.fromName} → ${toName}`)
        showToast(`已暂存新建连线：${link.fromName} → ${toName}（点击「保存」后生效）`)
      }
    }
    lastDragEndedAt = Date.now()
    return
  }

  if (activeDrag) {
    const drag = activeDrag
    activeDrag = null
    drag.card.classList.remove('is-dragging')
    if (drag.started) {
      lastDragEndedAt = Date.now()
      const botName = drag.card.dataset.openName || drag.botId
      await mutateTopology(
        (t) => {
          t.positions = { ...(t.positions || {}), [drag.botId]: { x: drag.curX, y: drag.curY } }
        },
        `调整框图位置：${botName}`,
        { layoutOnly: true }
      )
      showToast(`已调整「${botName}」位置（未保存，点击「保存」生效或「重置」恢复）`)
    }
  }
})

window.addEventListener('resize', () => {
  drawAllConnectors()
})

const orca = getOrca()
let panelStatusRefreshTimer = null
if (orca?.on) {
  orca.on('agent.status.changed', () => {
    if (panelStatusRefreshTimer) return
    panelStatusRefreshTimer = setTimeout(() => {
      panelStatusRefreshTimer = null
      void refreshSnapshot({ forceUsage: false })
    }, 1500)
  })
}

void refreshSnapshot({ forceUsage: false })
