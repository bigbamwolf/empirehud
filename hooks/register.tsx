import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentNode, FlowRow, Graph, RouterPick, Station, Thought, Tokens } from '../types'

const PANE = 'empirehud'
const CONFIG_NAME = 'empirehud.config.json'
const MAX_ROWS = 300
const MAX_THOUGHT = 6000

type Config = {
  title: string
  userLabel: string
  openOnStart: boolean
  utcOffsetHours: number | null
  vitals: { enabled: boolean }
  jobs: {
    enabled: boolean
    labelPrefixes: string[]
    refreshMs: number
    fixQueue: { enabled: boolean; file: string; titlePattern: string }
  }
  heavyQueue: {
    enabled: boolean
    lockFile: string
    waitFile: string
    logFile: string
    statusCommand: string[]
    wrapperScript: string
  }
  router: {
    enabled: boolean
    live: boolean
    logFile: string
    models: { top: string; mid: string; light: string }
    pinnedAgents: string[]
    lightAgents: string[]
    pinnedPattern: string
    heavyPattern: string
    lookupPattern: string
  }
  debug: { paneDimsFile: string }
}

const DEFAULTS: Config = {
  title: 'Empire HUD',
  userLabel: 'You',
  openOnStart: true,
  utcOffsetHours: null,
  vitals: { enabled: true },
  jobs: {
    enabled: false,
    labelPrefixes: ['com.example.'],
    refreshMs: 300_000,
    fixQueue: { enabled: false, file: '', titlePattern: 'AUTO FIX: (\\S+)' },
  },
  heavyQueue: {
    enabled: false,
    lockFile: '',
    waitFile: '',
    logFile: '',
    statusCommand: [],
    wrapperScript: 'with_slot.py',
  },
  router: {
    enabled: true,
    live: false,
    logFile: '',
    models: { top: 'opus', mid: 'sonnet', light: 'haiku' },
    pinnedAgents: ['Plan'],
    lightAgents: ['Explore', 'statusline-setup', 'claude-code-guide'],
    pinnedPattern: '\\b(production|deploy|payment|billing|migration|credentials?)\\b',
    heavyPattern: '\\b(architect|design|plan|refactor|debug|root cause|strategy|audit|build)\\b',
    lookupPattern: '\\b(find|search|grep|list|locate|count|check|status|look up|scan|read)\\b',
  },
  debug: { paneDimsFile: '' },
}

let cfg: Config = DEFAULTS
let home = ''

function merge<T>(base: T, over: unknown): T {
  if (!over || typeof over !== 'object' || Array.isArray(over) || !base || typeof base !== 'object' || Array.isArray(base)) {
    return (over === undefined ? base : over) as T
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    out[k] = merge(out[k], v)
  }
  return out as T
}

function expand(path: string): string {
  return path.startsWith('~/') && home ? `${home}${path.slice(1)}` : path
}

async function loadConfig($: EngineInterface) {
  home = (await $.env.get('HOME')) ?? ''
  const fromEnv = await $.env.get('EMPIREHUD_CONFIG')
  const candidates = [
    fromEnv ?? '',
    `${$.plugin.root}/${CONFIG_NAME}`,
    `${$.plugin.root}/../${CONFIG_NAME}`,
    home ? `${home}/.config/empirehud/config.json` : '',
  ].filter(Boolean)
  for (const path of candidates) {
    try {
      if (!(await $.fs.exists(expand(path)))) continue
      cfg = merge(DEFAULTS, JSON.parse(await $.fs.read(expand(path))))
      return
    } catch {
      continue
    }
  }
  cfg = DEFAULTS
}

function regex(src: string): RegExp {
  try {
    return new RegExp(src, 'i')
  } catch {
    return /$^/
  }
}

const flow = atom({ plugin: 'empirehud', key: 'flow' } as const, [])
const thought = atom({ plugin: 'empirehud', key: 'thought' } as const, null)
const tab = atom({ plugin: 'empirehud', key: 'tab' } as const, 'flow')
const picks = atom({ plugin: 'empirehud', key: 'picks' } as const, [])
const tokens = atom({ plugin: 'empirehud', key: 'tokens' } as const, {
  input: 0,
  output: 0,
  cacheRead: 0,
  steps: 0,
})

const STATIONS = ['Shell', 'Files', 'Web', 'Agents', 'Skills', 'Connectors'] as const

function emptyGraph(): Graph {
  const stations: Record<string, Station> = {}
  for (const s of STATIONS) stations[s] = { n: 0, active: 0, fail: 0, last: '' }
  return { phase: 'idle', activeCat: '', model: '', steps: 0, prompt: '', stations, agents: [] }
}

const graph = atom({ plugin: 'empirehud', key: 'graph' } as const, emptyGraph())
const flowFrame = atom({ plugin: 'empirehud', key: 'flowFrame' } as const, '')
const sysFrame = atom({ plugin: 'empirehud', key: 'sysFrame' } as const, '')

type Vitals = { ram: number; load: number; cores: number; diskGb: number }
type Job = { name: string; pid: boolean; exit: number }

type QItem = { label: string; prio: string; ageMin: number }
type QBrowser = { label: string; mb: number; gated: boolean }
type QueueView = {
  holder: QItem | null
  waiting: QItem[]
  swapFree: number
  load: number
  headroomOk: boolean
  recent: { label: string; verb: string; at: string }[]
  skips: number
  browsers: QBrowser[]
}

let jobsCache: Job[] = []
let jobsAt = 0

