import { atom, read } from 'claude-code'
import type { EngineInterface, ModelForkResult, PromptSubmitInput, PromptSubmitResult, Register, Timer } from 'claude-code'

import type { CacheClockClock, CacheClockHold, CacheClockMode, CacheClockView, CacheClockWarm } from '../types'
import * as L from './logic'

// cache-clock: a live countdown until this chat's prompt cache goes cold, keep warm
// (manual, auto, and a silent 8-hour pilot on 1-hour caches), and compact-first for big
// cold chats. Module variables are the working copy; $.state mirrors them for the band.

type $T = EngineInterface

const CLOCK = { plugin: 'cache-clock', key: 'clock' } as const
const WARM = { plugin: 'cache-clock', key: 'warm' } as const
const VIEW = { plugin: 'cache-clock', key: 'view' } as const

const clockAtom = atom(CLOCK, L.emptyClock())
const warmAtom = atom(WARM, null)
const viewAtom = atom(VIEW, { hidden: false, off: false, demo: false, working: false, hold: null })

const OFF_TEXT = 'cache-clock is switched off for every chat. Turn it on in /mods.'
const SWITCH_POLL_MS = 3_000
const TICK_MS = 1_000
const SCRIPT_TIMEOUT_MS = 20_000

// ---------------------------------------------------------------- working copy

let home = ''
let sid = ''
let clock: CacheClockClock = L.emptyClock()
let warm: CacheClockWarm | null = null
let view: CacheClockView = { hidden: false, off: false, demo: false, working: false, hold: null }
let autowarm = true

let tickTimer: Timer | null = null
let switchTimer: Timer | null = null
let lastTickAt = 0
let tickBusy = false
/** One ping at a time: set before the fork, released only after its result is saved. */
let inFlight = false
/** Tools of the main chat that are open right now. */
let openTools = 0

let lastPersonMsgAt = 0
let lastCompactionAt = 0
let compactionRunning = false
/** Main-chat compactions recorded so far (by the hook or by the mod's own call). */
let compactionsSeen = 0
/** Main-chat compactions that ended in an error. */
let compactionsFailed = 0
/** `ready`: compacted, and a message that arrives now takes the held ones along. `returning`: going back to the person. */
type Stage = 'compacting' | 'ready' | 'sending' | 'returning' | 'over'
/** Messages that wait for a compaction. Each is in exactly one of the three lists until it is in the chat or the box. */
type CompactRun = {
  /** The chat they were written in. */
  sid: string
  /** Not handed over yet, in the order they were sent. */
  items: L.HeldItem[]
  /** Being handed over right now. */
  out: L.HeldItem[]
  /** Handed over, but the app has not confirmed it. */
  unsure: L.HeldItem[]
  stage: Stage
  /** Messages of the person that are on their way through this mod's hook right now. */
  arriving: number
  /** Set by the message that took the held ones along; true once they went in together. */
  joined: Promise<boolean> | null
  /** What the person chose meanwhile. */
  wish: '' | 'send' | 'back'
  /** Ends every wait of the run. */
  stop: () => void
  stopped: Promise<void>
  savedAt: number
  beatAt: number
  /** Its file on disk; '' when there is no home folder. */
  path: string
  /** The file is no longer needed: nothing may write it again. */
  isGone: boolean
  /** The messages as they stand in its file. When another running program takes the file over, these are that one's. */
  saved: L.HeldItem[]
  /** Files from before a restart whose messages this run carries; they go when its own does. */
  older: string[]
  /** The messages went back to the person. */
  isReturned: boolean
  /** The chat whose prompt box they go back to. */
  offerIn: string
  /** They had been handed over when the app closed, so they may have gone in. */
  isDoubt: boolean
  /** Opens when the message before has its place; `saving` counts those that have none yet. */
  gate: Promise<void>
  saving: number
}
let compactRun: CompactRun | null = null
/** Open while it is being decided whether a message is held. */
let deciding: Promise<void> | null = null
/** Kept messages that found no prompt box to go back to. */
let offers: CompactRun[] = []
let offering = false
/** Files that a run of this copy still answers for. */
const busyPaths = new Set<string>()
/** Words handed over that the app has not confirmed, and until when the same again is taken for a repeat (once). */
const unconfirmed = new Map<string, number>()
/** Runs with messages the app has not confirmed. */
let unsureRuns: CompactRun[] = []
/** When to look for kept files again; 0: nothing is left to look for. */
let lookAt = 0
/** How often in a row looking for them went wrong. */
let lookFails = 0
let recovering = false
/** When the main chat's model last answered. */
let lastResponseAt = 0
/** The person has the message back and was told that Enter sends it, or chose to send it now: until the next reply
 * a message goes without a compaction. */
let letThrough = false
let runs = 0
/** This running copy of the mod, as the owner of the files it keeps. */
const me = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
type Waiter = { resolve: (outcome: string) => void }
let waiter: Waiter | null = null

// ---------------------------------------------------------------- plumbing

async function nowOf($: $T): Promise<number> {
  try {
    return await $.clock.now()
  } catch {
    return Date.now()
  }
}

/**
 * A time limit that can be cancelled. Not `$.clock.sleep`, which on its own spends the hook's 10 seconds; past them the
 * app goes on without the hook. (Next to a call that is still running it costs nothing: measured 2026-12-23.)
 */
function after($: $T, ms: number): { done: Promise<void>; cancel: () => void } {
  let timer: Timer | null = null
  const done = new Promise<void>(resolve => {
    timer = $.clock.after(ms, () => resolve())
  })
  return { done, cancel: () => (timer as Timer | null)?.cancel() }
}

async function resolveHome($: $T): Promise<string> {
  if (home) return home
  home = L.homeFromRoot($.plugin.root)
  if (!home) {
    let v: string | undefined
    try {
      v = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
    } catch {
      v = undefined
    }
    if (v) home = v.replace(/\\/g, '/').replace(/\/+$/, '')
  }
  return home
}

async function readShared($: $T, path: string): Promise<{ version: number; text: string }> {
  if (!(await $.fs.exists(path))) return { version: 0, text: '' }
  const { version } = await $.fs.stat(path) // before the text: a change in between is then noticed
  if (version === undefined) throw new Error('no file version')
  return { version, text: String(await $.fs.read(path)) }
}

let logChain: Promise<void> = Promise.resolve()

/** One line in ~/.claude/mods-logs/cache-clock.log (last 200 kept). Never throws. */
function log($: $T, text: string): Promise<void> {
  logChain = logChain.then(async () => {
    try {
      const h = await resolveHome($)
      if (!h) return
      const path = `${h}/.claude/mods-logs/cache-clock.log`
      const line = L.logLine(await nowOf($), sid, text)
      await L.changeShared(
        {
          read: () => readShared($, path),
          write: async (all, ifVersion) => (await $.fs.write(path, all, { ifVersion })).isSet,
          sleep: ms => after($, ms).done,
        },
        old => L.appendCapped(old, line),
      )
    } catch {
      // logging never breaks anything
    }
  })
  return logChain
}

async function py($: $T, script: string, args: readonly string[], stdin?: string): Promise<string> {
  const argv = ['python', '-I', `${$.plugin.root.replace(/\\/g, '/')}/bin/${script}`, ...args]
  const r = await $.process.run(argv, stdin === undefined ? { timeoutMs: SCRIPT_TIMEOUT_MS } : { stdin, timeoutMs: SCRIPT_TIMEOUT_MS })
  if (r.exitCode !== 0) throw new Error(`${script} exited ${r.exitCode}: ${L.collapse(r.stderr || r.stdout).slice(0, 160)}`)
  return r.stdout
}

let jsonlChain: Promise<void> = Promise.resolve()

/** Appends one pilot event to ~/.claude/mods-logs/cache-clock-warm.jsonl (append mode). */
function pilotLog($: $T, ev: L.PilotEvent): Promise<void> {
  jsonlChain = jsonlChain.then(async () => {
    try {
      const h = await resolveHome($)
      if (!h) return
      const file = `${h}/.claude/mods-logs/cache-clock-warm.jsonl`
      const line = `${JSON.stringify(ev)}\n`
      try {
        await py($, 'jsonl_append.py', [file], line)
      } catch {
        await py($, 'jsonl_append.py', [file], line) // one retry: a busy machine can time out python's start
      }
    } catch (err) {
      await log($, `pilot log write failed: ${L.errText(err)}`)
    }
  })
  return jsonlChain
}

async function transcriptPath($: $T): Promise<string> {
  try {
    return (await $.session.info()).transcriptPath || ''
  } catch {
    return ''
  }
}

/**
 * A new chat has no transcript file until its first message is written: not a failure. Only the
 * helper's OWN report of a missing transcript counts (its JSON error, which parseScan throws as
 * "FileNotFoundError: ..."); a missing helper script or python fails the process and stays logged.
 */
const NOT_WRITTEN_YET = /^FileNotFoundError:/

/** The transcript's tail, read by the helper; null when it cannot be read (logged, unless it is not written yet). */
async function scanTranscript($: $T): Promise<L.Scan | null> {
  try {
    const path = await transcriptPath($)
    if (!path) throw new Error('no transcript file')
    return L.parseScan(await py($, 'transcript_scan.py', [path]))
  } catch (err) {
    const text = L.errText(err)
    if (NOT_WRITTEN_YET.test(text)) return null
    await log($, `transcript read failed: ${text}`)
    throw err
  }
}

async function liveTokens($: $T): Promise<number | null> {
  try {
    const t = (await $.session.usage()).context.tokens
    return typeof t === 'number' && Number.isFinite(t) ? t : null
  } catch {
    return null
  }
}

/** Finds the cache length from the transcript; a failure is logged, never fatal. */
async function detectTtl($: $T): Promise<L.Scan | null> {
  let scan: L.Scan | null
  try {
    scan = await scanTranscript($)
  } catch {
    await log($, 'ttl detection failed (transcript unreadable)')
    return null
  }
  if (!scan) return null
  if (scan.ttlMs !== null) {
    clock = { ...clock, detectedTtlMs: scan.ttlMs }
    if (!view.demo) clock = { ...clock, ttlMs: scan.ttlMs, ttlSource: 'detected' }
  }
  return scan
}

async function publish($: $T, which: { clock?: boolean; warm?: boolean; view?: boolean } = { clock: true, warm: true, view: true }): Promise<void> {
  try {
    if (which.clock) await $.state.set(CLOCK, clock)
    if (which.warm) await $.state.set(WARM, warm)
    if (which.view) await $.state.set(VIEW, view)
  } catch {
    // a refused write only costs a redraw
  }
}

function toast($: $T, text: string, timeoutMs?: number): void {
  try {
    $.ui.toast(text, timeoutMs ? { timeoutMs } : undefined)
  } catch {
    // nothing to draw on
  }
}

