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
export const HELD = `${HOME}/.claude/cache-clock-held/${SID}.json`
export const SURFACES = ['terminal', 'desktop'] as const
export type Surface = (typeof SURFACES)[number]

/** What a compaction leaves: one summary message. */
export const SUMMARY = [{ role: 'user', text: 'Summary of the chat so far.', toolUses: [] }]

export const MIN = 60_000
export const HOUR = 60 * MIN
/** How far apart the mod's ticks are while a test skips 2 minutes or more. */
const COARSE_MS = 5_000
/** Simulated-time tests that pass in 1.7 s (median) to 5 s (max) on a loaded machine, 2026-12-17; the default 5 s cut them off. */
export const MEDIUM = { timeoutMs: 30_000 }
/**
 * For tests that advance the mocked clock by 10 minutes or more (one tick a second). Measured on a crowded
 * machine 2026-12-22: about 23 ms a tick, so 45 simulated minutes took 63 s.
 */
export const LONG = { timeoutMs: 120_000 }
/** For the 10-hour pilot runs (~36,000 ticks): measured near 120 s on Claude Code 2.1.348. */
export const VERY_LONG = { timeoutMs: 360_000 }

export type ForkResult =
  | { isAnswered: true; text: string; model: string; usage: Usage }
  | { isAnswered: false; reason: 'api-error' | 'empty-reply' | 'aborted'; status?: number | null; error?: string; usage: Usage }
  | { isAnswered: false; reason: 'nothing-to-fork' }
export type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

/** The files that keep a waiting message of a chat, parsed. */
export function kept(w: World, sid = SID): { path: string; phase: string; held: string[]; raw: string[]; owner: string; beat: number }[] {
  return [...w.files].filter(([p]) => p.startsWith(`${HOME}/.claude/cache-clock-held/${sid}`) && p.endsWith('.json')).map(([path, text]) => ({ path, ...JSON.parse(text) }))
}

