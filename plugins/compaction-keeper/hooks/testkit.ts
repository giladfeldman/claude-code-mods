// Shared world for compaction-keeper's hook tests. Every hook registered here stands for the
// engine beneath the mod; nothing touches the real disk, settings or logs.

import type { On } from 'claude-code'
import { mock, type TestBody } from 'claude-code/testing'

export const HOME = 'C:/Users/tester'
export const CWD = 'C:/work/project'
export const SID = 'abcdef12-3456-7890-abcd-ef1234567890'
export const MODEL = 'claude-opus-5-5'
export const LOG = `${HOME}/.claude/mods-logs/compaction-keeper.log`
export const SWITCHES = `${HOME}/.claude/mods/switches.json`
export const SURFACES = ['terminal', 'desktop'] as const
export type Surface = (typeof SURFACES)[number]

export const SUMMARY_TEXT = 'Summary of the chat so far: the goal, the decisions, the next steps.'
export const SUMMARY = [{ role: 'user', text: SUMMARY_TEXT, toolUses: [] }]

export type World = {
  files: Map<string, string>
  versions: Map<string, number>
  /** Paths whose read throws (an unreadable file). */
  unreadable: Set<string>
  /** Every fs call throws. */
  fsBroken: boolean
  /** The context size the engine reports; undefined = unknown. */
  tokens: number | undefined
  /** The model's own limit the engine reports. */
  modelWindow: number
  /** The merged settings (`autoCompactWindow`, `modelSettings`). */
  settings: Record<string, unknown>
  /** The session's model id, as `$.session.model()` answers. */
  model: string
  /** Each compaction the engine ran: its trigger and the instructions it was handed. */
  compactions: { trigger: string; instructions: string | undefined }[]
  /** A classic PreCompact hook holds the next compactions back. */
  holdBack: boolean
  /** The connection cuts the compaction off. */
  cut: boolean
  toolCalls: number
  turn: number
  usageBroken: boolean
}

export type Options = {
  surface: Surface
  tokens?: number
  modelWindow?: number
  files?: Record<string, string>
  env?: Record<string, string>
  settings?: Record<string, unknown>
}

type $T = Parameters<TestBody>[0]

export async function setup($: $T, on: On, o: Options): Promise<{ w: World; rows: () => string[] }> {
  mock.clock(on, { now: 1_765_620_000_000 })
  const w: World = {
    files: new Map(Object.entries(o.files ?? {})),
    versions: new Map(),
    unreadable: new Set(),
    fsBroken: false,
    tokens: o.tokens,
    modelWindow: o.modelWindow ?? 1_000_000,
    settings: o.settings ?? {},
    model: MODEL,
    compactions: [],
    holdBack: false,
    cut: false,
    toolCalls: 0,
    turn: 0,
    usageBroken: false,
  }
  mock.env(on, { USERPROFILE: HOME, ...(o.env ?? {}) })
  const session = mock.session(on)
  const key = (p: string) => p.split('\\').join('/')
  const broken = () => {
    if (w.fsBroken) throw new Error('disk unavailable')
  }
  on('fs.exists', (_, e) => {
    broken()
    return { value: w.files.has(key(e.path)) }
  })
  on('fs.read', (_, e) => {
    broken()
    if (w.unreadable.has(key(e.path))) throw new Error('EACCES')
    return w.files.has(key(e.path)) ? { value: w.files.get(key(e.path))! } : { deny: 'ENOENT' }
  })
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false, version: w.versions.get(key(e.path)) ?? 1 } }) as never)
  on('fs.write', (_, e) => {
    broken()
    const p = key(e.path)
    const at = w.files.has(p) ? (w.versions.get(p) ?? 1) : 0
    if (e.ifVersion !== undefined && e.ifVersion !== at) return { value: { isSet: false, version: at } } as never
    w.files.set(p, e.text ?? '')
    w.versions.set(p, at + 1)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: at + 1 } } as never
  })
  on('session.id', () => ({ value: SID }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.usage', () => {
    if (w.usageBroken) throw new Error('usage unavailable')
    return { value: { startedAt: 0, context: { tokens: w.tokens, window: w.modelWindow }, rateLimits: [] } } as never
  })
  on('settings.read', () => ({ value: w.settings }) as never)
  on('session.model', () => ({ value: w.model }))
  // The built-in /autocompact beneath the mod: `<size>` saves modelSettings[<model>].autoCompactWindow.
  on('command.run', (_, e) => {
    if (e.command !== 'autocompact') return { text: `unknown command ${e.command}` }
    const arg = e.args.trim().toLowerCase()
    if (!arg) return { text: 'Auto-compact window: (report)' }
    const size = arg === 'auto' ? 'auto' : Number(arg.replace(/k$/, '')) * (arg.endsWith('k') ? 1000 : 1)
    const ms = { ...((w.settings.modelSettings as Record<string, unknown>) ?? {}) }
    ms[w.model] = { ...((ms[w.model] as Record<string, unknown>) ?? {}), autoCompactWindow: size }
    w.settings = { ...w.settings, modelSettings: ms }
    return { text: `Auto-compact window set to ${arg}` }
  })
  on('session.compact', (_, e) => {
    w.compactions.push({ trigger: e.trigger, instructions: e.instructions })
    if (w.cut) throw new Error('Error during compaction: API Error: Connection dropped (ECONNRESET).')
    if (w.holdBack) return { skip: 'Compaction held back: no checkpoint' }
    const before = w.tokens
    w.tokens = 20_000
    return { messages: SUMMARY, tokensBefore: before, tokensAfter: 20_000 } as never
  })
  on('tool.call', (_, e) => {
    w.toolCalls++
    return { result: { stdout: 'ok', stderr: '', interrupted: false }, tool_use_id: e.tool_use_id } as never
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: CWD, surface: o.surface, isInteractive: true } as never)
  const rows = () =>
    session
      .appended()
      .filter(r => r.message.type === 'user')
      .map(r => r.message.content.map(b => ('text' in b ? String(b.text) : '')).join(''))
  return { w, rows }
}

/** A compaction as the engine raises it (`/compact`, the threshold, or ahead of time). */
export async function compact($: $T, trigger: 'manual' | 'auto' | 'precompute', instructions?: string) {
  return $.session.compact({ trigger, messages: SUMMARY, ...(instructions ? { instructions } : {}) } as never)
}

/** One tool step of the main loop (a long turn is many of these with no turn end). */
export async function toolStep($: $T) {
  return $.tool.call({ tool: 'Bash', command: 'echo hi' } as never)
}

export async function turnEnd($: $T, w: World) {
  const turnId = `t${++w.turn}`
  await $.turn.start({ text: 'go', turnId } as never)
  await $.turn.complete({ answer: 'done', durationMs: 5, isAborted: false, turnId, reason: 'answer' } as never)
}

export function logText(w: World): string {
  return w.files.get(LOG) ?? ''
}

export async function cmd($: $T): Promise<string> {
  const r = await $.command.run({ command: 'compaction-keeper', args: '' } as never)
  return String((r as { text?: string }).text ?? '')
}