// ---------------------------------------------------------------- switches

async function switchesPath($: $T): Promise<string> {
  const h = await resolveHome($)
  return h ? `${h}/.claude/mods/switches.json` : ''
}

/** Re-reads switches.json; missing = defaults, broken = keep what we had. */
async function refreshSwitches($: $T): Promise<void> {
  let next: L.Switches = L.NO_SWITCHES
  try {
    const path = await switchesPath($)
    if (path && (await $.fs.exists(path))) next = L.parseSwitches(String(await $.fs.read(path)))
  } catch {
    return
  }
  autowarm = next.autowarm
  if (next.off) wishFor($, 'back') // switched off: nothing of the person's stays with the mod
  if (next.off !== view.off || next.hidden !== view.hidden) {
    view = { ...view, off: next.off, hidden: next.hidden }
    await publish($, { view: true })
  }
}

async function writeSwitch($: $T, key: string, value: unknown): Promise<string | null> {
  try {
    const path = await switchesPath($)
    if (!path) return 'no home folder to write the switches file into'
    const old = (await $.fs.exists(path)) ? String(await $.fs.read(path)) : null
    const text = L.setSwitchKey(old, key, value)
    if (text === null) return 'the switches file is not valid JSON, so it was left as it is'
    await $.fs.write(path, text)
    return null
  } catch (err) {
    return L.errText(err)
  }
}

async function setHidden($: $T, hidden: boolean): Promise<string | null> {
  const err = await writeSwitch($, 'cache-clock:hidden', hidden ? true : undefined)
  if (err) return err
  view = { ...view, hidden }
  await publish($, { view: true })
  return null
}

// ---------------------------------------------------------------- keep warm

const EXPLAIN: Record<'manual' | 'auto', string> = {
  manual:
    'Keep warm is on: a small ping goes out 45 s before the cache would go cold. It stops when you send a message, after 2 hours, after 30 pings, if the computer sleeps, after 3 failed pings in a row, at 300k tokens, or when the chat is compacted. /keepwarm off stops it.',
  auto:
    'Auto keep warm is on: a small ping goes out each time the cache is 50 minutes old, and your messages do not stop it. It stops 3 hours after your last message, when two pings in a row find the chat unchanged with no message from you, if the computer sleeps, after 3 failed pings in a row, at 300k tokens, or when the chat is compacted. /keepwarm off stops it.',
}

async function stopWarm($: $T, why: string, o: { byPerson: boolean; restart?: string }): Promise<void> {
  const w = warm
  if (!w) return
  warm = null
  const now = await nowOf($)
  if (w.mode === 'pilot') {
    await pilotLog($, L.evStop(sid, now, w.pings, why))
  } else {
    await log($, `keep warm off (${w.mode}, ${L.ttlLabel(clock.ttlMs, clock.ttlSource)}, ${L.kTokens(clock.tokens)} tokens, ${w.pings} pings): ${why}`)
    if (!o.byPerson) toast($, `${L.modeName(w.mode)} stopped: ${why}. ${o.restart ?? ''}`.trim(), 8_000)
  }
  await publish($, { warm: true })
}

async function startWarm($: $T, mode: CacheClockMode): Promise<{ ok: boolean; text: string }> {
  const now = await nowOf($)
  const refusal = L.startRefusal(mode, clock, now)
  if (refusal) return { ok: false, text: refusal }
  if (mode !== 'pilot' && view.hidden) {
    const err = await setHidden($, false)
    if (err) return { ok: false, text: `The clock is hidden and could not be shown (${err}), so keep warm did not start.` }
  }
  if (warm) await stopWarm($, warm.mode === 'pilot' ? 'replaced by your own keep-warm choice' : `switched to ${L.modeName(mode)}`, { byPerson: true })
  warm = L.newWarm(mode, now, lastPersonMsgAt, clock.realReplyEnd)
  if (mode === 'pilot') await pilotLog($, L.evStart(sid, now, clock.tokens))
  else await log($, `keep warm on (${mode}, ${L.ttlLabel(clock.ttlMs, clock.ttlSource)}, ${L.kTokens(clock.tokens)} tokens)`)
  await publish($, { warm: true })
  return { ok: true, text: mode === 'pilot' ? '' : EXPLAIN[mode] }
}

/** Whether the 1-second tick has work: a keep warm runs, or the band shows a countdown. */
function needsTick(): boolean {
  return warm !== null || (!view.off && !view.hidden && clock.lastReplyEnd > 0)
}

/**
 * The 1-second tick, started once at session start. With nothing to do (switched off,
 * hidden, no reply yet, no keep warm) it only notes the time, so a stalled tick (sleep)
 * is seen; the first tick after a load has no previous time and never counts.
 */
async function tick($: $T): Promise<void> {
  if (tickBusy) return
  tickBusy = true
  try {
    const now = await nowOf($)
    const prev = lastTickAt
    lastTickAt = now
    if (compactRun && now - compactRun.beatAt >= L.BEAT_MS) void saveHeld($, compactRun)
    if (view.hold) {
      view = { ...view, hold: { ...view.hold, now } }
      await publish($, { view: true })
    }
    if (!needsTick()) return
    if (warm) {
      const action = L.decideTick({ now, lastTickAt: prev, off: view.off, hidden: view.hidden, autowarm, warm, clock, working: view.working, inTool: openTools > 0, inFlight })
      if (action.kind === 'stop') await stopWarm($, action.reason.why, { byPerson: false, restart: action.reason.restart })
      else if (action.kind === 'ping') startPing($, now)
    }
    if (!view.off && !view.hidden && clock.lastReplyEnd > 0) {
      const cold = L.isCold(clock, now)
      // Warm: every second. Cold: once as it turns cold, then once a minute.
      if (!cold || clock.now < L.expiresAt(clock) || now - clock.now >= L.MIN || warm) {
        clock = { ...clock, now }
        await publish($, { clock: true })
      }
    }
  } catch {
    // a tick never throws
  } finally {
    tickBusy = false
  }
}

/** Sets the in-flight flag synchronously, then runs the ping on its own. */
function startPing($: $T, startAt: number): void {
  if (inFlight || !warm) return
  inFlight = true
  warm = { ...warm, sending: true }
  void publish($, { warm: true })
  void runPing($, startAt, warm.mode, warm.startedAt)
}

/** A ping's outcome. An answer after the 2-minute limit goes to `onLate`: it kept the cache warm all the same. */
async function forkOutcome($: $T, onLate: (o: L.PingOutcome) => void): Promise<L.PingOutcome> {
  let timer: Timer | null = null
  const timeout = new Promise<'timeout'>(resolve => {
    timer = $.clock.after(L.PING_TIMEOUT_MS, () => resolve('timeout'))
  })
  try {
    const answer = $.model.fork({ prompt: L.PING_PROMPT }).then(forkResult)
    const r = await Promise.race([answer, timeout])
    if (r === 'timeout') {
      answer.then(onLate, () => undefined)
      return { kind: 'failed', error: 'no answer within 2 minutes' }
    }
    return r
  } catch (err) {
    return { kind: 'failed', error: L.errText(err) }
  } finally {
    ;(timer as Timer | null)?.cancel()
  }
}

function forkResult(r: ModelForkResult): L.PingOutcome {
  const usage = (u: { cache_read_input_tokens: number; cache_creation_input_tokens: number; input_tokens: number; output_tokens: number }) => ({
    read: u.cache_read_input_tokens || 0,
    write: u.cache_creation_input_tokens || 0,
    input: u.input_tokens || 0,
    out: u.output_tokens || 0,
  })
  if (r.isAnswered) return { kind: 'ok', usage: usage(r.usage) }
  if (r.reason === 'nothing-to-fork') return { kind: 'nothing-to-fork' }
  if (r.reason === 'empty-reply') return { kind: 'ok', usage: usage(r.usage) }
  return { kind: 'failed', error: r.reason === 'api-error' ? L.apiError(r.status, r.error) : r.reason }
}

async function lateAnswer($: $T, outcome: L.PingOutcome, startAt: number, startedAt: number): Promise<void> {
  try {
    if (!warm || warm.startedAt !== startedAt) return
    const applied = L.applyLatePing(warm, clock, outcome, startAt)
    if (!applied) {
      if (outcome.kind === 'ok') await log($, `a ping given up after 2 minutes answered late; a newer one had gone out (read ${L.kTokens(outcome.usage.read)})`)
      return
    }
    warm = applied.warm
    clock = { ...clock, lastReplyEnd: applied.lastReplyEnd }
    const p = applied.ping
    if (warm.mode === 'pilot') await pilotLog($, L.evPing(sid, await nowOf($), p, clock.tokens, clock.realReplyEnd))
    await log($, `ping ${p.n} (${warm.mode}) answered after the 2-minute limit: read ${L.kTokens(p.read)}, write ${L.kTokens(p.write)}; no retry needed`)
    await publish($, { clock: true, warm: true })
    if (applied.stop) await stopWarm($, applied.stop.why, { byPerson: false, restart: applied.stop.restart })
  } catch {
    // never let a ping throw
  }
}

async function runPing($: $T, startAt: number, mode: CacheClockMode, startedAt: number): Promise<void> {
  try {
    const outcome = await forkOutcome($, o => void lateAnswer($, o, startAt, startedAt))
    const answeredAt = await nowOf($)
    // A run stopped or replaced while the ping was out keeps nothing of it.
    if (!warm || warm.mode !== mode || warm.startedAt !== startedAt) return
    const applied = L.applyPing(warm, clock, outcome, startAt, answeredAt)
    warm = applied.warm
    clock = { ...clock, lastReplyEnd: applied.lastReplyEnd }
    const now = await nowOf($)
    if (mode === 'pilot') {
      await pilotLog($, L.evPing(sid, now, applied.ping, clock.tokens, clock.realReplyEnd))
    } else {
      const p = applied.ping
      await log($, `ping ${p.n} (${mode}): read ${L.kTokens(p.read)}, write ${L.kTokens(p.write)}${p.error ? `, error: ${p.error}` : ''}`)
    }
    await publish($, { clock: true, warm: true })
    if (applied.stop) await stopWarm($, applied.stop.why, { byPerson: false, restart: applied.stop.restart })
  } catch {
    // never let a ping throw out of its timer
  } finally {
    if (warm?.sending) warm = { ...warm, sending: false }
    inFlight = false
  }
}

// ---------------------------------------------------------------- replies