const C = {
  bg: '#0e1117',
  panel: '#161b24',
  line: '#2b3445',
  text: '#d7dde8',
  dim: '#7d889c',
  idle: '#3a4458',
  think: '#b48cff',
  tool: '#f2b544',
  ok: '#3ecf8e',
  fail: '#ff5d5d',
  user: '#4aa8ff',
}

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function cut(text: string, n: number): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 3)}...` : one
}

function wallParts(t: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  if (cfg.utcOffsetHours === null) {
    const d = new Date(t)
    return { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds() }
  }
  const d = new Date(t + cfg.utcOffsetHours * 3600_000)
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }
}

const pad = (n: number) => String(n).padStart(2, '0')

function clock(t: number): string {
  const w = wallParts(t)
  return `${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}`
}

function stamp(t: number): string {
  const w = wallParts(t)
  return `${w.y}-${pad(w.mo)}-${pad(w.d)} ${pad(w.h)}:${pad(w.mi)}`
}

function gauge(x: number, label: string, value: string, frac: number, level: number): string {
  const r = 40
  const cy = 98
  const circ = 2 * Math.PI * r
  const color = level === 2 ? C.fail : level === 1 ? C.tool : C.ok
  const off = Math.round(circ * (1 - Math.max(0, Math.min(1, frac))))
  return [
    `<circle cx="${x}" cy="${cy}" r="${r}" fill="none" stroke="#252c37" stroke-width="10"/>`,
    `<circle cx="${x}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="10" stroke-linecap="round" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${off}" transform="rotate(-90 ${x} ${cy})"/>`,
    level === 2 ? `<circle cx="${x}" cy="${cy}" r="${r + 8}" fill="none" stroke="${C.fail}" stroke-width="2" opacity="0.6"/>` : '',
    `<text x="${x}" y="${cy + 6}" text-anchor="middle" font-size="18" font-weight="700" fill="${C.text}">${value}</text>`,
    `<text x="${x}" y="${cy + r + 26}" text-anchor="middle" font-size="12.5" fill="${C.dim}">${label}</text>`,
  ].join('')
}

function shortLabel(label: string): string {
  for (const p of cfg.jobs.labelPrefixes) {
    if (label.startsWith(p)) return label.slice(p.length)
  }
  return label.replace(/^com\./, '')
}

function queueBlock(q: QueueView | null, top: number): { svg: string; bottom: number } {
  const p: string[] = []
  p.push(`<text x="16" y="${top}" font-size="17" font-weight="700" fill="${C.text}">Heavy task queue</text>`)
  if (!q) {
    p.push(`<text x="16" y="${top + 22}" font-size="12" fill="${C.dim}">Reading the queue...</text>`)
    return { svg: p.join(''), bottom: top + 34 }
  }
  const head = q.headroomOk ? C.ok : C.fail
  p.push(`<text x="384" y="${top}" text-anchor="end" font-size="11.5" fill="${head}">swap ${q.swapFree} MB free, load ${q.load.toFixed(1)}</text>`)
  let y = top + 16
  const card = (label: string, sub: string, color: string, filled: boolean) => {
    p.push(`<rect x="16" y="${y}" width="368" height="34" rx="8" fill="${filled ? '#18202c' : C.bg}" stroke="${color}" stroke-width="${filled ? 2 : 1.2}"/>`)
    p.push(`<text x="28" y="${y + 15}" font-size="12.5" font-weight="700" fill="${C.text}">${esc(cut(label, 38))}</text>`)
    p.push(`<text x="28" y="${y + 28}" font-size="10.5" fill="${C.dim}">${esc(sub)}</text>`)
    y += 40
  }
  if (q.holder) {
    card(`RUNNING  ${shortLabel(q.holder.label)}`, `${q.holder.prio === 'hi' ? 'high priority' : 'background'}, ${q.holder.ageMin} min so far`, C.tool, true)
  } else {
    card('Slot free', 'nothing heavy running right now', C.ok, false)
  }
  if (q.waiting.length) {
    for (const w of q.waiting.slice(0, 3)) card(`NEXT  ${shortLabel(w.label)}`, `${w.prio === 'hi' ? 'high priority, jumps the line' : 'waiting'}`, C.user, false)
  } else {
    p.push(`<text x="16" y="${y + 10}" font-size="11.5" fill="${C.dim}">No one waiting</text>`)
    y += 18
  }
  const outside = q.browsers.filter(b => !b.gated)
  const totalMb = q.browsers.reduce((a, b) => a + b.mb, 0)
  p.push(`<text x="16" y="${y + 14}" font-size="12" fill="${outside.length ? C.fail : C.dim}">${q.browsers.length} automation browser${q.browsers.length === 1 ? '' : 's'} open, ${(totalMb / 1024).toFixed(1)} GB${outside.length ? `, ${outside.length} OUTSIDE the queue` : ''}</text>`)
  y += 22
  for (const b of outside.slice(0, 3)) {
    p.push(`<text x="16" y="${y + 12}" font-size="11.5" fill="${C.fail}">${esc(cut(shortLabel(b.label), 40))}  ${b.mb} MB, not queued</text>`)
    y += 16
  }
  if (q.recent.length) {
    p.push(`<text x="16" y="${y + 16}" font-size="11.5" fill="${C.dim}">Recent: ${esc(q.recent.slice(0, 2).map(r => `${cut(shortLabel(r.label), 18)} ${r.at}`).join(', '))}</text>`)
    y += 20
  }
  if (q.skips) {
    p.push(`<text x="16" y="${y + 14}" font-size="11.5" fill="${C.dim}">${q.skips} runs skipped and deferred to their next timer in the last hour</text>`)
    y += 18
  }
  return { svg: p.join(''), bottom: y + 14 }
}

function sysSvg(v: Vitals | null, jobs: Job[], q: QueueView | null, fix: Record<string, string>): string {
  const W = 400
  const p: string[] = ['']
  let top = 0
  if (cfg.vitals.enabled) {
    p.push(`<text x="16" y="30" font-size="17" font-weight="700" fill="${C.text}">Machine vitals</text>`)
    if (v) {
      const loadFrac = v.load / (v.cores * 1.5)
      p.push(gauge(70, 'RAM used', `${Math.round(v.ram)}%`, v.ram / 100, v.ram > 85 ? 2 : v.ram > 72 ? 1 : 0))
      p.push(gauge(200, `CPU / ${v.cores} cores`, v.load.toFixed(1), loadFrac, v.load > v.cores ? 2 : v.load > v.cores * 0.6 ? 1 : 0))
      p.push(gauge(330, 'Free disk', `${Math.round(v.diskGb)} GB`, Math.min(1, v.diskGb / 60), v.diskGb < 15 ? 2 : v.diskGb < 25 ? 1 : 0))
    } else {
      p.push(`<text x="16" y="98" font-size="13" fill="${C.dim}">Reading vitals...</text>`)
    }
    top = 200
  } else {
    top = 30
  }
  if (cfg.heavyQueue.enabled) {
    const qb = queueBlock(q, top)
    p.push(qb.svg)
    top = qb.bottom + 26
  }
  let H = top
  if (cfg.jobs.enabled) {
    const bad = jobs.filter(j => !j.pid && j.exit !== 0)
    const running = jobs.filter(j => j.pid).length
    p.push(`<text x="16" y="${top}" font-size="17" font-weight="700" fill="${C.text}">Job radar</text>`)
    p.push(`<text x="16" y="${top + 20}" font-size="12" fill="${bad.length ? C.fail : C.dim}">${jobs.length} jobs, ${running} running, ${bad.length} last run failed</text>`)
    const cols = 16
    const step = 23.4
    jobs.forEach((j, i) => {
      const x = 22 + (i % cols) * step
      const y = top + 42 + Math.floor(i / cols) * step
      const color = j.pid ? C.user : j.exit !== 0 ? C.fail : C.ok
      p.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="8.5" fill="${color}"/>`)
    })
    const rowsUsed = Math.ceil(jobs.length / cols)
    const listY = top + 42 + rowsUsed * step + 10
    const shown = bad.slice(0, 5)
    shown.forEach((j, i) => {
      const f = fix[j.name]
      const hint = f ?? (cfg.jobs.fixQueue.enabled ? 'not queued yet' : '')
      p.push(`<text x="16" y="${listY + i * 18}" font-size="12.5" fill="${C.fail}">${esc(cut(shortLabel(j.name), 30))}  exit ${j.exit}</text>`)
      if (hint) p.push(`<text x="384" y="${listY + i * 18}" text-anchor="end" font-size="11" fill="${f?.startsWith('blocked') ? C.tool : f ? C.user : C.dim}">${esc(hint)}</text>`)
    })
    H = listY + shown.length * 18
  }
  H = Math.round(H + 6)
  p[0] = `<rect width="${W}" height="${H}" rx="10" fill="${C.bg}"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMin meet" font-family="-apple-system, Helvetica, Arial, sans-serif" data-h="${H}">${p.join('')}</svg>`
}