export type World = {
  clock: MockClock
  files: Map<string, string>
  versions: Map<string, number>
  /** Another chat's line, written to the log just before the mod's next write to it. */
  rival: string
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
  /** How long the person leaves a question open. */
  askDelayMs: number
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
  /** How long the transcript helper takes. */
  scanDelayMs: number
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
  /** How long the app takes to accept the mod's own message (seen live 2026-12-22: 1 to 5 s). */
  submitDelayMs: number
  /** Another mod stops the person's message with this reason. */
  refusePerson: string
  /** The app refuses the mod's own message with this reason. */
  refuseOwnSubmit: string
  /** How long the prompt box takes to accept text. */
  fillDelayMs: number
  /** How many more of the mod's own messages the app refuses before it takes one (0: see refuseOwnSubmit). */
  refuseTimes: number
  /** The prompt box takes nothing (a chat that is not on screen). */
  boxGone: boolean
  /** How many more compactions the connection cuts off, with what the engine says then (measured 2026-12-22). */
  cutCompactions: number
  cutText: string
  /** A cut compaction also ends a turn, with no size to report (seen live 2026-12-22). */
  cutEndsTurn: boolean
  /** The network is down until this time: the mod's connection check gets no answer. */
  downUntil: number
  /** What the check says then: no status for a dropped connection, 403 with invalid_request for a refused network. */
  downStatus: number | null
  downError: string
  /** The chat this process has open; /clear changes it with no session.start. */
  sid: string
  /** The rows of the chat. */
  rows: { role: string; text: string }[]
  /** How long the app takes to hand out the chat's rows. */
  rowsDelayMs: number
  /** Files that cannot be read just now, and how many more times. */
  readFails: Map<string, number>
  /** How many more writes of a kept message the disk refuses. */
  writeFails: number
  /** How long a line in the log takes. */
  logDelayMs: number
  /** The app puts a stopped message of the person in the box itself, next to what is there (seen live 2026-12-23). */
  appPutsBack: boolean
  /** The connection check never settles at all. */
  probeHangs: boolean
  probes: number[]
  statuses: (string | undefined)[]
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
  lastAssistantTs?: string
  lastBoundaryTs?: string
  rows?: { role: string; text: string }[]
  boxGone?: boolean
  scanCrash?: string
  readFails?: Record<string, number>
  writeFails?: number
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
  // Steps of 2 minutes or more tick every 5 seconds (on the 5-second marks from the start) instead of every
  // second, save for their last 5: a tick costs about 23 ms on a crowded machine (2026-12-22), and the 10-hour
  // runs then outlast the test engine's 10-minute limit. Everything the mod times falls on such a mark.
  let isCoarse = false
  const start = o.now ?? T0
  type Every = (x: unknown, e: { ms: number }, next: unknown) => unknown
  const coarseOn = ((event: string, hook: Every) =>
    (on as unknown as (event: string, hook: Every) => unknown)(
      event,
      event !== 'clock.every'
        ? hook
        : (x, e, next) => hook(x, isCoarse && e.ms < COARSE_MS ? { ...e, ms: COARSE_MS - ((raw.now() - start) % COARSE_MS) } : e, next),
    )) as unknown as On
  const raw: MockClock = mock.clock(coarseOn, { now: start })
  // advance() resolves at most 10,000 waits per call; one tick a second plus the 3 s switch
  // poll needs steps of at most 30 minutes.
  const clock: MockClock = {
    now: () => raw.now(),
    set: ms => raw.set(ms),
    settle: () => raw.settle(),
    sleep: ms => raw.sleep(ms),
    advance: async ms => {
      const quick = ms >= 2 * MIN ? ms - COARSE_MS : 0
      isCoarse = quick > 0
      for (let left = quick; left > 0; left -= 30 * MIN) await raw.advance(Math.min(left, 30 * MIN))
      isCoarse = false
      await raw.advance(ms - quick)
    },
  }
  const w: World = {
    clock,
    files: new Map(Object.entries(o.files ?? {})),
    versions: new Map(),
    rival: '',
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
    askDelayMs: 0,
    classifyAnswer: 'starts a new task',
    classified: [],
    tokens: o.tokens ?? 50_000,
    ttl: o.ttl === undefined ? '1h' : o.ttl,
    lastAssistantTs: o.lastAssistantTs ?? null,
    lastBoundaryTs: o.lastBoundaryTs ?? null,
    scans: 0,
    scanError: '',
    scanCrash: o.scanCrash ?? '',
    scanDelayMs: 0,
    jsonlFailures: 0,
    sessionCompact: 'ok',
    compactCommand: 'compacts',
    tokensAfterCompact: 20_000,
    compactDelayMs: 0,
    staleUsage: false,
    tokensAfterReported: 'number',
    compactCommands: [],
    compactions: [],
    submitDelayMs: 0,
    refuseOwnSubmit: '',
    refusePerson: '',
    fillDelayMs: 0,
    refuseTimes: 0,
    boxGone: o.boxGone ?? false,
    cutCompactions: 0,
    cutEndsTurn: false,
    cutText: 'Error during compaction: API Error: Connection dropped (ECONNRESET). The response above may be incomplete.',
    downUntil: 0,
    downStatus: null,
    downError: 'server_error',
    sid: SID,
    rows: o.rows ?? [],
    rowsDelayMs: 0,
    readFails: new Map(Object.entries(o.readFails ?? {})),
    writeFails: o.writeFails ?? 0,
    logDelayMs: 0,
    appPutsBack: false,
    probeHangs: false,
    probes: [],
    statuses: [],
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
  on('fs.read', (_, e) => {
    const fails = w.readFails.get(key(e.path)) ?? 0
    if (fails > 0) {
      w.readFails.set(key(e.path), fails - 1)
      return { deny: 'EBUSY' }
    }
    return (w.files.has(key(e.path)) ? { value: w.files.get(key(e.path))! } : { deny: 'ENOENT' })
  })
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false, version: w.versions.get(key(e.path)) ?? 1 } }) as never)
  on('fs.write', async (_, e) => {
    if (w.writeFails > 0 && /cache-clock-held.*\.json$/.test(e.path) && !w.files.has(key(e.path))) {
      w.writeFails--
      return { deny: 'ENOSPC' }
    }
    if (w.logDelayMs && key(e.path) === LOG) await clock.sleep(w.logDelayMs)
    if (w.rival && key(e.path) === LOG) {
      w.files.set(LOG, `${w.files.get(LOG) ?? ''}${w.rival}\n`)
      w.versions.set(LOG, (w.versions.get(LOG) ?? 1) + 1)
      w.rival = ''
    }
    const p = key(e.path)
    const at = w.files.has(p) ? (w.versions.get(p) ?? 1) : 0
    if (e.ifVersion !== undefined && e.ifVersion !== at) return { value: { isSet: false, version: at } } as never
    w.files.set(p, e.base64 !== undefined ? `base64:${e.base64}` : e.text)
    w.versions.set(p, at + 1)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: at + 1 } } as never
  })
  on('fs.list', (_, e) => {
    const dir = `${key(e.path)}/`
    const at = clock.now()
    return { value: [...w.files.keys()].filter(p => p.startsWith(dir)).map(p => ({ name: p.slice(dir.length), kind: 'file', size: 0, mtimeMs: at, isLink: false })) } as never
  })
  on('fs.remove', (_, e) => {
    w.files.delete(key(e.path))
    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    w.statuses.push(e.text)
    return { value: undefined }
  })
  on('model.complete', async () => {
    w.probes.push(clock.now())
    if (w.probeHangs) await clock.sleep(400 * HOUR)
    const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    return { value: (clock.now() < w.downUntil ? { isAnswered: false, reason: 'api-error', status: w.downStatus, error: w.downError, usage } : { isAnswered: true, text: 'OK', model: 'haiku', usage }) as never }
  })
  on('session.id', () => ({ value: w.sid }))
  on('session.messages', async () => {
    if (w.rowsDelayMs) await clock.sleep(w.rowsDelayMs)
    return { value: w.rows } as never
  })
  on('session.info', () => ({ value: { transcriptPath: 'C:/Users/tester/.claude/projects/p/x.jsonl' } }) as never)
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: w.tokens, window: 1_000_000 }, rateLimits: [] } }) as never)
  on('process.run', async (_, e) => {
    const script = String(e.argv[2] ?? '')
    const done = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (script.endsWith('/bin/transcript_scan.py')) {
      w.scans++
      if (w.scanDelayMs) await clock.sleep(w.scanDelayMs)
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
  on('model.classify', async (_, e) => {
    w.classified.push(e.text)
    if (w.probeHangs) await clock.sleep(400 * HOUR)
    return { value: w.classifyAnswer }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => {
    if (w.askDelayMs > 0) await clock.sleep(w.askDelayMs)
    const q = e.questions[0]!
    w.asks.push({ question: q.question, header: q.header, options: q.options.map(x => x.label) })
    const a = w.answers.shift()
    if (a == null) return { deny: 'The person dismissed the question.' }
    return { result: { questions: e.questions, answers: { [q.question]: a } } } as never
  })
  on('prompt.fill', async (_, e) => {
    if (w.fillDelayMs > 0) await clock.sleep(w.fillDelayMs)
    if (w.boxGone) return { isFilled: false, refusal: 'no_composer' } as never
    w.filled.push(e.text)
    w.box = e.mode === 'append' ? w.box + e.text : e.text
    return { isFilled: true }
  })
  on('prompt.read', () => ({ value: { text: w.box, cursor: 0 } }) as never)
  on('prompt.submit', async (_, e) => {
    if (e.origin.kind === 'plugin') {
      if (w.submitDelayMs > 0) await clock.sleep(w.submitDelayMs)
      if (w.refuseOwnSubmit) return { drop: w.refuseOwnSubmit }
      if (w.refuseTimes > 0) {
        w.refuseTimes--
        return { drop: 'busy' }
      }
    }
    if (e.origin.kind !== 'plugin' && w.refusePerson) return { drop: w.refusePerson }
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
    if (w.cutCompactions > 0) {
      w.cutCompactions--
      throw new Error(w.cutText)
    }
    if (!w.staleUsage) w.tokens = w.tokensAfterCompact
    const tokensAfter = w.tokensAfterReported === 'number' ? w.tokensAfterCompact : w.tokensAfterReported === 'zero' ? 0 : undefined
    return { messages: SUMMARY, tokensBefore: 0, tokensAfter } as never
  })
  on('command.run', { command: 'compact' }, async (_, e) => {
    w.compactCommands.push(e.args)
    if (w.compactDelayMs > 0) await clock.sleep(w.compactDelayMs)
    if (w.compactCommand === 'compacts') {
      try {
        await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never)
      } catch {
        if (w.cutEndsTurn) {
          w.tokens = 0
          await reply($, w)
          await clock.sleep(2_500) // the command's answer comes after the turn
        }
        return { text: w.cutText } // the engine prints the failure as the command's answer
      }
    }
    if (w.compactCommand === 'skip') {
      // a hook skips it: the engine raises the compaction and it comes back skipped
      w.skipManual = true
      await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never).catch(() => undefined)
    }
    return { text: '' }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  on('command.register', (_, e) => ({ value: { command: e.name } }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/', surface: o.surface, isInteractive: true } as never)
  return w
}

/** The person sends a message; when a hook stops it, the app can put its own copy in the box. */
export async function send($: $T, w: World, text: string): Promise<string | undefined> {
  const r = (await $.prompt.submit(typed(text))) as { drop?: string }
  if (r.drop !== undefined && w.appPutsBack) w.box = [w.box, text].filter(t => t !== '').join('\n\n')
  return r.drop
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