async function afterReply($: $T): Promise<void> {
  const now = await nowOf($)
  const prevReal = clock.realReplyEnd
  letThrough = false
  view = { ...view, working: false }
  clock = { ...clock, lastReplyEnd: now, realReplyEnd: now, now }
  const live = await liveTokens($)
  if (live !== null) clock = { ...clock, tokens: live }
  await detectTtl($)
  await publish($)
  if (view.off) return
  if (warm?.mode === 'pilot') {
    if (warm.pings > 0) await pilotLog($, L.evWake(sid, now, warm.pings, warm.lastPingAt, prevReal, clock.tokens))
    warm = { ...warm, pilotSince: now, pings: 0, failures: 0, retryAt: 0 }
    await publish($, { warm: true })
  } else if (!warm && autowarm && clock.detectedTtlMs === L.TTL_1H && clock.tokens < L.SIZE_CAP) {
    await startWarm($, 'pilot')
  }
}

async function personMessage($: $T): Promise<void> {
  const now = await nowOf($)
  lastPersonMsgAt = now
  if (warm?.mode === 'manual') {
    await stopWarm($, 'you sent a message', { byPerson: false, restart: 'Press "Keep warm" or type /keepwarm to start it again.' })
  } else if (warm?.mode === 'auto') {
    warm = { ...warm, lastPersonMsgAt: now, msgSincePing: true }
    await publish($, { warm: true })
  }
}

// ---------------------------------------------------------------- compaction

function settle(outcome: string): void {
  const w = waiter
  waiter = null
  w?.resolve(outcome)
}

async function onCompacted($: $T, tokensAfter: number | undefined): Promise<void> {
  compactionsSeen++
  const now = await nowOf($)
  lastCompactionAt = now
  // The compaction's own figure first: right after /compact the app's usage can still report the
  // size from before it (seen live 2026-12-18: "new size 350k" for a chat that compacted to 31k).
  const after = typeof tokensAfter === 'number' && tokensAfter > 0 ? tokensAfter : undefined
  const live = after === undefined ? await liveTokens($) : null
  clock = { ...clock, tokens: after ?? live ?? clock.tokens }
  await publish($, { clock: true })
  await log($, `chat compacted (new size ${L.kTokens(clock.tokens)})`)
  if (warm) await stopWarm($, 'the chat was compacted, so its old cache is gone', { byPerson: false, restart: 'It can start again after the next reply.' })
}

async function coldState($: $T, now: number): Promise<L.ColdState> {
  let last = clock.lastReplyEnd
  let ttl = clock.ttlMs
  if (!last || clock.detectedTtlMs === null) {
    const scan = await detectTtl($)
    if (!last) last = scan?.lastAssistantMs ?? 0
    ttl = clock.ttlMs
  }
  const live = await liveTokens($)
  const tokens = live ?? clock.tokens
  // The 60-second demo clock is a picture, not the cache's real length.
  if (clock.ttlSource === 'demo') ttl = clock.detectedTtlMs ?? L.TTL_5M
  const cold = last > 0 && now - last >= ttl
  return { cold, ageMs: cold ? now - (last + ttl) : 0, tokens }
}

/** The live-test file: armed (future `until`) counts once, then is disarmed. */
async function autotestArmed($: $T, now: number): Promise<boolean> {
  try {
    const h = await resolveHome($)
    if (!h || !sid) return false
    const path = `${h}/.claude/mods-logs/cache-clock-autotest-${sid}.json`
    if (!(await $.fs.exists(path))) return false
    const until = L.parseAutotest(String(await $.fs.read(path)))
    if (until === null || until <= now) return false
    await $.fs.write(path, '{"until":0}\n')
    await log($, 'autotest file armed: this message counts as cold 200k+')
    return true
  } catch {
    return false
  }
}

/** Saves the submission's attachments; [] when none; null (logged) when any cannot be kept. */
async function holdAttachments($: $T, e: PromptSubmitInput): Promise<string[] | null> {
  const items = e.attachments ?? []
  if (!items.length) return []
  const h = await resolveHome($)
  const dir = `${h}/.claude/cache-clock-held`
  const now = await nowOf($)
  try {
    for (const f of await $.fs.list(dir)) {
      if (f.kind === 'file' && now - f.mtimeMs > (f.name.endsWith('.json') ? L.HELD_TEXT_MAX_AGE_MS : L.HELD_MAX_AGE_MS)) await $.fs.remove(`${dir}/${f.name}`).catch(() => undefined)
    }
  } catch {
    // pruning never blocks
  }
  try {
    if (!h) throw new Error('no home folder')
    const paths = await L.saveAttachments(
      {
        read: (id, offset) => $.prompt.media(offset === undefined ? { id } : { id, offset }),
        write: (path, base64) => $.fs.write(path, { base64 }),
      },
      items,
      dir,
      sid,
      now,
    )
    await log($, `attachments saved: ${paths.join(', ')}`)
    return paths
  } catch (err) {
    await log($, `attachments could not be saved, message sent as is with its attachments, no compaction: ${L.errText(err)}`)
    return null
  }
}

async function viaCommand($: $T, instructions: string, before: number): Promise<string> {
  let mine: Waiter = { resolve: () => undefined }
  const done = new Promise<string>(resolve => {
    mine = { resolve }
  })
  waiter = mine
  // An earlier try's late answer must not end this one.
  const settle = (outcome: string) => {
    if (waiter !== mine) return
    waiter = null
    mine.resolve(outcome)
  }
  const began = await nowOf($)
  let answered = false
  const failedBefore = compactionsFailed
  const poll = $.clock.every(2_000, () => {
    void (async () => {
      const t = await liveTokens($)
      // A failed compaction leaves a turn that reports no size: that is not a smaller chat.
      if (compactionsFailed === failedBefore && t !== null && before > 0 && t < before * L.SHRINK_RATIO) return settle('shrunk')
      const waited = (await nowOf($)) - began
      // While the command or the compaction is visibly running there is something to wait for.
      if (waited >= L.COMPACT_MAX_MS || (waited >= L.COMPACT_WAIT_MS && answered && !compactionRunning)) settle('timeout')
    })()
  })
  $.command.run({ command: 'compact', args: instructions }).then(
    r => {
      answered = true
      const text = String((r as { text?: unknown } | undefined)?.text ?? '')
      if (L.commandFailed(text)) settle(L.collapse(text).slice(0, 300))
    },
    err => {
      // The call can end before the compaction does; while one is running, that decides.
      answered = true
      const why = `the /compact command failed: ${L.errText(err)}`
      $.clock.after(L.COMMAND_SAYS_MS, () => {
        if (!compactionRunning) settle(why)
      })
    },
  )
  const outcome = await done
  poll.cancel()
  return outcome
}

// ---------------------------------------------------------------- the held messages, kept on disk

let heldChain: Promise<void> = Promise.resolve()

async function heldDir($: $T): Promise<string> {
  const h = await resolveHome($)
  return h ? `${h}/.claude/cache-clock-held` : ''
}

/** Never a name that was used before, also not by the program that ran before this one. */
function heldPath(dir: string, chat: string, savedAt: number): string {
  return dir && chat ? `${dir}/${chat}-${savedAt}-${me}-${++runs}.json` : ''
}

/** A run of its own file each: a message still kept from before must not be written over. */
async function newRun($: $T, items: L.HeldItem[], savedAt: number, chat = sid): Promise<CompactRun> {
  const dir = await heldDir($)
  let stop: () => void = () => undefined
  const stopped = new Promise<void>(resolve => {
    stop = resolve
  })
  const path = heldPath(dir, chat, savedAt)
  busyPaths.add(path)
  return {
    sid: chat,
    items,
    out: [],
    unsure: [],
    stage: 'compacting',
    arriving: 0,
    joined: null,
    wish: '',
    stop,
    stopped,
    savedAt,
    beatAt: savedAt,
    path,
    isGone: false,
    saved: [],
    older: [],
    isReturned: false,
    offerIn: chat,
    isDoubt: false,
    gate: Promise.resolve(),
    saving: 0,
  }
}

const allOf = (run: CompactRun): L.HeldItem[] => [...run.unsure, ...run.out, ...run.items]

/** Keeps the run's messages on disk, so a closed app or a restarted mod can still send them. */
function saveHeld($: $T, run: CompactRun): Promise<void> {
  heldChain = heldChain.then(async () => {
    try {
      for (let i = 0; i < 5; i++) {
        if (!run.path || run.isGone || !allOf(run).length) return
        const { version, text } = await readShared($, run.path)
        const now = await nowOf($)
        // A file only changes hands after its owner stood still for a while; the other one removes it when it is done.
        const isOthers = version ? (L.parseHeld(text)?.owner ?? me) !== me : now - run.beatAt >= L.BEAT_STALE_MS
        if (run.saved.length && isOthers) {
          await loseSaved($, run)
          continue
        }
        const items = allOf(run)
        const phase = run.unsure.length || run.out.length ? 'sending' : run.isReturned ? 'offer' : 'waiting'
        const json = L.heldJson({ savedAt: run.savedAt, phase, items, owner: me, beat: now, isDoubt: run.isDoubt })
        if (!(await $.fs.write(run.path, json, { ifVersion: version })).isSet) continue // changed since it was read
        run.beatAt = now
        run.saved = items
        for (const path of run.older.splice(0)) {
          busyPaths.delete(path)
          void removeFile($, path)
        }
        return
      }
      await log($, 'held message could not be kept on disk: its file keeps changing')
    } catch (err) {
      await log($, `held message could not be kept on disk: ${L.errText(err)}`)
    }
  })
  return heldChain
}

/** Another running program has the saved messages now. What was typed here since is still this one's, in a new file. */
async function loseSaved($: $T, run: CompactRun): Promise<void> {
  await log($, 'another running program has taken the held message over')
  const path = heldPath(await heldDir($), run.sid, run.savedAt)
  const rest = (items: L.HeldItem[]) => items.filter(i => !run.saved.includes(i))
  run.items = rest(run.items)
  run.out = rest(run.out)
  run.unsure = rest(run.unsure)
  run.saved = []
  busyPaths.delete(run.path)
  busyPaths.add(path)
  run.path = path
  // Nothing of its own left to wait for: later messages take the ordinary way.
  if (!allOf(run).length && run.stage === 'compacting') endRun($, run)
}

function removeFile($: $T, path: string): Promise<void> {
  heldChain = heldChain.then(async () => {
    try {
      if (path && (await $.fs.exists(path))) await $.fs.remove(path)
    } catch {
      // an old file is pruned later
    }
  })
  return heldChain
}

/** The run's messages are all where they belong. `isAnyones`: this program put them in the box, so no other one should. */
function dropHeld($: $T, run: CompactRun, isAnyones = false): Promise<void> {
  run.isGone = true
  busyPaths.delete(run.path)
  for (const path of run.older.splice(0)) void removeFile($, path)
  heldChain = heldChain.then(async () => {
    try {
      if (!run.path) return
      const { version, text } = await readShared($, run.path)
      if (version && (isAnyones || (L.parseHeld(text)?.owner ?? me) === me)) await $.fs.remove(run.path)
    } catch {
      // an old file is pruned later
    }
  })
  return heldChain
}