function stationOf(tool: string): string {
  if (tool === 'Bash') return 'Shell'
  if (['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit'].includes(tool)) return 'Files'
  if (tool === 'WebFetch' || tool === 'WebSearch' || tool.startsWith('mcp__Claude_Browser')) return 'Web'
  if (tool === 'Agent' || tool === 'SendMessage' || tool === 'Workflow') return 'Agents'
  if (tool === 'Skill' || tool === 'ToolSearch') return 'Skills'
  return 'Connectors'
}

function flowEdge(id: string, d: string, isLive: boolean, color: string): string {
  if (!isLive) {
    return `<path d="${d}" fill="none" stroke="${C.line}" stroke-width="2"/>`
  }
  return [
    `<path id="${id}" d="${d}" fill="none" stroke="${color}" stroke-width="2.5" stroke-dasharray="7 6">`,
    `<animate attributeName="stroke-dashoffset" from="26" to="0" dur="0.7s" repeatCount="indefinite"/></path>`,
    `<circle r="4.5" fill="${color}"><animateMotion dur="1.1s" repeatCount="indefinite"><mpath href="#${id}"/></animateMotion></circle>`,
  ].join('')
}

function flowNode(x: number, y: number, r: number, label: string, sub: string, color: string, isLive: boolean): string {
  const pulse = isLive
    ? `<circle cx="${x}" cy="${y}" r="${r}" fill="none" stroke="${color}" stroke-width="2" opacity="0.7"><animate attributeName="r" values="${r};${r + 12};${r}" dur="1.4s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.7;0;0.7" dur="1.4s" repeatCount="indefinite"/></circle>`
    : ''
  return [
    pulse,
    `<circle cx="${x}" cy="${y}" r="${r}" fill="${C.panel}" stroke="${color}" stroke-width="${isLive ? 3 : 2}"/>`,
    `<text x="${x}" y="${y - 2}" text-anchor="middle" font-size="13" font-weight="700" fill="${C.text}">${esc(label)}</text>`,
    `<text x="${x}" y="${y + 14}" text-anchor="middle" font-size="10.5" fill="${C.dim}">${esc(sub)}</text>`,
  ].join('')
}

const SW = 400
const FLOW_H = 340

let lastDims = ''
let lastFlowPaint = 0
let lastPhase = ''
let writtenDims = ''

function stackWidth(columns: number | undefined): number {
  return Math.max(300, Math.min(1400, Math.round((columns ?? 34) * 10.2)))
}

