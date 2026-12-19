// Shared world for cache-clock's hook tests. Every hook registered here stands for
// the engine beneath the mod; nothing touches the real disk, network or processes.

import type { On } from 'claude-code'
import { mock, type MockClock, type Plugin, type TestBody } from 'claude-code/testing'

export const HOME = 'C:/Users/tester'
export const SID = 'abcdef12-3456-7890-abcd-ef1234567890'
export const T0 = 1_765_620_000_000
export const LOG = `${HOME}/.claude/mods-logs/cache-clock.log`
export const SWITCHES = `${HOME}/.claude/mods/switches.json`
export const AUTOTEST = `${HOME}/.claude/mods-logs/cache-clock-autotest-${SID}.json`
export const SURFACES = ['terminal', 'desktop'] as const
export type Surface = (typeof SURFACES)[number]

/** What a compaction leaves: one summary message. */
export const SUMMARY = [{ role: 'user', text: 'Summary of the chat so far.', toolUses: [] }]

export const MIN = 60_000
export const HOUR = 60 * MIN
/** Simulated-time tests that pass in 1.7 s (median) to 5 s (max) on a loaded machine, 2026-12-17; the default 5 s cut them off. */
export const MEDIUM = { timeoutMs: 30_000 }
/** For tests that advance the mocked clock by hours (one tick a second). */
export const LONG = { timeoutMs: 120_000 }
/** For the 10-hour pilot runs (~36,000 ticks): measured near 120 s on Claude Code 2.1.348. */
export const VERY_LONG = { timeoutMs: 360_000 }

export type ForkResult =
  | { isAnswered: true; text: string; model: string; usage: Usage }
  | { isAnswered: false; reason: 'api-error' | 'empty-reply' | 'aborted'; status?: number; usage: Usage }
  | { isAnswered: false; reason: 'nothing-to-fork' }
export type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

export type World = {
  clock: MockClock
  files: Map<string, string>
  store: Map<string, unknown>
  toasts: string[]
  /** Each fork call's time. */
  forks: number[]
  /** What the n-th fork (1-based) answers; may wait on the mocked clock. */
  forkImpl: (n: number) => ForkResult | Promise<ForkResult>
  jsonl: Record<string, unknown>[]
  /** Extra mocked-clock delay on each JSONL append (the "still being recorded" window). */
  jsonlDelayMs: number
  submitted: { text: string; origin: string; attachments: number }[]
  filled: string[]
  box: string
  asks: { question: string; header?: string; options: string[] }[]
  answers: (string | null)[]
  classifyAnswer: string | undefined
  classified: string[]
  /** The live context size the engine reports. */
  tokens: number
  /** What the transcript shows. */
  ttl: '1h' | '5m' | null
  lastAssistantTs: string | null
  lastBoundaryTs: string | null
  scans: number
  /** When set, transcript_scan.py answers {"error": <this>} (its own report of a read error, exit 0). */
  scanError: string
  /** When set, the helper process itself fails: exit 2 with this on stderr (script or python missing). */
  scanCrash: string
  /** How many JSONL appends still fail (exit 1) before they work again. */
  jsonlFailures: number
  /** `$.session.compact` from the mod: 'ok' compacts, 'refuse' rejects (desktop), 'skip' answers a skip. */
  sessionCompact: 'ok' | 'refuse' | 'skip'
  /** The `/compact` command: 'compacts' raises a compaction, 'nothing' does nothing, 'skip' raises a skipped one. */
  compactCommand: 'compacts' | 'nothing' | 'skip'
  /** Tokens after a compaction. */
  tokensAfterCompact: number
  /** How long the `/compact` command runs before it compacts (a big chat on a busy machine: minutes). */
  compactDelayMs: number
  /** The app's usage still reports the size from before the compaction (seen live 2026-12-18). */
  staleUsage: boolean
  /** What the compaction reports as its size after: a number, nothing, or 0 (the mod then reads the app's usage). */
  tokensAfterReported: 'number' | 'missing' | 'zero'
  compactCommands: string[]
  compactions: string[]
  /** The person's /compact comes back skipped by a hook. */
  skipManual: boolean
  turn: number
}

export type Options = {
  surface: Surface
  ttl?: '1h' | '5m' | null
  tokens?: number
  files?: Record<string, string>
  store?: Record<string, unknown>
  env?: Record<string, string>
  now?: number
}