/** Removes the file, or keeps it for the messages the app has not confirmed yet. */
function settleFile($: $T, run: CompactRun): Promise<void> {
  return run.items.length || run.out.length || run.unsure.length ? saveHeld($, run) : dropHeld($, run)
}

/** Ends a run in one step, so that no message can still be added to it. */
function endRun($: $T, run: CompactRun): void {
  run.stage = 'over'
  run.stop()
  if (compactRun !== run) return
  compactRun = null
  void showHold($, null)
}

/** The lines above the prompt that say what a held message is waiting for. */
async function showHold($: $T, phase: CacheClockHold['phase'] | null): Promise<void> {
  const run = compactRun
  const now = await nowOf($)
  const all = run ? [...run.out, ...run.items] : []
  const text = L.collapse(all[0]?.raw ?? '')
  const hold = phase && run && all.length ? { phase, since: run.savedAt, now, text: text.length > 90 ? `${text.slice(0, 89)}…` : text, count: all.length } : null
  view = { ...view, hold }
  await publish($, { view: true })
}

/** What the person asked for with a button, or by switching the mod off, while a message waits. */
function wishFor($: $T, wish: 'send' | 'back'): void {
  const run = compactRun
  if (!run || run.wish || run.stage !== 'compacting') return
  run.wish = wish
  letThrough = true
  run.stop()
  settle(`the person chose "${wish}"`)
  void log($, `kept message: the person chose "${wish}"`)
}

// ---------------------------------------------------------------- one process, more than one chat

const OTHER_CHAT = 'You opened another chat while your message was waiting.'
const BACK_IN_BOX = 'cache-clock: another chat was opened; your message is back in the prompt box.'

/**
 * /clear, /resume and the like swap the chat under a running mod, and /clear raises no session.start for it. A held
 * message must not follow into the other chat, so the id is read again before every step that touches the chat.
 */
async function sameChat($: $T): Promise<void> {
  let id: string
  try {
    id = await $.session.id()
  } catch {
    return // no answer says nothing about the chat
  }
  if (!id || id === sid || !sid) return
  await switchChat($, id)
}

async function switchChat($: $T, id: string): Promise<void> {
  const run = compactRun
  if (warm) await stopWarm($, 'another chat was opened', { byPerson: true })
  await log($, `another chat was opened (${id.slice(0, 8)})`)
  if (id === sid) return // two callers at once
  sid = id
  resetChat($)
  clock = L.emptyClock()
  view = { ...view, demo: false, working: false, hold: null }
  await publish($)
  // What had been handed over already is the app's; the rest is the person's again.
  if (run && run.stage !== 'over' && run.items.length) await putBack($, run, OTHER_CHAT)
  else if (run) endRun($, run)
  if (!view.off) await detectTtl($)
  await publish($)
  void recoverHeld($) // reading a long chat takes time, and whoever asked for the chat's id waits here
}

/** Forgets what belonged to the chat before. */
function resetChat($: $T): void {
  settle('another chat was opened')
  compactionRunning = false
  compactRun = null
  deciding = null
  openTools = 0
  lastCompactionAt = 0
  lastPersonMsgAt = 0
  for (const o of offers) busyPaths.delete(o.path) // offered again when their chat is back
  offers = offers.filter(o => !o.saved.length)
  for (const o of offers) o.offerIn = sid // nowhere on disk: this is the only copy
  unconfirmed.clear()
  letThrough = false
  lookAt = 0
  lookFails = 0
  lastResponseAt = 0
  $.ui.status(undefined)
}

/** Whether the run still stands, in the chat it began in, and is not being given back. */
async function stands($: $T, run: CompactRun): Promise<boolean> {
  await sameChat($)
  return run.stage !== 'over' && run.stage !== 'returning' && run.sid === sid
}

// ---------------------------------------------------------------- handing messages over

/**
 * The compaction is done. The app now lets go of a message typed meanwhile, so wait a moment for it: the two
 * then go in as one, in order, with nothing refused. True when that happened.
 */
async function joinedLate($: $T, run: CompactRun): Promise<boolean> {
  run.stage = 'ready'
  try {
    const began = await nowOf($)
    while (!run.joined) {
      const waited = (await nowOf($)) - began
      if ((run.stage as Stage) !== 'ready') return false
      if (!run.joined && (waited >= L.JOIN_MAX_MS || (waited >= L.JOIN_WAIT_MS && run.arriving === 0))) {
        // In the same breath as the check: a message a moment later must not take the text along as well.
        run.stage = 'sending'
        return false
      }
      await $.clock.sleep(250)
    }
    // The app may never confirm (see handOver); the message is in its hands by then.
    const limit = after($, L.SEND_CONFIRM_MS)
    const ok = await Promise.race([run.joined, limit.done.then(() => true)])
    limit.cancel()
    return ok
  } catch {
    return run.joined !== null // no clock any more: the wait is over
  } finally {
    if ((run.stage as Stage) === 'ready') run.stage = 'sending'
  }
}

/** The person's message takes the held text along: one message, theirs last, with its own attachments. */
async function join($: $T, run: CompactRun, s: Submission): Promise<PromptSubmitResult> {
  const { e, pass } = s
  let done: (ok: boolean) => void = () => undefined
  run.joined = new Promise(resolve => {
    done = resolve
  })
  run.out = run.items.splice(0)
  let ok = false
  try {
    await countSeen($, run.out)
    await saveHeld($, run)
    await sameChat($)
    if (run.sid !== sid) {
      const batch = run.out.splice(0)
      if (s.chat !== sid && !s.isGivenUp()) {
        const own = await keptItem($, e)
        if (!s.isGivenUp()) batch.push(own)
      }
      await giveBack($, batch, run, OTHER_CHAT)
      if (s.chat === sid || s.isGivenUp()) return pass()
      onceSoon($, batch)
      return { drop: BACK_IN_BOX }
    }
    const r = await pass({ ...e, text: [...run.out.map(L.heldText), e.text].join('\n\n') })
    ok = r.drop === undefined
    return r
  } finally {
    const batch = run.out
    run.out = []
    if (ok) {
      void log($, `held message sent together with one typed meanwhile (${batch.length + 1} messages)`)
      void clearBox($, batch.map(i => i.raw))
    } else if ((run.stage as Stage) !== 'over') run.items.unshift(...batch)
    else void giveBack($, batch, run, 'cache-clock could not send your message.')
    done(ok)
    if ((run.stage as Stage) === 'over') void settleFile($, run)
  }
}

/** Empties the prompt box when it still shows a message the mod has just sent. */
async function clearBox($: $T, texts: readonly string[]): Promise<void> {
  try {
    const rest = L.boxWithout((await $.prompt.read()).text, texts)
    if (rest !== null) await $.prompt.fill({ text: rest, mode: 'replace' })
  } catch {
    // nothing to clear
  }
}

/** The app puts a stopped message back in the box itself, so the mod's copy can stand next to it: one is enough. */
async function onceInBox($: $T, items: readonly L.HeldItem[]): Promise<void> {
  try {
    const once = L.boxOnce((await $.prompt.read()).text, items)
    if (once !== null) await $.prompt.fill({ text: once, mode: 'replace' })
  } catch {
    // it stays as it is
  }
}

/** The app's own copy comes a moment after the hook has answered. */
function onceSoon($: $T, items: readonly L.HeldItem[]): void {
  $.clock.after(2_500, () => void onceInBox($, items))
}

/** Puts the texts in the box, above whatever the person has typed there. False when there is no box to fill. */
async function fillBox($: $T, texts: () => string[], known: () => string[]): Promise<boolean> {
  let draft: string
  try {
    const box = (await $.prompt.read()).text.trim()
    draft = L.boxWithout(box, known()) ?? box
  } catch {
    draft = ''
  }
  let filled: boolean
  let n: number
  do {
    n = texts().length
    try {
      filled = (await $.prompt.fill({ text: [...texts(), ...(draft ? [draft] : [])].join('\n\n'), mode: 'replace' })).isFilled
    } catch {
      filled = false
    }
  } while (texts().length !== n)
  return filled
}

/**
 * Gives every held message back to the person: in the box, with any that arrives while it does so. A chat that is
 * not on screen has no box to fill: then the messages stay on disk, are tried again, and the mod says so.
 */
async function putBack($: $T, run: CompactRun, why: string, isLast = false): Promise<void> {
  if (run.out.length || run.unsure.length) {
    // Those are in the app's hands already. They stay behind in the old file, which says so, and only the rest goes back.
    const items = run.items.splice(0)
    letThrough = true
    endRun($, run)
    await putBack($, await newRun($, items, run.savedAt + 1, run.sid), why, isLast)
    await settleFile($, run)
    return
  }
  run.stage = 'returning'
  run.isReturned = true
  run.stop()
  letThrough = true
  await saveHeld($, run) // also finds out whether another program has taken them over
  if (!run.items.length) {
    endRun($, run)
    return settleFile($, run)
  }
  if (await fillBox($, () => run.items.map(L.boxText), () => run.items.flatMap(i => [L.boxText(i), L.heldText(i), i.raw]))) {
    endRun($, run) // before any wait: a message a moment later is an ordinary one
    run.items = []
    await settleFile($, run)
    toast($, `${why} Your message was NOT sent. It is back in the prompt box: press Enter to send it.`, 15_000)
    return
  }
  const kept = saveHeld($, run) // while it still counts as "returning"
  run.offerIn = sid
  if (!isLast) offers.push(run)
  await kept
  endRun($, run)
  await log($, `the prompt box did not take the message; kept in ${run.path}`)
  if (isLast) return toast($, `${why} Your message was NOT sent. Its text is kept in ${run.path}.`, 30_000)
  toast($, `${why} Your message was NOT sent. It is kept, and is offered to you again as soon as this chat shows its prompt box.`, 15_000)
}

/** Gives messages of a run back that has ended already. */
async function giveBack($: $T, items: L.HeldItem[], from: { savedAt: number; sid: string }, why: string): Promise<void> {
  if (items.length) await putBack($, await newRun($, items, from.savedAt, from.sid), why)
}