function flowSvg(g: Graph, recent: FlowRow[]): string {
  const p: string[] = []
  p.push(`<rect width="${SW}" height="${FLOW_H}" rx="10" fill="${C.bg}"/>`)

  const phaseText =
    g.phase === 'idle' ? 'Idle, waiting for a prompt' :
    g.phase === 'thinking' ? `Thinking on ${g.model}` :
    g.phase === 'tool' ? `Working in ${g.activeCat}` : 'Writing the answer'
  p.push(`<text x="14" y="24" font-size="13" font-weight="700" fill="${C.text}">${esc(phaseText)}</text>`)
  p.push(`<text x="14" y="40" font-size="9.5" fill="${C.dim}">${esc(cut(g.prompt || 'No prompt yet', 62))}</text>`)

  const user = { x: 62, y: 96 }
  const brain = { x: 200, y: 96 }
  const answer = { x: 338, y: 96 }
  const toBrainLive = g.phase === 'thinking' && g.steps <= 1
  p.push(flowEdge('sB', `M${user.x + 26},${user.y} L${brain.x - 36},${brain.y}`, toBrainLive, C.user))
  p.push(flowEdge('sA', `M${brain.x + 36},${brain.y} L${answer.x - 26},${answer.y}`, g.phase === 'answer', C.ok))

  const boxW = 118
  const boxH = 38
  const cols = [14, 141, 268]
  const rows = [168, 214]
  STATIONS.forEach((name, i) => {
    const bx = cols[i % 3] ?? 0
    const by = rows[Math.floor(i / 3)] ?? 0
    const st = g.stations[name] ?? { n: 0, active: 0, fail: 0, last: '' }
    const d = `M${brain.x},${brain.y + 36} C${brain.x},${brain.y + 60} ${bx + boxW / 2},${by - 30} ${bx + boxW / 2},${by}`
    p.push(flowEdge(`sS${i}`, d, st.active > 0, C.tool))
  })

  p.push(flowNode(user.x, user.y, 26, cut(cfg.userLabel.toUpperCase(), 8), 'prompt', C.user, toBrainLive))
  p.push(flowNode(brain.x, brain.y, 36, 'BRAIN', `${g.model || 'model'} . ${g.steps}`, g.phase === 'idle' ? C.idle : C.think, g.phase === 'thinking'))
  p.push(flowNode(answer.x, answer.y, 26, 'ANSWER', g.phase === 'idle' && g.steps > 0 ? 'sent' : 'pending', g.phase === 'answer' ? C.ok : C.idle, g.phase === 'answer'))

  STATIONS.forEach((name, i) => {
    const bx = cols[i % 3] ?? 0
    const by = rows[Math.floor(i / 3)] ?? 0
    const st = g.stations[name] ?? { n: 0, active: 0, fail: 0, last: '' }
    const isLive = st.active > 0
    const color = isLive ? C.tool : st.fail > 0 ? C.fail : st.n > 0 ? C.ok : C.idle
    p.push(`<rect x="${bx}" y="${by}" width="${boxW}" height="${boxH}" rx="8" fill="${C.panel}" stroke="${color}" stroke-width="${isLive ? 2.5 : 1.3}">${isLive ? '<animate attributeName="stroke-opacity" values="1;0.3;1" dur="1s" repeatCount="indefinite"/>' : ''}</rect>`)
    p.push(`<text x="${bx + 9}" y="${by + 16}" font-size="11" font-weight="700" fill="${C.text}">${name}</text>`)
    p.push(`<text x="${bx + boxW - 8}" y="${by + 16}" text-anchor="end" font-size="10" font-weight="700" fill="${color}">${st.n}${st.fail ? `/${st.fail}!` : ''}</text>`)
    p.push(`<text x="${bx + 9}" y="${by + 30}" font-size="8.5" fill="${C.dim}">${esc(cut(st.last || 'unused', 22))}</text>`)
  })

  const agents = g.agents.slice(-3)
  agents.forEach((a, i) => {
    const ax = 14 + i * 127
    const ay = 266
    const color = a.isDone ? C.ok : C.think
    p.push(`<rect x="${ax}" y="${ay}" width="118" height="28" rx="7" fill="${C.panel}" stroke="${color}" stroke-width="${a.isDone ? 1.3 : 2.2}">${a.isDone ? '' : '<animate attributeName="stroke-opacity" values="1;0.3;1" dur="1.2s" repeatCount="indefinite"/>'}</rect>`)
    p.push(`<text x="${ax + 8}" y="${ay + 12}" font-size="9.5" font-weight="700" fill="${C.text}">${esc(cut(a.name, 18))}</text>`)
    p.push(`<text x="${ax + 8}" y="${ay + 23}" font-size="8.5" fill="${C.dim}">${esc(a.model)} . ${a.tools} tools${a.isDone ? ' . done' : ''}</text>`)
  })
  if (agents.length === 0) {
    p.push(`<text x="14" y="284" font-size="9" fill="${C.dim}">No subagents this turn</text>`)
  }

  const chips = recent.filter(r => r.kind === 'tool').slice(-6)
  chips.forEach((r, i) => {
    const x = 14 + i * 63
    const color = r.status === 'run' ? C.tool : r.status === 'ok' ? C.ok : C.fail
    const name = (r.label.split(' ')[0] ?? '').replace(/^mcp__[^_]+__/, '')
    p.push(`<rect x="${x}" y="308" width="58" height="18" rx="5" fill="${C.panel}" stroke="${color}" stroke-width="1.2"><title>${esc(r.label)}</title></rect>`)
    p.push(`<text x="${x + 29}" y="320.5" text-anchor="middle" font-size="8.5" fill="${C.text}">${esc(cut(name, 10))}</text>`)
  })

  return `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 ${SW} ${FLOW_H}" preserveAspectRatio="xMidYMin meet" font-family="-apple-system, Helvetica, Arial, sans-serif">${p.join('')}</svg>`
}