export const okFork = (read: number, write = 0): ForkResult => ({
  isAnswered: true,
  text: 'OK',
  model: 'claude',
  usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write },
})
export const failFork: ForkResult = {
  isAnswered: false,
  reason: 'api-error',
  status: 529,
  usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
}

type $T = Parameters<TestBody>[0]

export async function setup($: $T, on: On, o: Options): Promise<World> {
  const raw = mock.clock(on, { now: o.now ?? T0 })
  // advance() resolves at most 10,000 waits per call; one tick a second plus the 3 s switch
  // poll needs steps of at most 30 minutes.
  const clock: MockClock = {
    now: () => raw.now(),
    set: ms => raw.set(ms),
    settle: () => raw.settle(),
    sleep: ms => raw.sleep(ms),
    advance: async ms => {
      for (let left = ms; left > 0; left -= 30 * 60_000) await raw.advance(Math.min(left, 30 * 60_000))
      if (ms <= 0) await raw.advance(ms)
    },
  }
  const w: World = {
    clock,
    files: new Map(Object.entries(o.files ?? {})),
    store: new Map(Object.entries(o.store ?? {})),
    toasts: [],
    forks: [],
    forkImpl: () => okFork(w.tokens),
    jsonl: [],
    jsonlDelayMs: 0,
    submitted: [],
    filled: [],
    box: '',
    asks: [],
    answers: [],
    classifyAnswer: 'starts a new task',
    classified: [],
    tokens: o.tokens ?? 50_000,
    ttl: o.ttl === undefined ? '1h' : o.ttl,
    lastAssistantTs: null,
    lastBoundaryTs: null,
    scans: 0,
    scanError: '',
    scanCrash: '',
    jsonlFailures: 0,
    sessionCompact: 'ok',
    compactCommand: 'compacts',
    tokensAfterCompact: 20_000,
    compactDelayMs: 0,
    staleUsage: false,
    tokensAfterReported: 'number',
    compactCommands: [],
    compactions: [],
    skipManual: false,
    turn: 0,
  }
  mock.env(on, { USERPROFILE: HOME, ...(o.env ?? {}) })
  on('store.get', (_, e) => ({ value: w.store.get(e.key) }))
  on('store.set', (_, e) => {
    w.store.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    w.store.delete(e.key)
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    if (e.text) w.toasts.push(e.text)
    return { value: undefined }
  })
  const key = (p: string) => p.split('\\').join('/')
  on('fs.exists', (_, e) => ({ value: w.files.has(key(e.path)) }))
  on('fs.read', (_, e) => (w.files.has(key(e.path)) ? { value: w.files.get(key(e.path))! } : { deny: 'ENOENT' }))
  on('fs.write', (_, e) => {
    w.files.set(key(e.path), e.base64 !== undefined ? `base64:${e.base64}` : e.text)
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  on('fs.remove', () => ({ value: undefined }))
  on('session.id', () => ({ value: SID }))
  on('session.info', () => ({ value: { transcriptPath: 'C:/Users/tester/.claude/projects/p/x.jsonl' } }) as never)
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: w.tokens, window: 1_000_000 }, rateLimits: [] } }) as never)
  on('process.run', async (_, e) => {
    const script = String(e.argv[2] ?? '')
    const done = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (script.endsWith('/bin/transcript_scan.py')) {
      w.scans++
      if (w.scanCrash) return { value: { exitCode: 2, stdout: '', stderr: w.scanCrash, isStdoutTruncated: false, isStderrTruncated: false } }
      if (w.scanError) return done(JSON.stringify({ ttl: null, lastAssistantTs: null, lastBoundaryTs: null, bytesRead: 0, error: w.scanError }))
      return done(JSON.stringify({ ttl: w.ttl, lastAssistantTs: w.lastAssistantTs, lastBoundaryTs: w.lastBoundaryTs, bytesRead: 1 }))
    }
    if (script.endsWith('/bin/jsonl_append.py')) {
      if (w.jsonlDelayMs) await clock.sleep(w.jsonlDelayMs)
      if (w.jsonlFailures > 0) {
        w.jsonlFailures--
        return { value: { exitCode: 1, stdout: '', stderr: 'still running after 20000ms', isStdoutTruncated: false, isStderrTruncated: false } }
      }
      for (const line of String(e.init?.stdin ?? '').split('\n')) if (line.trim()) w.jsonl.push(JSON.parse(line) as Record<string, unknown>)
      return done('{"ok": true}')
    }
    return { value: { exitCode: 2, stdout: '', stderr: 'unknown script', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('model.fork', async () => {
    w.forks.push(clock.now())
    return { value: (await w.forkImpl(w.forks.length)) as never }
  })
  on('model.classify', (_, e) => {
    w.classified.push(e.text)
    return { value: w.classifyAnswer }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const q = e.questions[0]!
    w.asks.push({ question: q.question, header: q.header, options: q.options.map(x => x.label) })
    const a = w.answers.shift()
    if (a == null) return { deny: 'The person dismissed the question.' }
    return { result: { questions: e.questions, answers: { [q.question]: a } } } as never
  })
  on('prompt.fill', (_, e) => {
    w.filled.push(e.text)
    w.box = e.text
    return { isFilled: true }
  })
  on('prompt.read', () => ({ value: { text: w.box, cursor: 0 } }) as never)
  on('prompt.submit', (_, e) => {
    w.submitted.push({ text: e.text, origin: e.origin.kind, attachments: e.attachments?.length ?? 0 })
    return { text: e.text }
  })
  on('session.compact', (_, e) => {
    // The mod's own $.session.compact arrives with no trigger of the person's kind.
    const own = e.trigger !== 'manual' && e.trigger !== 'auto' && e.trigger !== 'precompute'
    w.compactions.push(own ? 'plugin' : e.trigger)
    if (own && w.sessionCompact === 'refuse') throw new Error('compaction is not available in this app')
    if (own && w.sessionCompact === 'skip') return { skip: 'a hook said no' }
    if (!own && w.skipManual) return { skip: 'a hook said no' }
    if (!w.staleUsage) w.tokens = w.tokensAfterCompact
    const tokensAfter = w.tokensAfterReported === 'number' ? w.tokensAfterCompact : w.tokensAfterReported === 'zero' ? 0 : undefined
    return { messages: SUMMARY, tokensBefore: 0, tokensAfter } as never
  })
  on('command.run', { command: 'compact' }, async (_, e) => {
    w.compactCommands.push(e.args)
    if (w.compactDelayMs > 0) await clock.sleep(w.compactDelayMs)
    if (w.compactCommand === 'compacts') await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never)
    if (w.compactCommand === 'skip') {
      // a hook skips it: the engine raises the compaction and it comes back skipped
      w.skipManual = true
      await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never).catch(() => undefined)
    }
    return { text: '' }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/', surface: o.surface, isInteractive: true } as never)
  return w
}

/** A real main-chat reply: turn start then turn complete. */
export async function reply($: $T, w: World): Promise<void> {
  const turnId = `t${++w.turn}`
  await $.turn.start({ text: 'go', turnId } as never)
  await $.turn.complete({ answer: 'done', durationMs: 5, isAborted: false, turnId, reason: 'answer' } as never)
}

export const SKEW_FILE = 'C:/skew.txt'

/**
 * An inline plugin beneath the mod (append tier) that adds the number in SKEW_FILE to
 * every `$.clock.now()` the mod reads: the clock jumps with no tick in between, as in
 * sleep. Inline plugins are loaded on their own, so it names nothing from this module.
 */
export const skewPlugin: Plugin = {
  name: 'skew',
  tier: 'append',
  register: on => {
    on('clock.now', async ($, e, next) => {
      const r = await next(e)
      let skew = 0
      try {
        skew = Number(await $.fs.read('C:/skew.txt')) || 0
      } catch {
        skew = 0
      }
      return { value: (r.value ?? 0) + skew } as never
    })
  },
}

export async function cmd($: $T, command: 'keepwarm' | 'cacheclock', args = ''): Promise<string> {
  const r = await $.command.run({ command, args } as never)
  return String((r as { text?: string }).text ?? '')
}

export const typed = (text: string, extra: Record<string, unknown> = {}) =>
  ({ text, origin: { kind: 'composer' }, wait: false, ...extra }) as never

export const words = (n: number) => Array.from({ length: n }, (_, i) => ['please', 'build', 'the', 'new', 'export', 'page', 'for', 'reports'][i % 8]).join(' ')

export function logText(w: World): string {
  return w.files.get(LOG) ?? ''
}

export const BAND_PROPS = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 20,
  bodyColumns: 120,
  scroll: { offset: 0, bodyRows: 20 },
  view: {},
}

let mounts = 0
/** A fresh band mount each call (its own requestId, so earlier mounts need no unmount). */
export function band(surface: Surface, props: Partial<typeof BAND_PROPS> = {}) {
  return { plugin: 'cache-clock', surface, component: 'AbovePrompt', requestId: `band${++mounts}`, props: { ...BAND_PROPS, ...props } } as never
}