/** Kept messages that found no prompt box: looks again whether there is one now. */
async function offerAgain($: $T): Promise<void> {
  if (offering || compactRun || !offers.length) return
  offering = true
  try {
    for (const run of [...offers]) {
      // Another program has given it back.
      if (run.saved.length && !(await $.fs.exists(run.path))) offers = offers.filter(o => o !== run)
    }
    await sameChat($)
    // All at once, the oldest first: Enter sends them in the order they were written.
    const all = offers.filter(o => o.offerIn === sid).sort((a, b) => a.savedAt - b.savedAt)
    const items = all.flatMap(o => o.items)
    if (!items.length || compactRun) return
    if (!(await fillBox($, () => items.map(L.boxText), () => items.flatMap(i => [L.boxText(i), L.heldText(i), i.raw])))) return
    letThrough = true
    offers = offers.filter(o => !all.includes(o))
    for (const run of all) {
      run.items = []
      await dropHeld($, run, true)
    }
    const isDoubt = all.some(o => o.isDoubt)
    toast($, isDoubt ? 'A message of yours may not have been sent. It is back in the prompt box: if it is not in the chat yet, press Enter to send it.' : 'A message of yours that was not sent is back in the prompt box: press Enter to send it.', 15_000)
  } catch {
    // the next look may do better
  } finally {
    offering = false
  }
}

/** Hands one text to the app; a refusal is tried again twice. Throws when it is still refused. */
async function submitText($: $T, run: CompactRun, text: string): Promise<void> {
  for (let i = 0; ; i++) {
    // Right before each try: what came before (reading the chat, a pause) takes time.
    await sameChat($)
    if (run.sid !== sid) throw new Error('another chat was opened')
    try {
      const r = await $.prompt.submit({ text, asUser: true })
      if (r.drop !== undefined) throw new Error(r.drop)
      return
    } catch (err) {
      const wait = L.RESEND_MS[i]
      if (wait === undefined) throw err
      await log($, `the app refused the message (${L.errText(err)}); trying again`)
      await $.clock.sleep(wait)
    }
  }
}

/** Hands over what the run holds, as one message. How many went in; null when the app does not take it. */
async function handOver($: $T, run: CompactRun): Promise<number | null> {
  run.out = run.items.splice(0)
  await countSeen($, run.out)
  await saveHeld($, run)
  const batch = run.out
  if (!batch.length) return 0 // another program has them now
  const text = batch.map(L.heldText).join('\n\n')
  const settled = () => {
    run.out = run.out.filter(i => !batch.includes(i))
    run.unsure = run.unsure.filter(i => !batch.includes(i))
    for (const i of batch) unconfirmed.delete(i.raw.trim())
  }
  const sent = submitText($, run, text).then(
    () => null,
    (err: unknown) => L.errText(err),
  )
  // When the app joins two waiting messages into one turn it may never confirm the first (seen live 2026-12-22).
  // The run must end all the same, or every later message would count as "compacting".
  const limit = after($, L.SEND_CONFIRM_MS)
  const r = await Promise.race([sent, limit.done.then(() => undefined)])
  limit.cancel()
  if (r === undefined) {
    run.unsure.push(...run.out)
    run.out = []
    unsureRuns.push(run)
    const until = (await nowOf($)) + L.UNCONFIRMED_MS
    if (run.sid === sid) for (const i of run.unsure) unconfirmed.set(i.raw.trim(), until)
    await log($, 'the app has not confirmed the held message; its file stays until it does')
    // The file is the only copy if the app closes now. It goes when the message shows up, one way or the other.
    void sent.then(async late => {
      const open = run.unsure.filter(i => batch.includes(i))
      settled()
      // In another chat the messages say nothing about this one.
      if (late !== null) await giveBack($, run.sid === sid ? await notInChat($, open) : open, run, 'cache-clock could not send your message.')
      await settleFile($, run)
    })
    return batch.length
  }
  if (r === null) {
    settled()
    await clearBox($, [text, ...batch.map(i => i.raw)])
    return batch.length
  }
  run.items.unshift(...run.out)
  run.out = []
  await log($, `sending failed (${r})`)
  return null
}

/** Messages the app never confirmed but that stand in the chat by now have arrived: nothing is left to keep. */
async function checkUnsure($: $T): Promise<void> {
  unsureRuns = unsureRuns.filter(r => r.unsure.length)
  for (const run of unsureRuns) {
    if (run.sid !== sid) continue
    const open = await notInChat($, run.unsure)
    const arrived = run.unsure.filter(i => !open.includes(i))
    if (!arrived.length || run.sid !== sid) continue
    run.unsure = run.unsure.filter(i => !arrived.includes(i))
    for (const i of arrived) unconfirmed.delete(i.raw.trim())
    await settleFile($, run)
  }
}

/** The person's messages in the chat; null when they cannot be read. */
async function saidInChat($: $T): Promise<string[] | null> {
  try {
    const rows = await $.session.messages()
    return Array.isArray(rows) ? rows.filter(m => m.role === 'user').map(m => m.text) : null
  } catch {
    return null
  }
}

/** Notes how often each message stands in the chat already, right before it is handed over. */
async function countSeen($: $T, items: readonly L.HeldItem[]): Promise<void> {
  const said = await saidInChat($)
  for (const i of items) i.seen = said ? L.timesSaid(said, L.heldText(i)) : undefined
}

/** The messages that did not get into the chat: those standing there no more often than before they were handed over. */
async function notInChat($: $T, items: readonly L.HeldItem[]): Promise<L.HeldItem[]> {
  const said = await saidInChat($)
  return items.filter(i => !said || i.seen === undefined || L.timesSaid(said, L.heldText(i)) <= i.seen)
}

/** The compaction is settled (or given up): the held messages go in, whatever happened before, one after the other. */
async function sendRun($: $T, run: CompactRun, how: string): Promise<void> {
  if (!(await stands($, run))) return
  if (run.wish === 'back') return putBack($, run, 'As you asked:')
  void showHold($, 'sending')
  await joinedLate($, run)
  let n = 0
  // A message that arrives while an earlier one is on its way waits for its turn here.
  while (run.items.length) {
    if (!(await stands($, run))) break
    const count = await handOver($, run)
    if (count === null) {
      if (await stands($, run)) return putBack($, run, 'cache-clock could not send your message.')
      if (run.stage === 'returning') return // whoever gives the run back takes these along
      // The chat was swapped while the app was refusing: the run is over, the messages are still the person's.
      await giveBack($, run.items.splice(0), run, OTHER_CHAT)
      await settleFile($, run)
      return
    }
    if (!count) continue
    await log($, n ? 'late message sent after the held one' : `${how}; held message sent (${count} message${count === 1 ? '' : 's'})`)
    n += count
  }
  if ((run.stage as Stage) === 'returning' || offers.includes(run)) return
  endRun($, run) // in the same breath as the check above
  await settleFile($, run)
}

// ---------------------------------------------------------------- compact, wait for the network, try again

/** One compaction. Never throws. */
async function compactOnce($: $T, run: CompactRun, instructions: string, before: number): Promise<{ ok: boolean; how: string }> {
  await checkUnsure($) // afterwards the chat no longer shows what was said before
  const seen = compactionsSeen
  const limit = after($, L.COMPACT_MAX_MS)
  try {
    const r = await Promise.race([$.session.compact({ instructions }), limit.done.then(() => null)])
    if (r === null) return { ok: compactionsSeen > seen, how: 'the compaction did not end within 20 minutes' }
    if (r.skip !== undefined) return { ok: false, how: `skipped: ${r.skip}` }
    // The mod's own compaction need not pass its own hook: do the bookkeeping here then.
    if (compactionsSeen === seen) await onCompacted($, r.tokensAfter)
    return { ok: true, how: 'session compaction' }
  } catch (err) {
    const why = L.errText(err)
    if (L.isNetworkFailure(why) || L.isCancelled(why) || run.wish || !(await stands($, run))) return { ok: false, how: why }
    await log($, `session compaction refused (${why}); running /compact`)
  } finally {
    limit.cancel()
  }
  const seenBefore = compactionsSeen
  const outcome = await viaCommand($, instructions, before)
  // A compaction that finished after the wait ran out still counts (seen live 2026-12-18: a big
  // chat on a busy machine took 5 min 16 s to 5 min 25 s and compacted).
  const lateButDone = outcome === 'timeout' && compactionsSeen > seenBefore
  const ok = outcome === 'compacted' || outcome === 'shrunk' || lateButDone
  return { ok, how: lateButDone ? '/compact: compacted after the 5-minute wait' : `/compact: ${outcome}` }
}

/** Checks the connection with a one-word request until it answers. False after 12 hours without, or when told to stop. */
async function waitForNetwork($: $T, run: CompactRun): Promise<boolean> {
  const began = await nowOf($)
  for (let i = 0; ; i++) {
    const elapsed = (await nowOf($)) - began
    if (elapsed >= L.HELD_SEND_MAX_MS) return false
    const pause = after($, L.netDelay(i, elapsed))
    await Promise.race([pause.done, run.stopped])
    pause.cancel()
    if (run.wish || !(await stands($, run))) return false
    const limit = after($, 45_000)
    try {
      const r = await Promise.race([$.model.complete({ model: 'haiku', prompt: 'Reply with OK.', maxTokens: 5, timeoutMs: 20_000 }), limit.done.then(() => null), run.stopped.then(() => null)])
      if (r === null) continue
      if (r.isAnswered) return true
      // Any answer that is not about the network means the service was reached.
      if (r.reason === 'empty-reply') return true
      if (r.reason === 'api-error' && !L.isNetworkFailure(L.apiError(r.status, r.error))) return true
    } catch {
      // not back yet
    } finally {
      limit.cancel()
    }
  }
}

async function runCompaction($: $T, run: CompactRun, instructions: string, before: number): Promise<void> {
  let how = ''
  try {
    const seen = compactionsSeen
    let ok = false
    for (let n = 1; !ok && !run.wish; n++) {
      if (!(await stands($, run))) return
      const r = await Promise.race([compactOnce($, run, instructions, before), run.stopped.then(() => null)])
      if (!(await stands($, run))) return
      if (r === null) break // a button
      how = r.how
      // A compaction by any road counts: the person may have typed /compact while this one waited.
      ok = r.ok || compactionsSeen > seen
      if (ok) break
      await log($, `compaction failed (${how}), try ${n}`)
      if (run.wish) break
      if (L.isCancelled(how)) return await putBack($, run, 'The compaction was stopped.')
      if (!L.isNetworkFailure(how) || n >= L.COMPACT_TRIES) break
      void showHold($, 'offline')
      $.ui.status('Connection lost. Your message is kept: the chat is compacted and the message sent once the connection is back.')
      const back = await waitForNetwork($, run)
      $.ui.status(undefined)
      if (!(await stands($, run))) return
      if (run.wish) break
      void showHold($, 'compacting')
      if (!back) {
        await log($, 'no connection for 12 hours; stopped trying')
        return await putBack($, run, 'No connection for 12 hours.')
      }
      ok = compactionsSeen > seen
      await log($, 'the connection is back; compacting again')
    }
    if (ok) {
      lastCompactionAt = await nowOf($)
      return await sendRun($, run, `compacted (${how})`)
    }
    // Compacting saves money; the message matters more. It goes in as it would have without the mod.
    if (!run.wish) toast($, `cache-clock could not compact this chat (${L.collapse(how).slice(0, 120)}), so your message goes to the full chat.`, 15_000)
    await sendRun($, run, `not compacted (${run.wish ? 'the person chose to send it now' : how})`)
  } catch (err) {
    await log($, `compaction run error: ${L.errText(err)}`)
    // Whatever went wrong, nothing the person wrote may stay behind.
    if ((run.stage as Stage) !== 'over' && run.items.length) await putBack($, run, 'cache-clock ran into an error.')
    else endRun($, run)
  }
}