function route(agent: string, text: string): { pick: string; reason: string; isPinned: boolean } {
  const r = cfg.router
  if (r.pinnedAgents.includes(agent) || regex(r.pinnedPattern).test(text)) {
    return { pick: r.models.top, reason: 'high stakes, pinned to top model', isPinned: true }
  }
  if (r.lightAgents.includes(agent)) {
    return { pick: r.models.light, reason: 'lookup style agent', isPinned: false }
  }
  if (regex(r.heavyPattern).test(text)) {
    return { pick: r.models.top, reason: 'planning, debugging or audit work', isPinned: false }
  }
  if (regex(r.lookupPattern).test(text) && text.length < 600) {
    return { pick: r.models.light, reason: 'short lookup task', isPinned: false }
  }
  return { pick: r.models.mid, reason: 'normal build or writing work', isPinned: false }
}

function family(model: string): string {
  const m = model.toLowerCase()
  for (const f of ['fable', 'opus', 'sonnet', 'haiku']) {
    if (m.includes(f)) return f
  }
  return m
}

function toolLabel(e: Record<string, unknown>): string {
  for (const k of ['description', 'command', 'file_path', 'pattern', 'url', 'query', 'prompt', 'skill']) {
    const v = e[k]
    if (typeof v === 'string' && v.length > 0) return cut(v, 70)
  }
  return ''
}

function kTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

const lanes: Record<string, string> = {}

function laneOf(agentId?: string): string {
  return agentId ? lanes[agentId] ?? 'agent' : 'main'
}

async function push($: EngineInterface, row: FlowRow) {
  await update($, flow, list => [...(list ?? []), row].slice(-MAX_ROWS))
}

async function settle($: EngineInterface, id: string, status: FlowRow['status'], ms: number) {
  await update($, flow, list => (list ?? []).map(r => (r.id === id ? { ...r, status, ms } : r)))
}

async function logPick($: EngineInterface, pick: RouterPick) {
  await update($, picks, list => [...(list ?? []), pick].slice(-100))
  if (!cfg.router.logFile) return
  const path = expand(cfg.router.logFile)
  try {
    const prev = (await $.fs.exists(path)) ? await $.fs.read(path) : ''
    await $.fs.write(path, `${prev}${JSON.stringify(pick)}\n`)
  } catch {
    return
  }
}

async function paintFrames($: EngineInterface) {
  const view = (await read($, tab)) ?? 'flow'
  if (view === 'flow') {
    const g = (await read($, graph)) ?? emptyGraph()
    const now = await $.clock.now()
    const svg = flowSvg(g, (await read($, flow)) ?? [])
    const isPhaseChange = g.phase !== lastPhase
    if (svg !== (await read($, flowFrame)) && (isPhaseChange || now - lastFlowPaint >= 2500)) {
      lastFlowPaint = now
      lastPhase = g.phase
      await update($, flowFrame, () => svg)
    }
  }
  if (cfg.debug.paneDimsFile && lastDims && lastDims !== writtenDims) {
    writtenDims = lastDims
    try {
      await $.fs.write(expand(cfg.debug.paneDimsFile), lastDims)
    } catch {
      return
    }
  }
}

async function readVitals($: EngineInterface): Promise<Vitals | null> {
  try {
    const vm = (await $.process.run(['vm_stat'])).stdout
    const page = Number(/page size of (\d+)/.exec(vm)?.[1] ?? 16384)
    const pages = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(vm)?.[1] ?? 0)
    const used = pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor')
    const sys = (await $.process.run(['sysctl', '-n', 'hw.memsize', 'hw.ncpu', 'vm.loadavg'])).stdout.split('\n')
    const mem = Number(sys[0] ?? 0)
    const cores = Number(sys[1] ?? 8)
    const load = Number(/\{\s*([\d.]+)/.exec(sys[2] ?? '')?.[1] ?? 0)
    const df = (await $.process.run(['df', '-k', '/'])).stdout.trim().split('\n').pop() ?? ''
    const avail = Number(df.split(/\s+/)[3] ?? 0)
    const ram = mem ? (used * page * 100) / mem : 0
    return { ram: Math.round(ram / 5) * 5, load: Math.round(load * 2) / 2, cores, diskGb: Math.round(avail / 1024 / 1024) }
  } catch {
    return null
  }
}

async function readJobs($: EngineInterface): Promise<Job[]> {
  try {
    const out = (await $.process.run(['launchctl', 'list'])).stdout
    const jobs: Job[] = []
    for (const line of out.split('\n').slice(1)) {
      const [pid, status, label] = line.split('\t')
      if (!label || !cfg.jobs.labelPrefixes.some(p => label.startsWith(p))) continue
      jobs.push({ name: label, pid: pid !== '-', exit: Number(status) || 0 })
    }
    return jobs.sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return jobsCache
  }
}

