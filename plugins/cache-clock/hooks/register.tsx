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
type CompactRun = {
  held: string[]
  raw: string[]
  /** Messages of the person that are on their way through this mod's hook right now. */
  arriving: number
  /** The chat is compacted and the held text is about to go: a message that arrives now takes it along. */
  ready: boolean
  /** Set by the message that took the held text along; true once the two went in together. */
  joined: Promise<boolean> | null
  /** The held text has been handed over: a message that arrives now goes out on its own, after it. */
  sending: boolean
  /** The held text could not be handed over. */
  unsent: boolean
  savedAt: number
  /** Its file on disk; '' when there is no home folder. */
  path: string
}
let compactRun: CompactRun | null = null
let waiter: ((outcome: string) => void) | null = null

// ---------------------------------------------------------------- plumbing

async function nowOf($: $T): Promise<number> {
  try {
    return await $.clock.now()
  } catch {
    return Date.now()
  }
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
          sleep: ms => $.clock.sleep(ms),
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
  return { kind: 'failed', error: r.reason === 'api-error' ? `api error ${r.status ?? ''}`.trim() : r.reason }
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
  if (w) w(outcome)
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
      if (f.kind === 'file' && now - f.mtimeMs > L.HELD_MAX_AGE_MS) await $.fs.remove(`${dir}/${f.name}`).catch(() => undefined)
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
  let mine: ((outcome: string) => void) | null = null
  const done = new Promise<string>(resolve => {
    mine = resolve
    waiter = resolve
  })
  // An earlier try's late answer must not end this one.
  const settle = (outcome: string) => {
    if (waiter !== mine || !mine) return
    waiter = null
    mine(outcome)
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

// ---------------------------------------------------------------- the held message, kept on disk

let heldChain: Promise<void> = Promise.resolve()

async function heldPath($: $T): Promise<string> {
  const h = await resolveHome($)
  return h && sid ? `${h}/.claude/cache-clock-held/${sid}.json` : ''
}

/** Keeps the run's messages on disk, so a closed app or a restarted mod can still send them. */
function saveHeld($: $T, run: CompactRun, phase: L.Held['phase']): Promise<void> {
  const body: L.Held = { savedAt: run.savedAt, phase, held: [...run.held], raw: [...run.raw] }
  heldChain = heldChain.then(async () => {
    try {
      if (run.path) await $.fs.write(run.path, `${JSON.stringify(body)}\n`)
    } catch (err) {
      await log($, `held message could not be kept on disk: ${L.errText(err)}`)
    }
  })
  return heldChain
}

function dropHeld($: $T, path: string): Promise<void> {
  heldChain = heldChain.then(async () => {
    try {
      if (path && (await $.fs.exists(path))) await $.fs.remove(path)
    } catch {
      // an old file is pruned after 7 days
    }
  })
  return heldChain
}

/** Ends a run, unless another has started since. */
function endRun($: $T, run: CompactRun): void {
  if (compactRun !== run) return
  compactRun = null
  void showHold($, null)
}

/** The lines above the prompt that say what a held message is waiting for. */
async function showHold($: $T, phase: CacheClockHold['phase'] | null): Promise<void> {
  const run = compactRun
  const now = await nowOf($)
  const text = L.collapse(run?.raw[0] ?? '')
  const hold = phase && run ? { phase, since: run.savedAt, now, text: text.length > 90 ? `${text.slice(0, 89)}…` : text, count: run.held.length } : null
  view = { ...view, hold }
  await publish($, { view: true })
}

/**
 * The compaction is done. The app now lets go of a message typed meanwhile, so wait a moment for it: the two
 * then go in as one, in order, with nothing refused. True when that happened.
 */
async function joinedLate($: $T, run: CompactRun): Promise<boolean> {
  run.ready = true
  try {
    const began = await nowOf($)
    while (!run.joined) {
      const waited = (await nowOf($)) - began
      if (!run.joined && (waited >= L.JOIN_MAX_MS || (waited >= L.JOIN_WAIT_MS && run.arriving === 0))) {
        // In the same breath as the check: a message a moment later must not take the text along as well.
        run.ready = false
        run.sending = true
        return false
      }
      await $.clock.sleep(250)
    }
    // The app may never confirm (see sendRun); the message is in its hands by then.
    return await Promise.race([run.joined, $.clock.sleep(L.SEND_CONFIRM_MS).then(() => true)])
  } catch {
    return run.joined !== null // no clock any more: the wait is over
  }
}

/** The person's message takes the held text along: one message, theirs last, with its own attachments. */
async function join($: $T, run: CompactRun, e: PromptSubmitInput, pass: Pass): Promise<PromptSubmitResult> {
  let done: (ok: boolean) => void = () => undefined
  run.joined = new Promise(resolve => {
    done = resolve
  })
  try {
    await saveHeld($, run, 'sending')
    const r = await pass({ ...e, text: [...run.held, e.text].join('\n\n') })
    done(r.drop === undefined)
    return r
  } catch (err) {
    done(false)
    throw err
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
async function onceInBox($: $T, text: string): Promise<void> {
  try {
    const box = (await $.prompt.read()).text.trim()
    if (box !== text.trim() && L.boxWithout(box, [text]) === '') await $.prompt.fill({ text, mode: 'replace' })
  } catch {
    // it stays as it is
  }
}

/**
 * Puts every held message in the box, with any that arrives while it does so. A chat that is not on
 * screen has no box to fill: then the message stays on disk and the mod says so. True when the box took it.
 */
async function putBack($: $T, run: CompactRun, why: string): Promise<boolean> {
  let n: number
  let filled = false
  // Something the person has typed meanwhile stays, below the message.
  let draft = ''
  try {
    const box = (await $.prompt.read()).text.trim()
    const rest = L.boxWithout(box, [...run.held, ...run.raw]) ?? box
    if (rest && ![...run.held, ...run.raw].some(t => t.includes(rest))) draft = rest
  } catch {
    draft = ''
  }
  do {
    n = run.held.length
    try {
      const text = [...run.held, ...(draft ? [draft] : [])].join('\n\n')
      filled = (await $.prompt.fill({ text, mode: 'replace' })).isFilled
    } catch {
      filled = false
    }
  } while (run.held.length !== n)
  if (filled) {
    await dropHeld($, run.path)
    toast($, `${why} Your message was NOT sent. It is back in the prompt box: press Enter to send it.`, 15_000)
  } else {
    await saveHeld($, run, 'waiting')
    await log($, `the prompt box did not take the message; kept in ${run.path}`)
    toast($, `${why} Your message was NOT sent. It is kept and is tried again when this chat is next opened.`, 15_000)
  }
  return filled
}

/** Hands one text to the app; a refusal is tried again twice. Throws when it is still refused. */
async function submitText($: $T, text: string): Promise<void> {
  for (let i = 0; ; i++) {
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

/**
 * Sends one message that arrived after the held text was handed over. The app holds a message typed
 * during a compaction and lets it go just as the compaction ends, so this is the usual case, not a
 * rare one (seen live 2026-12-22: three of three such messages were dropped and logged as sent).
 */
async function sendLate($: $T, run: CompactRun, text: string, raw: string): Promise<void> {
  try {
    await submitText($, text)
    endRun($, run) // the held one went in before it
    await log($, 'late message sent after the held one')
    await clearBox($, [text, raw])
  } catch (err) {
    await log($, `late message not sent (${L.errText(err)})`)
    // One list for both: whichever of the two could not go in ends up in the box, the other already went.
    const left: CompactRun = { held: run.unsent ? [...run.held, text] : [text], raw: [raw], arriving: 0, ready: false, joined: null, sending: true, unsent: false, savedAt: run.savedAt, path: run.path }
    await putBack($, left, 'cache-clock could not send your last message.')
  }
}

/** The compaction is settled (or given up): the held messages go in, whatever happened before. */
async function sendRun($: $T, run: CompactRun, how: string): Promise<void> {
  void showHold($, 'sending')
  if (await joinedLate($, run)) {
    await dropHeld($, run.path)
    await log($, `${how}; held message sent together with one typed meanwhile (${run.held.length + 1} messages)`)
    await clearBox($, run.raw)
    return
  }
  // From here a new message takes the late road, never the closed list.
  run.ready = false
  run.sending = true
  const text = run.held.join('\n\n')
  const sent = run.held.length
  // When the app joins two waiting messages into one turn it may never confirm the first (seen live
  // 2026-12-22). The run must end all the same, or every later message would count as "compacting".
  const release = $.clock.after(L.SEND_CONFIRM_MS, () => {
    endRun($, run)
    void dropHeld($, run.path)
  })
  try {
    await saveHeld($, run, 'sending')
    await submitText($, text)
    await dropHeld($, run.path)
    await log($, `${how}; held message sent (${sent} message${sent === 1 ? '' : 's'})`)
    await clearBox($, [text, ...run.raw])
  } catch (err) {
    release.cancel()
    run.unsent = true
    await log($, `${how}, but sending failed (${L.errText(err)})`)
    await putBack($, run, 'cache-clock could not send your message.')
  } finally {
    release.cancel()
  }
}

// ---------------------------------------------------------------- compact, wait for the network, try again

/** One compaction. Never throws. */
async function compactOnce($: $T, instructions: string, before: number): Promise<{ ok: boolean; how: string }> {
  const seen = compactionsSeen
  try {
    const r = await $.session.compact({ instructions })
    if (r.skip !== undefined) return { ok: false, how: `skipped: ${r.skip}` }
    // The mod's own compaction need not pass its own hook: do the bookkeeping here then.
    if (compactionsSeen === seen) await onCompacted($, r.tokensAfter)
    return { ok: true, how: 'session compaction' }
  } catch (err) {
    const why = L.errText(err)
    if (L.isNetworkFailure(why) || L.isCancelled(why)) return { ok: false, how: why }
    await log($, `session compaction refused (${why}); running /compact`)
  }
  const seenBefore = compactionsSeen
  const outcome = await viaCommand($, instructions, before)
  waiter = null
  // A compaction that finished after the wait ran out still counts (seen live 2026-12-18: a big
  // chat on a busy machine took 5 min 16 s to 5 min 25 s and compacted).
  const lateButDone = outcome === 'timeout' && compactionsSeen > seenBefore
  const ok = outcome === 'compacted' || outcome === 'shrunk' || lateButDone
  return { ok, how: lateButDone ? '/compact: compacted after the 5-minute wait' : `/compact: ${outcome}` }
}

/** Checks the connection with a one-word request until it answers. False after 12 hours without. */
async function waitForNetwork($: $T, run: CompactRun): Promise<boolean> {
  const began = await nowOf($)
  for (let i = 0; ; i++) {
    const elapsed = (await nowOf($)) - began
    if (elapsed >= L.HELD_SEND_MAX_MS) return false
    await $.clock.sleep(L.netDelay(i, elapsed))
    if (compactRun !== run) return false
    try {
      const r = await Promise.race([
        $.model.complete({ model: 'haiku', prompt: 'Reply with OK.', maxTokens: 5, timeoutMs: 20_000 }),
        $.clock.sleep(45_000).then(() => null),
      ])
      if (r === null) continue
      if (r.isAnswered) return true
      // Any answer that is not about the network means the service was reached.
      if (r.reason === 'empty-reply') return true
      if (r.reason === 'api-error' && !L.isNetworkFailure(`api error ${r.status ?? 0}`)) return true
    } catch {
      // not back yet
    }
  }
}

async function runCompaction($: $T, instructions: string, before: number): Promise<void> {
  const run = compactRun
  if (!run) return
  let how = ''
  try {
    const seen = compactionsSeen
    let ok = false
    for (let n = 1; !ok; n++) {
      const r = await compactOnce($, instructions, before)
      how = r.how
      if (compactRun !== run) return // another chat took this one's place (/clear); the file keeps the message
      // A compaction by any road counts: the person may have typed /compact while this one waited.
      ok = r.ok || compactionsSeen > seen
      if (ok) break
      await log($, `compaction failed (${how}), try ${n}`)
      if (L.isCancelled(how)) {
        await putBack($, run, 'The compaction was stopped.')
        return
      }
      if (!L.isNetworkFailure(how) || n >= L.COMPACT_TRIES) break
      void showHold($, 'offline')
      $.ui.status('Connection lost. Your message is kept: the chat is compacted and the message sent once the connection is back.')
      const back = await waitForNetwork($, run)
      $.ui.status(undefined)
      if (compactRun !== run) return
      void showHold($, 'compacting')
      if (!back) {
        await log($, 'no connection for 12 hours; stopped trying')
        await putBack($, run, 'No connection for 12 hours.')
        return
      }
      ok = compactionsSeen > seen
      await log($, 'the connection is back; compacting again')
    }
    if (ok) {
      lastCompactionAt = await nowOf($)
      await sendRun($, run, `compacted (${how})`)
    } else {
      // Compacting saves money; the message matters more. It goes in as it would have without the mod.
      toast($, `cache-clock could not compact this chat (${L.collapse(how).slice(0, 120)}), so your message goes to the full chat.`, 15_000)
      await sendRun($, run, `not compacted (${how})`)
    }
  } catch (err) {
    await log($, `compaction run error: ${L.errText(err)}`)
    if (!run.sending) await sendRun($, run, 'not compacted (error in the mod)')
  } finally {
    endRun($, run)
    waiter = null
  }
}

/** A message held when the app closed or the mod was restarted: carry on with it. */
async function recoverHeld($: $T): Promise<void> {
  try {
    const path = await heldPath($)
    if (!path || compactRun || !(await $.fs.exists(path))) return
    const saved = L.parseHeld(String(await $.fs.read(path)))
    if (!saved) {
      await log($, 'a kept message could not be read; removed')
      await dropHeld($, path)
      return
    }
    const run: CompactRun = { held: saved.held, raw: saved.raw, arriving: 0, ready: false, joined: null, sending: false, unsent: false, savedAt: saved.savedAt, path }
    const scan = await scanTranscript($).catch(() => null)
    const age = (await nowOf($)) - saved.savedAt
    // Old, half sent, or the chat has moved on since: the person decides.
    if (saved.phase === 'sending' || age > L.HELD_SEND_MAX_MS || (scan && scan.lastAssistantMs > saved.savedAt && scan.lastAssistantMs > scan.lastBoundaryMs)) {
      await log($, `a kept message from ${L.coldAgo(age)} is offered back (${saved.phase})`)
      // The prompt box may not be there yet while the chat opens.
      $.clock.after(3_000, () => void putBack($, run, 'A message you sent before the app closed may not have gone in.'))
      return
    }
    compactRun = run
    void showHold($, 'compacting')
    await log($, 'a message held when the app closed: carrying on with it')
    toast($, 'cache-clock kept a message from before the app closed and is sending it now.', 8_000)
    const done = view.off || (!!scan && scan.lastBoundaryMs > saved.savedAt)
    $.clock.after(3_000, () => {
      if (compactRun !== run) return
      if (done) void sendRun($, run, 'compacted before the app closed').finally(() => endRun($, run))
      else void runCompaction($, L.compactInstructions(run.raw.join('\n\n')), clock.tokens)
    })
  } catch (err) {
    await log($, `kept message could not be recovered: ${L.errText(err)}`)
  }
}

type Pass = (x?: PromptSubmitInput) => Promise<PromptSubmitResult>

async function holdAndCompact($: $T, e: PromptSubmitInput, pass: Pass, before: number): Promise<PromptSubmitResult> {
  const saved = await holdAttachments($, e)
  if (saved === null) return pass()
  const run: CompactRun = { held: [e.text + L.heldNote(saved)], raw: [e.text], arriving: 0, ready: false, joined: null, sending: false, unsent: false, savedAt: await nowOf($), path: await heldPath($) }
  compactRun = run
  void showHold($, 'compacting')
  await saveHeld($, run, 'waiting')
  const instructions = L.compactInstructions(e.text)
  // The real size, not the one a live test pretends: a smaller chat afterwards is how a compaction is recognised.
  const size = (await liveTokens($)) ?? before
  $.clock.after(300, () => void runCompaction($, instructions, size))
  // The app puts a stopped message back in the box. It is kept and shown above the box, so there it only invites
  // sending it twice.
  for (const wait of [700, 3_000]) $.clock.after(wait, () => void (compactRun === run ? clearBox($, [e.text]) : undefined))
  return { drop: 'cache-clock: compacting this big chat first; your message follows as soon as that is done, usually in 1 to 3 minutes. No need to send it again.' }
}

async function compactFirst($: $T, e: PromptSubmitInput, pass: Pass): Promise<PromptSubmitResult> {
  const run = compactRun
  if (run) {
    if (run.ready && !run.joined && !run.raw.some(t => t.trim() === e.text.trim())) return join($, run, e, pass)
    // The held text is going in with another message: this one follows it as usual.
    if (run.joined) return pass()
    // The same words again (sent twice because nothing seemed to happen): once is enough.
    if (!run.sending && !e.attachments?.length && run.raw.some(t => t.trim() === e.text.trim())) {
      await log($, 'the same message was sent again while it waits; kept once')
      $.clock.after(700, () => void clearBox($, [e.text]))
      return { drop: 'cache-clock: this message is already kept and goes in as soon as the chat is compacted.' }
    }
    const saved = await holdAttachments($, e)
    if (saved === null) return pass()
    // Saving takes time, so look again: the run may have ended, or handed its messages over, meanwhile.
    if (compactRun !== run || run.joined) return pass()
    if (run.ready) return join($, run, e, pass)
    const text = e.text + L.heldNote(saved)
    if (run.sending) {
      const raw = e.text
      $.clock.after(0, () => void sendLate($, run, text, raw))
      return { drop: 'cache-clock: the chat has just compacted; this message goes in right after the first.' }
    }
    run.held.push(text)
    run.raw.push(e.text)
    void showHold($, 'compacting')
    await saveHeld($, run, 'waiting')
    await log($, 'message queued behind the running compaction')
    return { drop: 'cache-clock: the chat is compacting; this message is queued and will be sent together with the first.' }
  }
  const now = await nowOf($)
  const forced = await autotestArmed($, now)
  let selftest = false
  try {
    selftest = (await $.env.get('CACHE_CLOCK_SELFTEST')) === 'compact'
  } catch {
    selftest = false
  }
  if (!forced && (compactionRunning || (lastCompactionAt > 0 && now - lastCompactionAt < L.COMPACT_QUIET_MS))) return pass()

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
  if (plan === 'send') return pass()

  if (!forced && !selftest) {
    const scan = await scanTranscript($).catch(() => null) // the failure is already logged
    if (L.alreadyCompacted({ seenCompactionAt: lastCompactionAt, realReplyEnd: clock.realReplyEnd, scan })) {
      await log($, `skipped compaction: already compacted with no reply since (${state.cold ? 'cold' : 'warm'}, ${L.kTokens(state.tokens)})`)
      return pass()
    }
  }

  const where = `${state.cold ? `cold ${L.coldAgo(state.ageMs)}` : 'warm'}, ${L.kTokens(state.tokens)} tokens`
  if (plan === 'offer') {
    let label: string | undefined
    try {
      // On a lost connection this may never settle; the message must not wait for it.
      label = await Promise.race([
        $.model.classify(e.text.slice(0, L.CLASSIFY_MAX_CHARS), [L.LABEL_NEW, L.LABEL_CONTINUES]),
        $.clock.sleep(L.CLASSIFY_WAIT_MS).then((): never => {
          throw new Error('no answer')
        }),
      ])
    } catch (err) {
      await log($, `compact offer skipped (${where}): classifier failed: ${L.errText(err)}`)
      return pass()
    }
    if (label !== L.LABEL_NEW) {
      await log($, `no compact offer (${where}): classifier said ${label ?? 'nothing'}`)
      return pass()
    }
    let choice = L.OPT_AS_IS
    try {
      choice = await $.ui.ask(L.offerQuestion(state), { options: [L.OPT_COMPACT, L.OPT_AS_IS, L.OPT_NEW_CHAT], header: L.ASK_HEADER })
    } catch {
      choice = L.OPT_AS_IS // dismissed
    }
    await log($, `compact offer (${where}): classifier ${label}, choice: ${choice}`)
    if (choice === L.OPT_NEW_CHAT) {
      const text = e.text
      $.clock.after(500, () => void $.prompt.fill({ text, mode: 'replace' }).catch(() => undefined))
      $.clock.after(2_500, () => void onceInBox($, text))
      return { drop: 'Not sent. Your message is back in the prompt box so you can copy it into a new chat.' }
    }
    if (choice !== L.OPT_COMPACT) return pass()
  } else {
    await log($, `automatic compaction (${where})${forced ? ' [autotest]' : selftest ? ' [selftest]' : ''}`)
  }
  return holdAndCompact($, e, pass, state.tokens)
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
      if (newSid !== sid || !compactRun) {
        compactionRunning = false
        compactRun = null
        waiter = null
        $.ui.status(undefined)
      }
      sid = newSid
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
      switchTimer = $.clock.every(SWITCH_POLL_MS, () => void refreshSwitches($))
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
    await publish($, { view: true })
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    // A ping's own tool tries and helper agents carry an agentId.
    if (view.off || e.agentId !== undefined || !view.working) return next(e)
    openTools++
    try {
      // The request that asked for this tool has just read the cache: its hour counts from here.
      const now = await nowOf($)
      clock = { ...clock, lastReplyEnd: now }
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
      r = await next(e)
    } catch (err) {
      // A cut connection ends the compaction here, at once (measured 2026-12-22): do not wait it out.
      // The command that asked for it answers about a second later and says more, so that goes first.
      const why = L.errText(err)
      if (isMain) compactionsFailed++
      if (isMain) $.clock.after(L.COMMAND_SAYS_MS, () => settle(why))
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
      if (e.command || e.turnId !== undefined) return pass()
      return await compactFirst($, e, pass)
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
      const { Box, Text } = $.ui.resolve(e)
      const lines = L.holdLines(v.hold)
      return (
        <Box flexDirection="column">
          <Text color="suggestion">{lines.head}</Text>
          <Text>{lines.message}</Text>
          <Text dimColor>{lines.tip}</Text>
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