// ---------------------------------------------------------------- after a restart

/** Messages held when the app closed or the mod was restarted: carry on with them. */
async function recoverHeld($: $T): Promise<void> {
  if (compactRun || recovering) {
    lookAt = (await nowOf($)) + L.BEAT_STALE_MS / 2 // not now, but not never
    return
  }
  recovering = true
  lookAt = 0
  const chat = sid
  try {
    const dir = await heldDir($)
    if (!dir || !chat) return
    const isStill = async (): Promise<boolean> => (await sameChat($), sid === chat)
    const files = await $.fs.list(dir).catch(() => []) // no folder: nothing was ever kept
    const names = files.filter(f => f.kind === 'file' && f.name.startsWith(chat) && f.name.endsWith('.json')).map(f => f.name)
    const now = await nowOf($)
    const mine: { path: string; saved: L.Held }[] = []
    let isBusy = false
    const take = async (path: string): Promise<void> => {
      const { version, text } = await readShared($, path)
      const saved = L.parseHeld(text)
      if (!saved) {
        if (version) await log($, 'a kept message could not be read; removed')
        return removeFile($, path)
      }
      // Another program that has this chat open, or one that closed a moment ago: its file stops changing then.
      if (saved.phase !== 'offer' && saved.owner !== me && now - saved.beat < L.BEAT_STALE_MS) {
        isBusy = true
        return
      }
      // Of two programs that find the file only one gets it.
      if ((await $.fs.write(path, L.heldJson({ ...saved, owner: me, beat: now }), { ifVersion: version })).isSet) mine.push({ path, saved })
    }
    let failed = 0
    for (const name of names.sort()) {
      const path = `${dir}/${name}`
      if (busyPaths.has(path)) continue // on its way, or offered already
      try {
        await take(path)
      } catch (err) {
        failed++ // a virus scanner can hold a file for a moment; the others must not wait for it
        await log($, `a kept message could not be read (${L.errText(err)}); looking again later`)
      }
    }
    // The person went to another chat: the files stay where they are and are found when this one is opened again.
    if (!(await isStill())) return
    lookFails = failed ? lookFails + 1 : 0
    if (isBusy || failed) lookAt = now + (L.BEAT_STALE_MS / 2) * 2 ** Math.min(lookFails, 8)
    if (!mine.length) return
    if (compactRun) {
      // The person was quicker. Nothing may go in behind their back now.
      for (const m of mine) await offerFile($, m.path, m.saved, chat)
      return
    }
    const scan = await scanTranscript($).catch(() => null)
    if (!(await isStill())) return
    const canSend = (s: L.Held) =>
      s.phase === 'waiting' &&
      now - s.savedAt <= L.HELD_SEND_MAX_MS &&
      !view.off &&
      lastPersonMsgAt <= s.savedAt && // something newer has been typed: its turn has passed
      scan !== null && // an unreadable chat may have moved on
      (scan.lastAssistantMs <= s.savedAt || scan.lastAssistantMs <= scan.lastBoundaryMs)
    const send: typeof mine = []
    // One message in two files (the program closed between writing the new one and removing the old): once is enough,
    // and the more careful of the two counts.
    const seen = new Set<string>()
    for (const m of [...mine.filter(x => x.saved.phase !== 'waiting'), ...mine.filter(x => x.saved.phase === 'waiting')]) {
      const items = m.saved.items.filter(i => !seen.has(JSON.stringify([i.raw, i.files])))
      for (const i of items) seen.add(JSON.stringify([i.raw, i.files]))
      m.saved = { ...m.saved, items }
    }
    for (const m of mine) {
      const items = m.saved.phase === 'sending' ? await notInChat($, m.saved.items) : m.saved.items
      if (!(await isStill())) return
      if (items.length < m.saved.items.length) await log($, 'a kept message had gone in after all')
      m.saved = { ...m.saved, items }
      if (!items.length) await removeFile($, m.path)
      else if (canSend(m.saved)) send.push(m)
      else {
        await log($, `a kept message from ${L.coldAgo(now - m.saved.savedAt)} is offered back (${m.saved.phase})`)
        await offerFile($, m.path, m.saved, chat)
      }
    }
    if (!send.length) return void offerAgainSoon($)
    const run = await newRun($, send.flatMap(m => m.saved.items), send[0]!.saved.savedAt, chat)
    if (!(await isStill())) return
    if (compactRun) {
      for (const m of send) await offerFile($, m.path, m.saved, chat)
      return
    }
    compactRun = run
    for (const m of send) busyPaths.add(m.path)
    run.older = send.map(m => m.path)
    void showHold($, 'compacting')
    await saveHeld($, run) // removes the older files, once the messages stand in the new one
    await log($, 'a message held when the app closed: carrying on with it')
    toast($, 'cache-clock kept a message from before the app closed and is sending it now.', 8_000)
    const done = scan!.lastBoundaryMs > run.savedAt
    $.clock.after(3_000, () => {
      if (run.stage !== 'compacting') return
      if (done) void sendRun($, run, 'compacted before the app closed')
      else void runCompaction($, run, L.compactInstructions(run.items.map(i => i.raw).join('\n\n')), clock.tokens)
    })
    offerAgainSoon($)
  } catch (err) {
    await log($, `kept message could not be recovered: ${L.errText(err)}`)
    if (chat === sid) lookAt = (await nowOf($)) + (L.BEAT_STALE_MS / 2) * 2 ** Math.min(++lookFails, 8)
  } finally {
    recovering = false
  }
}

/** Kept files that could not be taken a moment ago: looks at them until none is left. */
async function lookAgain($: $T): Promise<void> {
  if (lookAt && (await nowOf($)) >= lookAt) await recoverHeld($)
}

/** From now on only the person sends this one. */
async function offerFile($: $T, path: string, saved: L.Held, chat: string): Promise<void> {
  const run = await newRun($, saved.items, saved.savedAt, chat)
  busyPaths.delete(run.path)
  busyPaths.add(path)
  run.path = path
  run.saved = run.items // the file is this program's by now
  run.beatAt = await nowOf($)
  run.isReturned = true
  run.isDoubt = saved.isDoubt || saved.phase === 'sending'
  run.stage = 'returning'
  await saveHeld($, run)
  run.stage = 'over'
  offers.push(run)
}

/** The prompt box may not be there yet while the chat opens. */
function offerAgainSoon($: $T): void {
  $.clock.after(3_000, () => void offerAgain($))
}

// ---------------------------------------------------------------- a message of the person

type Pass = (x?: PromptSubmitInput) => Promise<PromptSubmitResult>
/** One submission: the message, how to let it through, and whether the app has already gone on without this hook. */
type Submission = { e: PromptSubmitInput; pass: Pass; isGivenUp: () => boolean; chat: string }

const again = ($: $T, run: CompactRun, raw: string) => {
  // The app puts a stopped message back in the box. It is kept and shown above the box, so there it only invites
  // sending it twice.
  for (const wait of [700, 3_000]) $.clock.after(wait, () => void (run.isReturned ? undefined : clearBox($, [raw])))
}

/** A message as the mod keeps it when it goes back to the person whatever happens. */
async function keptItem($: $T, e: PromptSubmitInput): Promise<L.HeldItem> {
  const files = await holdAttachments($, e)
  if (files === null) toast($, 'cache-clock could not keep the attachment; please add it again.', 15_000)
  return { raw: e.text, files: files ?? [] }
}

/** Lets the message through, unless its chat was swapped meanwhile: a question can stay open for long. */
async function go($: $T, s: Submission): Promise<PromptSubmitResult> {
  await sameChat($)
  if (s.isGivenUp() || !s.chat || s.chat === sid) return s.pass()
  const item = await keptItem($, s.e)
  if (s.isGivenUp()) return s.pass()
  await putBack($, await newRun($, [item], await nowOf($), s.chat), OTHER_CHAT)
  onceSoon($, [item])
  return { drop: BACK_IN_BOX }
}

async function holdAndCompact($: $T, s: Submission, before: number): Promise<PromptSubmitResult> {
  const { e, pass } = s
  const files = await holdAttachments($, e)
  if (files === null) return go($, s)
  const item = { raw: e.text, files }
  const run = await newRun($, [item], await nowOf($), s.chat)
  // The real size, not the one a live test pretends: a smaller chat afterwards is how a compaction is recognised.
  const size = (await liveTokens($)) ?? before
  await sameChat($)
  if (s.isGivenUp()) return pass()
  if (run.sid !== sid) return go($, s)
  if (compactRun && compactRun.stage !== 'over') return behindRun($, compactRun, s) // never two at once
  settle('a new compaction starts')
  compactRun = run
  void showHold($, 'compacting')
  await saveHeld($, run)
  if (s.isGivenUp()) {
    // The app has sent the message without waiting for this hook.
    run.items = run.items.filter(i => i !== item)
    if (!run.items.length) {
      endRun($, run)
      await dropHeld($, run)
      return pass()
    }
  }
  $.clock.after(300, () => void runCompaction($, run, L.compactInstructions(e.text), size))
  again($, run, e.text)
  return { drop: 'cache-clock: compacting this big chat first; your message follows as soon as that is done, usually in 1 to 3 minutes. No need to send it again.' }
}