async function readQueue($: EngineInterface): Promise<QueueView | null> {
  const hq = cfg.heavyQueue
  try {
    const now = Date.now() / 1000
    const ps = (await $.process.run(['ps', '-axo', 'pid=,ppid=,rss=,command='])).stdout.split('\n')
    const procs = new Map<number, { ppid: number; rss: number; cmd: string }>()
    for (const line of ps) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), rss: Number(m[3]), cmd: m[4] ?? '' })
    }
    const wrapper = hq.wrapperScript
    const labelOf = (pid: number): string => {
      const cmd = procs.get(pid)?.cmd ?? ''
      const at = wrapper ? cmd.indexOf(wrapper) : -1
      if (at >= 0) {
        const toks = cmd.slice(at + wrapper.length).trim().split(/\s+/)
        for (let i = 0; i < toks.length; i++) {
          const t = toks[i] ?? ''
          if (t === '--priority' || t === '--timeout') { i += 1; continue }
          if (t.startsWith('--')) continue
          if (t) return t
        }
      }
      const f = /([\w.-]+\.(?:py|sh|js))\b/.exec(cmd.split(/\s+/).slice(1).join(' '))
      return f?.[1] ?? `pid ${pid}`
    }
    const lockFile = expand(hq.lockFile)
    const lockRaw = lockFile && (await $.fs.exists(lockFile)) ? (await $.fs.read(lockFile)).trim() : ''
    let holder: QItem | null = null
    let holderPid = 0
    if (lockRaw) {
      const [pid, ts, label, prio] = lockRaw.split(',')
      holderPid = Number(pid)
      if (procs.has(holderPid)) holder = { label: label ?? labelOf(holderPid), prio: prio ?? 'lo', ageMin: Math.max(0, Math.floor((now - Number(ts)) / 60)) }
    }
    const waiting: QItem[] = []
    const waitFile = expand(hq.waitFile)
    if (waitFile && (await $.fs.exists(waitFile))) {
      for (const line of (await $.fs.read(waitFile)).split('\n')) {
        const [pid, ts] = line.split(',')
        const n = Number(pid)
        if (n && procs.has(n) && now - Number(ts) < 30) waiting.push({ label: labelOf(n), prio: 'hi', ageMin: 0 })
      }
    }
    let swapFree = 0
    let load = 0
    let headroomOk = true
    if (hq.statusCommand.length) {
      const status = (await $.process.run(hq.statusCommand.map(expand))).stdout
      swapFree = Math.round(Number(/swap_free=(\d+)/.exec(status)?.[1] ?? 0) / 50) * 50
      load = Math.round(Number(/load=([\d.]+)/.exec(status)?.[1] ?? 0) * 2) / 2
      headroomOk = /headroom_ok=True/i.test(status)
    }
    const recent: { label: string; verb: string; at: string }[] = []
    let skips = 0
    const logFile = expand(hq.logFile)
    if (logFile) {
      const tail = (await $.process.run(['tail', '-n', '200', logFile])).stdout.split('\n')
      const hourAgo = stamp(Date.now() - 3600_000)
      for (const line of tail.reverse()) {
        const m = /^(\S+ (\d\d:\d\d)):\d\d pid=\d+ (\w+) label=(\S+)/.exec(line)
        if (!m) continue
        if (m[3] === 'SKIP' && (m[1] ?? '') >= hourAgo) skips += 1
        if (m[3] === 'RELEASE' && recent.length < 3) recent.push({ label: m[4] ?? '', verb: 'done', at: m[2] ?? '' })
      }
    }
    const browserRoots = new Map<number, number>()
    for (const [pid, pr] of procs) {
      if (!/chrome-headless-shell|ms-playwright|--remote-debugging-port|Chrome for Testing/.test(pr.cmd)) continue
      if (/--type=/.test(pr.cmd) && !/chrome-headless-shell/.test(pr.cmd)) continue
      let root = pid
      let cur = pr.ppid
      while (cur > 1 && procs.has(cur)) {
        const c = procs.get(cur)!.cmd
        if (/Google Chrome\.app\/Contents\/MacOS\/Google Chrome$|Claude\.app/.test(c)) break
        root = cur
        cur = procs.get(cur)!.ppid
      }
      browserRoots.set(root, (browserRoots.get(root) ?? 0) + pr.rss)
    }
    const browsers: QBrowser[] = []
    for (const [root, rss] of browserRoots) {
      let gated = false
      let cur: number | undefined = root
      for (let i = 0; i < 12 && cur && cur > 1; i++) {
        if (cur === holderPid || (wrapper && (procs.get(cur)?.cmd ?? '').includes(wrapper))) { gated = true; break }
        cur = procs.get(cur)?.ppid
      }
      if (rss < 60 * 1024) continue
      browsers.push({ label: labelOf(root), mb: Math.round(rss / 1024 / 50) * 50, gated: gated || root === holderPid })
    }
    browsers.sort((a, b) => b.mb - a.mb)
    return { holder, waiting, swapFree, load, headroomOk, recent, skips, browsers }
  } catch {
    return null
  }
}

async function readFixers($: EngineInterface): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const fq = cfg.jobs.fixQueue
  if (!fq.enabled || !fq.file) return out
  try {
    const pattern = regex(fq.titlePattern)
    const raw = await $.fs.read(expand(fq.file))
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const t = JSON.parse(line) as { id: string; title: string; status: string }
      const m = pattern.exec(t.title ?? '')
      if (!m?.[1] || t.status === 'done') continue
      out[m[1]] = t.status === 'blocked' ? `blocked, needs you (${t.id})` : t.status === 'running' ? `fixing now (${t.id})` : `queued to fix (${t.id})`
    }
  } catch {
    return out
  }
  return out
}

function sysEnabled(): boolean {
  return cfg.vitals.enabled || cfg.jobs.enabled || cfg.heavyQueue.enabled
}