/** A message that arrives while others wait: it goes in with them or right after them, never ahead. */
async function behindRun($: $T, run: CompactRun, s: Submission): Promise<PromptSubmitResult> {
  const { e } = s
  const same = () => [...run.out, ...run.items].some(i => i.raw.trim() === e.text.trim())
  const canJoin = () => run.stage === 'ready' && !run.joined
  if (canJoin() && !run.saving && !same()) return join($, run, s)
  // The same words again (sent twice because nothing seemed to happen): once is enough.
  if (!e.attachments?.length && same()) {
    await log($, 'the same message was sent again while it waits; kept once')
    again($, run, e.text)
    return { drop: 'cache-clock: this message is already kept and goes in as soon as the chat is compacted.' }
  }
  // Saving an attachment takes time, and a later message without one must not pass it.
  const before = run.gate
  let open: () => void = () => undefined
  run.gate = new Promise(resolve => {
    open = resolve
  })
  run.saving++
  const item: L.HeldItem = { raw: e.text, files: [] }
  let isLate: boolean
  let isBack: boolean
  let inBox: L.HeldItem[]
  try {
    const files = await holdAttachments($, e)
    const limit = after($, L.DECIDE_WAIT_MS)
    await Promise.race([before, limit.done])
    limit.cancel()
    if (files === null) {
      toast($, 'cache-clock could not keep the attachment, so this message goes in before the one that waits.', 8_000)
      return go($, s)
    }
    // Saving takes time, so look again: the run may have ended, or is about to hand its messages over.
    if (run.stage === 'over' || s.isGivenUp()) return go($, s)
    if (canJoin()) return join($, run, s)
    item.files = files
    isLate = run.stage !== 'compacting'
    isBack = run.stage === 'returning'
    run.items.push(item)
    inBox = [...run.items] // before any wait: the box may be filled, and the list empty, by then
  } finally {
    run.saving--
    open()
  }
  if (!isLate) void showHold($, 'compacting')
  await saveHeld($, run)
  if (s.isGivenUp()) run.items = run.items.filter(i => i !== item)
  again($, run, e.text)
  await log($, isLate ? 'message follows the one being sent' : 'message queued behind the running compaction')
  if (isBack) onceSoon($, inBox)
  if (isBack) return { drop: 'cache-clock: this message goes back in the prompt box together with the one before it.' }
  return {
    drop: isLate
      ? 'cache-clock: the chat has just compacted; this message goes in right after the first.'
      : 'cache-clock: the chat is compacting; this message is queued and will be sent together with the first.',
  }
}

const isDeciding = (): boolean => deciding !== null

/** One decision at a time: a second message waits until it is known what happens to the first. */
async function compactFirst($: $T, s: Submission): Promise<PromptSubmitResult> {
  await sameChat($)
  s.chat = sid
  const words = s.e.text.trim()
  if (!s.e.attachments?.length && unconfirmed.has(words)) {
    const isRepeat = (await nowOf($)) < unconfirmed.get(words)!
    unconfirmed.delete(words) // said once: whoever sends it yet again means it
    if (isRepeat) return { drop: 'cache-clock: this message has been handed over already. If it does not show up in the chat, send it once more.' }
  }
  if (deciding) {
    let isLate = false
    const limit = after($, L.DECIDE_WAIT_MS)
    void limit.done.then(() => (isLate = true))
    while (isDeciding() && !isLate) await Promise.race([deciding, limit.done])
    limit.cancel()
  }
  const run = compactRun
  if (run && run.stage !== 'over') return behindRun($, run, s)
  // Still nothing decided (a question about the first is open, or reading the chat is slow): this one just goes.
  if (isDeciding() || s.e.turnId !== undefined) return go($, s)
  let done: () => void = () => undefined
  const mine = new Promise<void>(resolve => {
    done = resolve
  })
  deciding = mine
  try {
    return await decide($, s)
  } finally {
    done()
    if (deciding === mine) deciding = null
  }
}

async function decide($: $T, s: Submission): Promise<PromptSubmitResult> {
  const { e } = s
  const now = await nowOf($)
  if (letThrough) {
    await log($, 'sent without compacting, as the person chose')
    return go($, s)
  }
  const forced = await autotestArmed($, now)
  let selftest = false
  try {
    selftest = (await $.env.get('CACHE_CLOCK_SELFTEST')) === 'compact'
  } catch {
    selftest = false
  }
  if (!forced && (compactionRunning || (lastCompactionAt > 0 && now - lastCompactionAt < L.COMPACT_QUIET_MS))) return go($, s)

  let state: L.ColdState
  let plan: L.CompactPlan
  if (forced) {
    const live = await liveTokens($)
    state = { cold: true, ageMs: 0, tokens: Math.max(live ?? clock.tokens, L.AUTO_COMPACT_AT) }
    plan = 'auto'
  } else if (selftest) {
    state = { cold: true, ageMs: 0, tokens: L.OFFER_COLD_AT }
    plan = 'auto'
  } else {
    state = await coldState($, now)
    plan = L.compactPlan(state, L.wordCount(e.text))
  }
  if (plan === 'send') return go($, s)

  if (!forced && !selftest) {
    const scan = await scanTranscript($).catch(() => null) // the failure is already logged
    if (L.alreadyCompacted({ seenCompactionAt: lastCompactionAt, realReplyEnd: clock.realReplyEnd, scan })) {
      await log($, `skipped compaction: already compacted with no reply since (${state.cold ? 'cold' : 'warm'}, ${L.kTokens(state.tokens)})`)
      return go($, s)
    }
  }

  const where = `${state.cold ? `cold ${L.coldAgo(state.ageMs)}` : 'warm'}, ${L.kTokens(state.tokens)} tokens`
  if (plan === 'offer') {
    let label: string | undefined
    const limit = after($, L.CLASSIFY_WAIT_MS)
    try {
      // On a lost connection this may never settle; the message must not wait for it.
      label = await Promise.race([
        $.model.classify(e.text.slice(0, L.CLASSIFY_MAX_CHARS), [L.LABEL_NEW, L.LABEL_CONTINUES]),
        limit.done.then((): never => {
          throw new Error('no answer')
        }),
      ])
    } catch (err) {
      await log($, `compact offer skipped (${where}): classifier failed: ${L.errText(err)}`)
      return go($, s)
    } finally {
      limit.cancel()
    }
    if (label !== L.LABEL_NEW) {
      await log($, `no compact offer (${where}): classifier said ${label ?? 'nothing'}`)
      return go($, s)
    }
    let choice = L.OPT_AS_IS
    try {
      choice = await $.ui.ask(L.offerQuestion(state), { options: [L.OPT_COMPACT, L.OPT_AS_IS, L.OPT_NEW_CHAT], header: L.ASK_HEADER })
    } catch {
      choice = L.OPT_AS_IS // dismissed
    }
    await log($, `compact offer (${where}): classifier ${label}, choice: ${choice}`)
    if (choice === L.OPT_NEW_CHAT) {
      const item = await keptItem($, e)
      const at = await nowOf($)
      $.clock.after(500, () => {
        void (async () => {
          if (!(await fillBox($, () => [L.boxText(item)], () => [L.boxText(item), e.text]))) await giveBack($, [item], { savedAt: at, sid: s.chat }, 'As you asked:')
        })()
      })
      onceSoon($, [item])
      return { drop: 'Not sent. Your message is back in the prompt box so you can copy it into a new chat.' }
    }
    if (choice !== L.OPT_COMPACT) return go($, s)
  } else {
    await log($, `automatic compaction (${where})${forced ? ' [autotest]' : selftest ? ' [selftest]' : ''}`)
  }
  return holdAndCompact($, s, state.tokens)
}

// ---------------------------------------------------------------- commands

async function runCacheclock($: $T, args: string): Promise<string> {
  const a = args.trim().toLowerCase()
  const shownText = () => `The cache clock is shown (${L.ttlLabel(clock.ttlMs, clock.ttlSource)}).`
  const hide = async (): Promise<string> => {
    const had = warm !== null && warm.mode !== 'pilot'
    if (had) await stopWarm($, 'you hid the clock', { byPerson: true })
    const err = await setHidden($, true)
    if (err) return `Could not hide the clock: ${err}.`
    return `The cache clock is hidden in every chat${had ? ', and keep warm was stopped' : ''}. Type /cacheclock show to bring it back.`
  }
  const show = async (): Promise<string | null> => setHidden($, false)
  if (a === '' && !view.hidden) return hide()
  if (a === 'hide') return hide()
  if (a === '' || a === 'show') {
    const err = await show()
    return err ? `Could not show the clock: ${err}.` : shownText()
  }
  if (a === 'demo' || a === 'auto') {
    const err = await show()
    if (err) return `Could not show the clock: ${err}.`
    if (a === 'demo') {
      view = { ...view, demo: true }
      clock = { ...clock, ttlMs: L.TTL_DEMO, ttlSource: 'demo' }
    } else {
      view = { ...view, demo: false }
      clock = clock.detectedTtlMs !== null ? { ...clock, ttlMs: clock.detectedTtlMs, ttlSource: 'detected' } : { ...clock, ttlMs: L.TTL_5M, ttlSource: 'default' }
    }
    await publish($)
    return shownText()
  }
  return 'Usage: /cacheclock (toggle), /cacheclock hide, show, demo (60 s demo cache, this chat only) or auto (the real cache length).'
}

async function runKeepwarm($: $T, args: string): Promise<string> {
  const a = args.trim().toLowerCase()
  const visible = warm !== null && warm.mode !== 'pilot'
  if (a === 'off') {
    if (!warm) return 'Keep warm is not running.'
    const mode = warm.mode
    await stopWarm($, 'you turned it off', { byPerson: true })
    return `${L.modeName(mode)} is off.`
  }
  if (a === '') {
    if (visible) {
      const mode = warm!.mode
      await stopWarm($, 'you turned it off', { byPerson: true })
      return `${L.modeName(mode)} is off.`
    }
    return (await startWarm($, 'manual')).text
  }
  if (a === 'auto') {
    if (warm?.mode === 'auto') return 'Auto keep warm is already on. /keepwarm off stops it.'
    return (await startWarm($, 'auto')).text
  }
  if (a === 'manual' || a === 'on') {
    if (warm?.mode === 'manual') return 'Keep warm is already on. /keepwarm off stops it.'
    return (await startWarm($, 'manual')).text
  }
  return 'Usage: /keepwarm (start or stop), /keepwarm auto (1-hour cache only), /keepwarm off.'
}

async function pressWarm($: $T, mode: 'manual' | 'auto'): Promise<void> {
  if (view.off) return toast($, OFF_TEXT)
  if (warm && warm.mode === mode) {
    await stopWarm($, 'you pressed stop', { byPerson: true })
    return
  }
  const r = await startWarm($, mode)
  toast($, r.ok ? `${L.modeName(mode)} is on.` : r.text, r.ok ? undefined : 8_000)
}