async function paintSys($: EngineInterface) {
  if (!sysEnabled()) return
  if (((await read($, tab)) ?? 'flow') !== 'flow') return
  const now = await $.clock.now()
  if (cfg.jobs.enabled && (now - jobsAt > cfg.jobs.refreshMs || jobsCache.length === 0)) {
    jobsCache = await readJobs($)
    jobsAt = now
  }
  const svg = sysSvg(
    cfg.vitals.enabled ? await readVitals($) : null,
    jobsCache,
    cfg.heavyQueue.enabled ? await readQueue($) : null,
    cfg.jobs.enabled ? await readFixers($) : {},
  )
  if (svg !== (await read($, sysFrame))) await update($, sysFrame, () => svg)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await loadConfig($)
    await $.command.register({
      name: 'hud',
      description: 'Open the HUD: live flow map, machine vitals, router watch',
    })
    void paintFrames($)
    $.clock.every(1500, () => void paintFrames($))
    void paintSys($)
    $.clock.every(20_000, () => void paintSys($))
    if (cfg.openOnStart) void $.ui.open({ id: PANE, title: cfg.title })

    return next(e)
  })

  on('command.run', { command: 'hud' }, async $ => {
    await $.ui.open({ id: PANE, title: cfg.title })

    return { text: `${cfg.title} opened.` }
  })

  on('prompt.submit', async ($, e, next) => {
    const t = await $.clock.now()
    await push($, {
      id: `p${t}`,
      t,
      lane: 'main',
      kind: 'prompt',
      label: `${cfg.userLabel}: ${cut(e.text, 80)}`,
      status: 'ok',
    })
    await update($, graph, (g): Graph => ({
      ...emptyGraph(),
      phase: 'thinking',
      model: g?.model ?? '',
      prompt: e.text,
      agents: (g?.agents ?? []).filter(a => !a.isDone),
    }))

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const t = await $.clock.now()
    const lane = laneOf(e.agentId)
    const id = `s${e.turnId}${e.index}${e.agentId ?? ''}`
    await push($, {
      id,
      t,
      lane,
      kind: 'step',
      label: `thinks on ${family(e.model)}${e.effort ? ` (${e.effort})` : ''}, ${e.messageCount} msgs in context`,
      status: 'run',
    })
    if (!e.agentId) {
      await update($, graph, (g): Graph => ({
        ...(g ?? emptyGraph()),
        phase: 'thinking',
        model: family(e.model),
        steps: (g?.steps ?? 0) + 1,
      }))
    }

    let text = ''
    let isAnswering = false
    let nextTool = ''
    let flushedAt = 0
    const flush = async (force: boolean) => {
      const now = await $.clock.now()
      if (!force && now - flushedAt < 400) return
      flushedAt = now
      const snap: Thought = {
        lane,
        model: family(e.model),
        step: e.index,
        text: text.slice(-MAX_THOUGHT),
        next: nextTool,
      }
      await update($, thought, () => snap)
    }

    for await (const chunk of next(e)) {
      if (chunk.kind === 'thinking') {
        text += chunk.text
        await flush(false)
      } else if (chunk.kind === 'text' && !e.agentId && !isAnswering && chunk.text.trim()) {
        isAnswering = true
        await update($, graph, (g): Graph => ({ ...(g ?? emptyGraph()), phase: 'answer' }))
      } else if (chunk.kind === 'tool') {
        nextTool = chunk.name
        await flush(true)
      } else if (chunk.kind === 'stop') {
        const u = chunk.usage
        if (u) {
          await update($, tokens, (cur): Tokens => ({
            input: (cur?.input ?? 0) + (u.input_tokens ?? 0),
            output: (cur?.output ?? 0) + (u.output_tokens ?? 0),
            cacheRead: (cur?.cacheRead ?? 0) + (u.cache_read_input_tokens ?? 0),
            steps: (cur?.steps ?? 0) + 1,
          }))
        }
      }
      yield chunk
    }
    if (text) await flush(true)
    await settle($, id, 'ok', (await $.clock.now()) - t)
  })

  on('tool.call', async ($, e, next) => {
    const t = await $.clock.now()
    const id = `t${e.tool_use_id}`
    await push($, {
      id,
      t,
      lane: laneOf(e.agentId),
      kind: 'tool',
      label: `${e.tool}  ${toolLabel(e as unknown as Record<string, unknown>)}`,
      status: 'run',
    })
    const cat = stationOf(e.tool)
    const brief = `${e.tool.replace(/^mcp__[^_]+__/, '')} ${toolLabel(e as unknown as Record<string, unknown>)}`
    const agentId = e.agentId
    await update($, graph, (g): Graph => {
      const cur = g ?? emptyGraph()
      if (agentId) {
        return { ...cur, agents: cur.agents.map(a => (a.id === agentId ? { ...a, tools: a.tools + 1 } : a)) }
      }
      const st = cur.stations[cat] ?? { n: 0, active: 0, fail: 0, last: '' }
      return {
        ...cur,
        phase: 'tool',
        activeCat: cat,
        stations: { ...cur.stations, [cat]: { ...st, n: st.n + 1, active: st.active + 1, last: brief } },
      }
    })
    const ran = await next(e)
    const status: FlowRow['status'] =
      ran.deny !== undefined ? 'deny' : ran.isError === true ? 'fail' : 'ok'
    await settle($, id, status, (await $.clock.now()) - t)
    if (!agentId) {
      await update($, graph, (g): Graph => {
        const cur = g ?? emptyGraph()
        const st = cur.stations[cat] ?? { n: 0, active: 1, fail: 0, last: '' }
        const stations = {
          ...cur.stations,
          [cat]: { ...st, active: Math.max(0, st.active - 1), fail: st.fail + (status === 'ok' ? 0 : 1) },
        }
        const isBusy = Object.values(stations).some(x => x.active > 0)
        return { ...cur, stations, phase: isBusy ? 'tool' : cur.phase === 'idle' ? 'idle' : 'thinking' }
      })
    }

    return ran
  })

  on('agent.spawn', async ($, e, next) => {
    const text = `${e.description} ${e.prompt}`
    const { pick, reason, isPinned } = route(e.subagentType, text)
    const shouldRewrite = cfg.router.enabled && cfg.router.live && !e.fork && !isPinned && family(e.model ?? e.parentModel) !== pick
    const ran = await next(shouldRewrite ? { ...e, model: pick } : e)
    if (!ran.model || !ran.agentId) return ran

    const actual = family(ran.model)
    lanes[ran.agentId] = `${e.subagentType} (${actual})`
    const node: AgentNode = { id: ran.agentId, name: e.subagentType, model: actual, tools: 0, isDone: false }
    await update($, graph, (g): Graph => {
      const cur = g ?? emptyGraph()
      return { ...cur, agents: [...cur.agents, node].slice(-8) }
    })
    const t = await $.clock.now()
    await push($, {
      id: `a${ran.agentId}`,
      t,
      lane: 'main',
      kind: 'agent',
      label: `spawns ${e.subagentType} on ${actual}: ${cut(e.description, 50)}`,
      status: 'ok',
    })
    if (cfg.router.enabled) {
      await logPick($, {
        t,
        agent: e.subagentType,
        task: cut(e.description, 60),
        actual,
        pick,
        reason,
        isLive: shouldRewrite,
      })
    }

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    const t = await $.clock.now()
    const lane = laneOf(e.agentId)
    await push($, {
      id: `d${e.turnId}${e.agentId ?? ''}`,
      t,
      lane,
      kind: 'done',
      label: `${lane === 'main' ? 'answer' : 'agent returns'} in ${Math.round(e.durationMs / 1000)}s${e.isAborted ? ' (stopped)' : ''}`,
      status: e.isAborted ? 'fail' : 'ok',
    })
    const doneAgent = e.agentId
    await update($, graph, (g): Graph => {
      const cur = g ?? emptyGraph()
      if (doneAgent) {
        return { ...cur, agents: cur.agents.map(a => (a.id === doneAgent ? { ...a, isDone: true } : a)) }
      }
      return { ...cur, phase: 'idle', activeCat: '' }
    })

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const rawView = (await read($, tab)) ?? 'flow'
    const view = rawView === 'router' && !cfg.router.enabled ? 'flow' : rawView
    lastDims = JSON.stringify({ bodyColumns: e.props.bodyColumns, viewport: e.viewport ?? null, surface: e.surface })
    const room = Math.max(4, (e.viewport?.rows ?? 30) - 6)
    const width = Math.max(30, (e.props.bodyColumns ?? 80) - 2)

    const tabs = (
      <Box flexDirection="row" gap={1}>
        <Button key="flow" label="Live" hotkey="1" variant={view === 'flow' ? 'primary' : 'secondary'} onPress={() => update($, tab, () => 'flow')} />
        {cfg.router.enabled ? <Button key="router" label="Router" hotkey="2" variant={view === 'router' ? 'primary' : 'secondary'} onPress={() => update($, tab, () => 'router')} /> : null}
        <Button key="log" label="Log" hotkey="3" variant={view === 'log' ? 'primary' : 'secondary'} onPress={() => update($, tab, () => 'log')} />
        <Button key="clear" label="Clear" hotkey="c" onPress={() => update($, flow, () => [])} />
      </Box>
    )

    if (view === 'router') {
      const list = (await read($, picks)) ?? []
      const light = cfg.router.models.light
      const cheaper = list.filter(p => p.pick === light && p.actual !== light).length
      return (
        <Box flexDirection="column">
          {tabs}
          <Text bold>
            Router {cfg.router.live ? 'LIVE' : 'WATCH ONLY'}: {list.length} spawns seen, {cheaper} could have run on {light}
          </Text>
          {list.length === 0 && <Text dimColor>No subagents spawned yet this session.</Text>}
          {list.slice(-room).map((p, i) => (
            <Text key={`r${i}`} color={p.pick === p.actual ? 'green' : 'yellow'} wrap="truncate-end">
              {clock(p.t)} {p.agent} ran {p.actual}, best {p.pick} ({p.reason}): {p.task}
            </Text>
          ))}
        </Box>
      )
    }

    if (view === 'flow' && e.surface === 'desktop') {
      const { Svg } = $.ui.resolve(e)
      const source = await read($, flowFrame)
      const sysSource = await read($, sysFrame)
      const sysH = Number(/data-h="(\d+)"/.exec(sysSource ?? '')?.[1] ?? 220)
      const w = stackWidth(e.props.bodyColumns)
      if (!source) {
        return (
          <Box flexDirection="column">
            {tabs}
            <Text dimColor>Painting the flow map...</Text>
          </Box>
        )
      }
      return (
        <Box flexDirection="column" gap={1}>
          {tabs}
          <Svg source={source} alt="Live flow map of the current turn" width={w} height={Math.round((w * FLOW_H) / SW)} />
          {sysEnabled() ? (sysSource ? <Svg source={sysSource} alt="Machine vitals and job radar" width={w} height={Math.round((w * sysH) / SW)} /> : <Text dimColor>Reading vitals...</Text>) : null}
        </Box>
      )
    }

    const rows = ((await read($, flow)) ?? []).slice(-room)
    const tk = await read($, tokens)
    return (
      <Box flexDirection="column">
        {tabs}
        <Text dimColor>
          {tk ? `${tk.steps} model calls, ${kTokens(tk.input)} in, ${kTokens(tk.cacheRead)} cached, ${kTokens(tk.output)} out` : ''}
        </Text>
        {rows.length === 0 && <Text dimColor>Waiting for the first prompt.</Text>}
        {rows.map(r => {
          const mark = r.status === 'run' ? '...' : r.status === 'ok' ? 'ok ' : r.status === 'deny' ? 'DNY' : 'ERR'
          const color = r.status === 'run' ? 'yellow' : r.status === 'ok' ? 'green' : 'red'
          const indent = r.lane === 'main' ? '' : `│ ${r.lane}  `
          const time = r.ms !== undefined && r.kind !== 'prompt' ? ` ${(r.ms / 1000).toFixed(1)}s` : ''
          return (
            <Text key={r.id} wrap="truncate-end">
              <Text dimColor>{clock(r.t)} </Text>
              <Text color={color}>{mark} </Text>
              <Text bold={r.kind === 'prompt' || r.kind === 'agent'}>{cut(`${indent}${r.label}`, width - 18)}</Text>
              <Text dimColor>{time}</Text>
            </Text>
          )
        })}
      </Box>
    )
  })
}