// ---------------------------------------------------------------- the band

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      // A (re)load starts the transient bookkeeping over; no earlier timer survives it.
      lastTickAt = 0
      tickBusy = false
      inFlight = false
      openTools = 0
      await resolveHome($)
      const newSid = await $.session.id().catch(() => '')
      // The same chat starting again (a resume) leaves a running compaction and its message alone.
      const left = newSid !== sid ? compactRun : null
      const isOther = newSid !== sid
      sid = newSid
      if (isOther || !compactRun) resetChat($)
      if (left && left.stage !== 'over') {
        if (left.items.length) await putBack($, left, OTHER_CHAT)
        else endRun($, left)
      }
      // A reload keeps $.state: take the working copy back from it.
      clock = { ...L.emptyClock(), ...(await read($, clockAtom)) }
      const w = await read($, warmAtom)
      warm = w ? { ...w, sending: false } : null
      view = { ...view, ...(await read($, viewAtom)), working: false, hold: compactRun ? view.hold : null }
      // The demo length is never carried across chats; an older version kept a flag in the store.
      if (view.demo || clock.ttlSource === 'demo') {
        view = { ...view, demo: false }
        clock = clock.detectedTtlMs !== null ? { ...clock, ttlMs: clock.detectedTtlMs, ttlSource: 'detected' } : { ...clock, ttlMs: L.TTL_5M, ttlSource: 'default' }
      }
      try {
        if ((await $.store.get('demo')) !== undefined) {
          await $.store.delete('demo')
          await log($, 'cleared a demo flag an older version saved in the plugin store')
        }
      } catch {
        // no store
      }
      await refreshSwitches($)
      await $.command.register({
        name: 'cacheclock',
        description: 'Show or hide the cache countdown above the prompt: hide, show, demo (60 s, this chat only) or auto (real length).',
        argumentHint: '[hide|demo|auto]',
        immediate: true,
      })
      await $.command.register({
        name: 'keepwarm',
        description: "Keep this chat's prompt cache warm: no argument starts or stops it, auto for a 1-hour cache, off stops it.",
        argumentHint: '[auto|off]',
        immediate: true,
      })
      switchTimer?.cancel()
      switchTimer = $.clock.every(SWITCH_POLL_MS, () => void refreshSwitches($).then(() => sameChat($)).then(() => lookAgain($)).then(() => offerAgain($)))
      tickTimer?.cancel()
      tickTimer = $.clock.every(TICK_MS, () => void tick($))
      if (!view.off) await detectTtl($)
      await publish($)
      await recoverHeld($)
    } catch (err) {
      await log($, `setup failed: ${L.errText(err)}`)
    }
    return r
  })

  on('command.run', { command: 'cacheclock' }, async ($, e) => {
    await refreshSwitches($)
    if (view.off) return { text: OFF_TEXT }
    return { text: await runCacheclock($, e.args) }
  })

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    await refreshSwitches($)
    if (view.off) return { text: OFF_TEXT }
    return { text: await runKeepwarm($, e.args) }
  })

  on('turn.start', async ($, e, next) => {
    if (view.off || e.agentId !== undefined) return next(e)
    // A ping raises no turn of its own (measured 2026-12-23), so every turn here is a real one.
    view = { ...view, working: true }
    openTools = 0
    lastResponseAt = 0
    await publish($, { view: true })
    return next(e)
  })

  on('session.append', { door: 'response' }, async ($, e, next) => {
    if (!view.off && !e.agentId) lastResponseAt = await nowOf($)
    return next(e)
  }).catch(($, e, next) => next(e))

  // Switched off or removed in /plugins while a message waits: it goes back to the person first.
  on('session.end', async ($, e, next) => {
    const run = compactRun
    if (e.reason === 'unload' && run && run.stage !== 'returning') {
      if (run.out.length) toast($, `cache-clock was turned off while it was sending your message. If it does not show up in the chat, its text is in ${run.path}.`, 30_000)
      if (run.items.length) await putBack($, run, 'cache-clock was turned off.', true)
    }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    // A ping's own tool tries and helper agents carry an agentId.
    if (view.off || e.agentId !== undefined || !view.working) return next(e)
    openTools++
    try {
      // The request that asked for this tool has just read the cache: its hour counts from here.
      const now = await nowOf($)
      // One answer can ask for several tools, one after the other: the answer counts, not the last tool.
      // A keep-warm ping may have read the cache since.
      clock = { ...clock, lastReplyEnd: Math.max(clock.lastReplyEnd, lastResponseAt || now) }
      if (warm?.mode === 'pilot') warm = { ...warm, pilotSince: now }
      return await next(e)
    } finally {
      openTools = Math.max(0, openTools - 1)
    }
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (view.off || e.agentId !== undefined) return r
    try {
      // After the failure's own words, which say whether to wait for the network.
      const waiting = waiter
      if (waiting)
        $.clock.after(L.TURN_SAYS_MS, () => {
          if (waiter === waiting) settle('a turn ended without a compaction')
        })
      await afterReply($)
      await checkUnsure($)
    } catch (err) {
      await log($, `reply bookkeeping failed: ${L.errText(err)}`)
    }
    return r
  })

  on('session.compact', async ($, e, next) => {
    const isMain = !view.off && e.agentId === undefined && e.trigger !== 'precompute'
    if (isMain) compactionRunning = true
    let r
    try {
      if (isMain) await checkUnsure($) // afterwards the chat no longer shows what was said before
      r = await next(e)
    } catch (err) {
      // A cut connection ends the compaction here, at once (measured 2026-12-22): do not wait it out.
      // The command that asked for it answers about a second later and says more, so that goes first.
      const why = L.errText(err)
      if (isMain) compactionsFailed++
      const waiting = waiter
      if (isMain && waiting)
        $.clock.after(L.COMMAND_SAYS_MS, () => {
          if (waiter === waiting) settle(why)
        })
      throw err
    } finally {
      if (isMain) compactionRunning = false
    }
    if (!isMain) return r
    try {
      if (r.skip === undefined) {
        await onCompacted($, r.tokensAfter)
        settle('compacted')
      } else {
        await log($, `a compaction was skipped by a hook: ${r.skip}`)
        settle(`skipped: ${r.skip}`)
      }
    } catch {
      // bookkeeping never blocks a compaction
    }
    return r
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    let passed = false
    let waitedFor: CompactRun | null = null
    const pass: Pass = (x = e) => {
      passed = true
      return next(x)
    }
    try {
      if (view.off) return pass()
      const isPerson = (e.origin.kind === 'composer' || e.origin.kind === 'bridge') && !e.isMeta
      if (!isPerson) return pass()
      if (compactRun && !e.command) {
        waitedFor = compactRun
        waitedFor.arriving++
      }
      const name = e.command?.name
      if (name === 'cacheclock' || name === 'keepwarm') return pass()
      await personMessage($)
      if (e.command) {
        // A command's own turn cannot be held and run later, so say that it goes ahead.
        if (compactRun && name !== 'compact') toast($, `/${name} goes in before your kept message.`, 8_000)
        return pass()
      }
      return await compactFirst($, { e, pass, isGivenUp: () => next.signal.aborted, chat: sid })
    } catch (err) {
      await log($, `prompt hook error: ${L.errText(err)}`)
      if (passed) throw err
      return pass()
    } finally {
      if (waitedFor) waitedFor.arriving--
    }
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePromptList' }, async ($, e, next) => {
    const rows = e.props.rows
    const mine = rows.filter(r => r.plugin === 'cache-clock')
    if (!mine.length || rows[rows.length - 1]?.plugin === 'cache-clock') return next(e)
    return next({ ...e, props: { ...e.props, rows: [...rows.filter(r => r.plugin !== 'cache-clock'), ...mine] } })
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const v = await read($, viewAtom)
    const c = await read($, clockAtom)
    const w = await read($, warmAtom)
    if (v.hold && !v.off && e.props.view.agentId === undefined) {
      const { Box, Text, Button } = $.ui.resolve(e)
      const lines = L.holdLines(v.hold)
      const back = <Button key="back" label="Put it back in the box" onPress={() => wishFor($, 'back')} />
      const send = <Button key="send" label="Send it now" onPress={() => wishFor($, 'send')} />
      return (
        <Box flexDirection="column">
          <Text color="suggestion">{lines.head}</Text>
          <Text>{lines.message}</Text>
          <Text dimColor>{lines.tip}</Text>
          {v.hold.phase === 'sending' ? null : (
            <Box flexDirection="row">
              {back}
              {v.hold.phase === 'offline' ? send : null}
            </Box>
          )}
        </Box>
      )
    }
    if (v.off || v.hidden || v.working || c.lastReplyEnd === 0 || e.props.isWorking || e.props.hasSurvey || e.props.view.agentId !== undefined) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const now = Math.max(c.now, c.lastReplyEnd)
    const remaining = c.lastReplyEnd + c.ttlMs - now
    const cold = remaining <= 0
    const shown = w && w.mode !== 'pilot' ? w : null
    const tone = L.warmTone(remaining, c.ttlMs)
    const status = shown ? L.statusLine(shown, c, now) : null

    const buttons = shown
      ? [<Button key="stop" label={`Stop ${L.modeName(shown.mode).toLowerCase()}`} onPress={() => pressWarm($, shown.mode as 'manual' | 'auto')} />]
      : [
          <Button key="warm" label="Keep warm" onPress={() => pressWarm($, 'manual')} />,
          ...(c.ttlMs >= L.TTL_1H && c.ttlSource !== 'demo' ? [<Button key="auto" label="Auto keep warm" onPress={() => pressWarm($, 'auto')} />] : []),
        ]
    const hide = (
      <Button
        key="hide"
        label="Hide"
        onPress={async () => {
          const had = warm !== null && warm.mode !== 'pilot'
          if (had) await stopWarm($, 'you hid the clock', { byPerson: true })
          const err = await setHidden($, true)
          toast($, err ? `Could not hide the clock: ${err}.` : `Cache clock hidden in every chat${had ? '; keep warm was stopped' : ''}. Type /cacheclock show to bring it back.`)
        }}
      />
    )

    const head = cold ? (
      <Box flexDirection="column">
        <Text color="suggestion">❄ cache cold since {L.coldAgo(-remaining)}</Text>
        <Text dimColor>Your next message re-reads {L.kTokens(c.tokens)} tokens at full cost.</Text>
        {c.tokens >= L.BIG_CHAT || c.ttlSource === 'demo' ? <Text color="warning">{L.BIG_COLD_LINE}</Text> : null}
      </Box>
    ) : (
      <Box flexDirection="column">
        <Box flexDirection="row">
          <Text color={tone}>◔ cache warm </Text>
          <Text color={tone} bold>
            {L.mmss(remaining)}
          </Text>
          <Text color={tone}> {L.bar(remaining / c.ttlMs)} </Text>
          <Text dimColor>{L.ttlLabel(c.ttlMs, c.ttlSource)}</Text>
        </Box>
        <Text dimColor>Replying now re-reads {L.kTokens(c.tokens)} tokens at a small fraction of the price.</Text>
      </Box>
    )

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          {head}
          <Box flexDirection="row">
            {buttons}
            {hide}
          </Box>
        </Box>
        {status ? <Text color={status.isAlert ? 'error' : 'suggestion'}>{status.text}</Text> : null}
        {c.note ? <Text dimColor>{c.note}</Text> : null}
        <Text dimColor>Tip: a keep-warm ping costs a small part of what writing this whole chat to the cache again would.</Text>
      </Box>
    )
  })
}
