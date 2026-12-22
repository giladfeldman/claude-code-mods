// cache-clock: pure functions (no `$`), tested in logic.test.ts.

import type { CacheClockClock, CacheClockHold, CacheClockMode, CacheClockPing, CacheClockTtlSource, CacheClockWarm } from '../types'

// ---------------------------------------------------------------- constants

export const SEC = 1_000
export const MIN = 60 * SEC
export const HOUR = 60 * MIN

export const TTL_5M = 5 * MIN
export const TTL_1H = HOUR
export const TTL_DEMO = 60 * SEC

export const MANUAL_LEAD_MS = 45 * SEC
export const AUTO_PING_AGE_MS = 50 * MIN
export const MANUAL_MAX_MS = 2 * HOUR
export const MANUAL_MAX_PINGS = 30
export const AUTO_IDLE_MS = 3 * HOUR
export const PILOT_SPAN_MS = 8 * HOUR
export const PING_TIMEOUT_MS = 2 * MIN
export const RETRY_MS = 20 * SEC
export const MAX_FAILURES = 3
export const SLEEP_GAP_MS = 2 * MIN

export const SIZE_CAP = 300_000
export const BIG_CHAT = 150_000
export const AUTO_COMPACT_AT = 200_000
export const OFFER_COLD_AT = 100_000
export const OFFER_WARM_AT = 250_000
export const OFFER_MIN_WORDS = 6
export const COMPACT_QUIET_MS = 10 * MIN
export const CLASSIFY_MAX_CHARS = 2_000
export const INSTRUCTION_MSG_CHARS = 1_500
export const COMPACT_WAIT_MS = 5 * MIN
/** How long the failed /compact has to say why, before the error itself is taken. */
export const COMMAND_SAYS_MS = 3 * SEC
/** And how long after a turn that ended without a compaction. */
export const TURN_SAYS_MS = 5 * SEC
/** The longest wait for a /compact that is visibly still running. */
export const COMPACT_MAX_MS = 20 * MIN
/** How long a second message waits for the decision on the one before it (inside a hook's own 10 s). */
export const DECIDE_WAIT_MS = 6 * SEC
/** The kept file is touched this often while its message waits; untouched for the longer time, nobody has it. */
export const BEAT_MS = 15 * SEC
export const BEAT_STALE_MS = 40 * SEC
/** Compactions tried for one held message when the connection keeps cutting them off. */
export const COMPACT_TRIES = 3
/** Waiting for the network: checks at 5, 10, 20, then every 30 s; every 5 minutes after half an hour. */
export const NET_BACKOFF_MS = [5 * SEC, 10 * SEC, 20 * SEC, 30 * SEC]
export const NET_FAST_MS = 30 * MIN
export const NET_SLOW_MS = 5 * MIN
/** A held message older than this is not sent on its own any more. */
export const HELD_SEND_MAX_MS = 12 * HOUR
/** Pauses before the held message is handed to the app again after a refusal. */
export const RESEND_MS = [2 * SEC, 10 * SEC]
/** The longest a message waits for the "new task?" check. */
export const CLASSIFY_WAIT_MS = 20 * SEC
/** Between tries when the network keeps a ping from getting out and the cache is still warm. */
export const NET_RETRY_MS = MIN
/** How long the app gets to confirm the held message before a new message is treated as usual again. */
export const SEND_CONFIRM_MS = 30_000
/** After that long the same words again are a new message, whether or not the app has confirmed the first. */
export const UNCONFIRMED_MS = 10 * 60_000
/**
 * How long the held message waits, once the chat is compacted, for one the app has been holding: a message
 * typed during a compaction is let go about half a second after it ends (seen live 2026-12-22).
 */
export const JOIN_WAIT_MS = 4_000
/** The longest it waits for a message that is on its way through the hooks. */
export const JOIN_MAX_MS = 20_000
export const SHRINK_RATIO = 0.6
export const HELD_MAX_AGE_MS = 7 * 24 * HOUR
/** A kept message (not only its attachments) stays longer: it was never sent. */
export const HELD_TEXT_MAX_AGE_MS = 90 * 24 * HOUR
export const WHY_MAX = 160
export const LOG_KEEP = 200

/** The line under a big cold chat. */
export const BIG_COLD_LINE =
  'A big chat gone cold: start new work here and you are offered to compact first; if you are done here, move the work to a fresh chat.'

export const PING_PROMPT =
  'Keep-alive check from the cache-clock mod, no work needed: you have no tools here. Reply with the single word OK, straight away.'

export const LABEL_NEW = 'starts a new task'
export const LABEL_CONTINUES = 'continues or resumes earlier work'

export const OPT_COMPACT = 'Compact first, then send'
export const OPT_AS_IS = 'Send as is'
export const OPT_NEW_CHAT = "Don't send, I'll start a new chat"
export const ASK_HEADER = 'Compact?'

// ---------------------------------------------------------------- small formatters

/** What `changeShared` needs from the disk. */
export type SharedFile = {
  /** The file's version and text; version 0 when there is no file. */
  read: () => Promise<{ version: number; text: string }>
  /** Writes only while the file stands at that version; false when somebody else got there first. */
  write: (text: string, ifVersion: number) => Promise<boolean>
  sleep: (ms: number) => Promise<unknown>
}

/**
 * Changes a file that several chats write. Reading and writing it whole lost the line of whoever came second;
 * a write that finds the file changed is now done again on the new text (measured 2026-12-23: 3 programs, 120
 * lines at once, none lost). False when it never got its turn.
 */
export async function changeShared(file: SharedFile, change: (old: string) => string, tries = 40): Promise<boolean> {
  let errors = 0
  for (let i = 0; i < tries; i++) {
    try {
      const { version, text } = await file.read()
      if (await file.write(change(text), version)) return true
    } catch {
      // Being written, or just removed: look again at once. A disk that keeps refusing is given up.
      if (++errors >= 5) return false
      continue
    }
    await file.sleep(15 + Math.floor(Math.random() * 60))
  }
  return false
}

/** The home folder from an installed copy's path (the part before `/.claude/plugins/`), or ''. */
export function homeFromRoot(root: string): string {
  const p = root.replace(/\\/g, '/')
  const i = p.indexOf('/.claude/plugins/')
  return i > 0 ? p.slice(0, i) : ''
}

export function mmss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function kTokens(tokens: number): string {
  return `${Math.round(Math.max(0, tokens) / 1000)}k`
}

/** "just now" / "N min ago" / "N h ago". */
export function coldAgo(ms: number): string {
  if (ms < MIN) return 'just now'
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min ago`
  return `${Math.floor(ms / HOUR)} h ago`
}

export function ttlLabel(ttlMs: number, source: CacheClockTtlSource): string {
  if (source === 'demo') return '60 s demo cache, this chat only'
  const len = ttlMs >= TTL_1H ? '1 hour cache' : ttlMs >= TTL_5M ? '5 min cache' : `${Math.round(ttlMs / 1000)} s cache`
  return source === 'detected' ? `${len}, as Anthropic's last reply set it` : `${len}, a guess until the first reply`
}

export function bar(fraction: number, cells = 20): string {
  const f = Math.min(1, Math.max(0, fraction))
  const full = Math.round(f * cells)
  return '█'.repeat(full) + '░'.repeat(cells - full)
}

export type Tone = 'success' | 'warning' | 'error'

/** Green above half, amber below half, red in the last 60 s. */
export function warmTone(remainingMs: number, ttlMs: number): Tone {
  if (remainingMs <= 60 * SEC) return 'error'
  if (remainingMs > ttlMs / 2) return 'success'
  return 'warning'
}

export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length
}

export function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** UTC ISO to the second: 2026-12-13T10:00:00Z. */
export function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** A file-name-safe timestamp: 20261213T100000123Z. */
export function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:.]/g, '')
}

export function errText(err: unknown): string {
  return collapse(err instanceof Error ? err.message : String(err)).slice(0, 200)
}

// ---------------------------------------------------------------- switches

export type Switches = { off: boolean; hidden: boolean; autowarm: boolean }
export const NO_SWITCHES: Switches = { off: false, hidden: false, autowarm: true }

/** Reads switches.json; throws on broken JSON (the caller keeps what it had). */
export function parseSwitches(json: string): Switches {
  const data: unknown = JSON.parse(json)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('switches.json is not an object')
  const o = data as Record<string, unknown>
  return {
    off: o['cache-clock'] === false,
    hidden: o['cache-clock:hidden'] === true,
    autowarm: o['cache-clock:autowarm'] !== false,
  }
}

/**
 * The switches file with one key changed (`undefined` removes it), pretty-printed.
 * Returns null when the existing file is broken, so nobody else's keys are lost.
 */
export function setSwitchKey(existing: string | null, key: string, value: unknown): string | null {
  let o: Record<string, unknown> = {}
  if (existing !== null && existing.trim() !== '') {
    try {
      const data: unknown = JSON.parse(existing)
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null
      o = { ...(data as Record<string, unknown>) }
    } catch {
      return null
    }
  }
  if (value === undefined) delete o[key]
  else o[key] = value
  return `${JSON.stringify(o, null, 2)}\n`
}

// ---------------------------------------------------------------- transcript

export type Scan = { ttlMs: number | null; lastAssistantMs: number; lastBoundaryMs: number }

/** Parses transcript_scan.py's output. Throws when it is not the expected JSON. */
export function parseScan(stdout: string): Scan {
  const o = JSON.parse(stdout) as Record<string, unknown>
  if (!o || typeof o !== 'object') throw new Error('scan output is not an object')
  if (typeof o.error === 'string') throw new Error(o.error)
  const ttl = o.ttl === '1h' ? TTL_1H : o.ttl === '5m' ? TTL_5M : null
  const t = (v: unknown) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : 0)
  return { ttlMs: ttl, lastAssistantMs: t(o.lastAssistantTs), lastBoundaryMs: t(o.lastBoundaryTs) }
}

// ---------------------------------------------------------------- clock

export function emptyClock(): CacheClockClock {
  return { lastReplyEnd: 0, realReplyEnd: 0, ttlMs: TTL_5M, ttlSource: 'default', detectedTtlMs: null, tokens: 0, now: 0 }
}

export function expiresAt(c: CacheClockClock): number {
  return c.lastReplyEnd + c.ttlMs
}

export function isCold(c: CacheClockClock, now: number): boolean {
  return c.lastReplyEnd > 0 && now >= expiresAt(c)
}

// ---------------------------------------------------------------- keep warm

export function newWarm(mode: CacheClockMode, now: number, lastPersonMsgAt: number, realReplyEnd: number): CacheClockWarm {
  return {
    mode,
    startedAt: now,
    pings: 0,
    failures: 0,
    retryAt: 0,
    lastPingAt: 0,
    sending: false,
    last: null,
    lastPersonMsgAt,
    msgSincePing: false,
    prevOk: false,
    prevSize: -1,
    pilotSince: realReplyEnd || now,
  }
}

/** Why a start is refused, or null when it may start. */
export function startRefusal(mode: CacheClockMode, c: CacheClockClock, now: number): string | null {
  if (c.lastReplyEnd === 0) return 'There has been no reply in this chat yet, so there is no cache to keep warm. It can start after the first reply.'
  if (mode !== 'manual' && c.ttlMs < TTL_1H)
    return 'Auto keep warm needs a 1-hour cache; this chat has a shorter one. Use manual keep warm (/keepwarm) instead.'
  if (isCold(c, now))
    return 'The cache is already cold: a ping now would re-write the whole chat at full price. Keep warm can start after the next reply.'
  if (c.tokens >= SIZE_CAP)
    return `This chat is at ${kTokens(c.tokens)} tokens and about to compact, so keep warm stays off. Use /compact or start a new chat.`
  return null
}

/** When the next ping is due. */
export function nextDue(w: CacheClockWarm, c: CacheClockClock): number {
  if (w.retryAt > 0) return w.retryAt
  return w.mode === 'manual' ? expiresAt(c) - MANUAL_LEAD_MS : c.lastReplyEnd + AUTO_PING_AGE_MS
}

export type TickInput = {
  now: number
  /** The previous tick's time; 0 for the first tick after a load or a (re)start of the timer. */
  lastTickAt: number
  off: boolean
  hidden: boolean
  autowarm: boolean
  warm: CacheClockWarm
  clock: CacheClockClock
  working: boolean
  /** A tool of the main chat is open: a question waiting for the person, a permission, a long command. */
  inTool: boolean
  inFlight: boolean
}

export type StopReason = { why: string; restart: string }
export type TickAction = { kind: 'stop'; reason: StopReason } | { kind: 'ping' } | { kind: 'wait' }

const RESTART_BUTTON = 'Press "Keep warm" or type /keepwarm to start again.'

/** One tick's decision. Stop rules come first, then the busy guards, then the due time. */
export function decideTick(t: TickInput): TickAction {
  const { now, warm: w, clock: c } = t
  const stop = (why: string, restart = RESTART_BUTTON): TickAction => ({ kind: 'stop', reason: { why, restart } })
  if (t.lastTickAt > 0 && now - t.lastTickAt > SLEEP_GAP_MS) return stop('the computer slept or hibernated')
  if (t.off) return stop('the mod was turned off', 'Turn cache-clock on in /mods, then start keep warm again.')
  if (t.hidden && w.mode !== 'pilot') return stop('the clock was hidden', 'Type /cacheclock show, then start keep warm again.')
  if (w.mode === 'pilot' && !t.autowarm) return stop('the pilot switch is off')
  if (w.mode === 'manual') {
    if (now - w.startedAt >= MANUAL_MAX_MS) return stop('it ran for its 2-hour limit')
    if (w.pings >= MANUAL_MAX_PINGS) return stop(`it sent its ${MANUAL_MAX_PINGS}-ping limit`)
  }
  if (w.mode === 'auto' && now - (w.lastPersonMsgAt || w.startedAt) >= AUTO_IDLE_MS)
    return stop('3 hours passed since your last message', 'Press "Auto keep warm" or type /keepwarm auto to start again.')
  if (w.mode === 'pilot' && now - w.pilotSince >= PILOT_SPAN_MS) return stop('8 hours passed since the last reply')
  // Failures the network explains go on until the cache runs out (the rule below).
  if (w.failures >= MAX_FAILURES && !isNetworkFailure(w.last?.error ?? '')) return stop(`${MAX_FAILURES} pings in a row failed`)
  if (c.tokens >= SIZE_CAP) return stop(`the chat reached ${kTokens(c.tokens)} tokens and is about to compact`, 'Use /compact or start a new chat.')
  // Busy guards: only after every stop rule, so a stuck flag never keeps keep warm alive.
  if (t.inFlight || w.sending) return { kind: 'wait' }
  // While a tool is open no request is running and the cache ages. 18 of 18 traced silences of keep warm were a
  // question left unanswered (2026-12-23); a ping then reads the whole chat from the cache as usual.
  if (t.working && !t.inTool) return { kind: 'wait' }
  if (now < nextDue(w, c)) return { kind: 'wait' }
  if (now >= expiresAt(c))
    return stop(
      w.failures > 0 ? 'a ping failed and the cache ran out before the retry' : 'the cache was already cold when a ping was due',
      'Keep warm can start again after the next reply.',
    )
  return { kind: 'ping' }
}

export type PingOutcome =
  | { kind: 'ok'; usage: { read: number; write: number; input: number; out: number } }
  | { kind: 'failed'; error: string }
  | { kind: 'nothing-to-fork' }

export type PingApplied = { warm: CacheClockWarm; lastReplyEnd: number; stop: StopReason | null; ping: CacheClockPing }

/** Folds a ping's outcome into the run. `startAt` is when the ping was sent, `now` when its outcome was known. */
export function applyPing(w: CacheClockWarm, c: CacheClockClock, outcome: PingOutcome, startAt: number, now = startAt): PingApplied {
  const n = w.pings + 1
  if (outcome.kind === 'nothing-to-fork') {
    const ping: CacheClockPing = { n, ok: false, read: 0, write: 0, input: 0, out: 0, error: 'nothing to fork' }
    return {
      warm: { ...w, sending: false, pings: n, lastPingAt: startAt, last: ping },
      lastReplyEnd: c.lastReplyEnd,
      stop: { why: 'no reply to keep warm yet', restart: 'Keep warm can start after the next reply.' },
      ping,
    }
  }
  if (outcome.kind === 'failed') {
    const failures = w.failures + 1
    // A ping the network stopped cost nothing and the cache may outlive the drop: keep trying while it is warm.
    const waits = failures >= MAX_FAILURES && isNetworkFailure(outcome.error) && now + NET_RETRY_MS < expiresAt(c)
    const ping: CacheClockPing = { n, ok: false, read: 0, write: 0, input: 0, out: 0, error: outcome.error || 'failed' }
    return {
      warm: { ...w, sending: false, pings: n, failures, retryAt: now + (waits ? NET_RETRY_MS : RETRY_MS), lastPingAt: startAt, last: ping, prevOk: false },
      lastReplyEnd: c.lastReplyEnd,
      stop: failures >= MAX_FAILURES && !waits ? { why: `${MAX_FAILURES} pings in a row failed (last: ${ping.error})`, restart: RESTART_BUTTON } : null,
      ping,
    }
  }
  const u = outcome.usage
  const ping: CacheClockPing = { n, ok: true, read: u.read, write: u.write, input: u.input, out: u.out, error: '' }
  const size = u.read + u.write + u.input
  let stop: StopReason | null = null
  if (w.mode === 'auto' && w.prevOk && !w.msgSincePing && size === w.prevSize)
    stop = { why: 'two pings in a row found the chat unchanged with no message from you (abandoned)', restart: 'Press "Auto keep warm" or type /keepwarm auto to start again.' }
  if (!stop && w.mode === 'manual' && n >= MANUAL_MAX_PINGS) stop = { why: `it sent its ${MANUAL_MAX_PINGS}-ping limit`, restart: RESTART_BUTTON }
  return {
    warm: { ...w, sending: false, pings: n, failures: 0, retryAt: 0, lastPingAt: startAt, last: ping, prevOk: true, prevSize: size, msgSincePing: false },
    lastReplyEnd: Math.max(c.lastReplyEnd, startAt),
    stop,
    ping,
  }
}

/** Folds in the answer of a ping that came after it had been given up. Null when a newer ping has gone out since. */
export function applyLatePing(w: CacheClockWarm, c: CacheClockClock, outcome: PingOutcome, startAt: number): PingApplied | null {
  if (outcome.kind !== 'ok' || w.lastPingAt !== startAt || w.sending) return null
  // The same ping, not one more.
  return applyPing({ ...w, pings: w.pings - 1 }, c, outcome, startAt)
}

/** The lines above the prompt while a message waits for a compaction. */
export function holdLines(h: CacheClockHold): { head: string; message: string; tip: string } {
  const what = h.phase === 'offline' ? 'No connection' : h.phase === 'sending' ? 'Sending your message' : 'Compacting this chat first'
  const kept = h.phase === 'offline' ? 'your message is kept and goes in once the connection is back' : h.phase === 'sending' ? 'it goes in now' : 'your message is kept and goes in right after'
  return {
    head: `${what} (${mmss(h.now - h.since)}): ${kept}.`,
    message: `Kept${h.count > 1 ? ` (${h.count} messages)` : ''}: "${h.text}"`,
    tip: 'You can already send more: it is added to the kept message. No need to send anything twice.',
  }
}

/** Where a text stands in the box. A short one must be a block of its own: "yes" is also part of a draft. */
function placesOf(box: string, t: string): number[] {
  const at: number[] = []
  for (let i = box.indexOf(t); i >= 0; i = box.indexOf(t, i + t.length)) if (t.length >= 20 || isBlock(box, i, t.length)) at.push(i)
  return at
}

function isBlock(box: string, at: number, length: number): boolean {
  return /(^|\n[ \t]*\n)\s*$/.test(box.slice(0, at)) && /^\s*($|\n[ \t]*\n)/.test(box.slice(at + length))
}

function cutOut(box: string, at: number, length: number): string {
  const [left, right] = [box.slice(0, at), box.slice(at + length)]
  if (!isBlock(box, at, length)) return left + right
  return [left.trimEnd(), right.trimStart()].filter(x => x !== '').join('\n\n')
}

/**
 * What the prompt box should hold once texts in it have been sent: the box without them. Null when the box holds
 * none of them. The app puts a message a hook stopped back in the box, sometimes twice, and next to whatever is
 * there (seen live 2026-12-23).
 */
export function boxWithout(box: string, texts: readonly string[]): string | null {
  let rest = box
  let hit = false
  for (const t of texts.map(x => x.trim()).filter(x => x !== '').sort((a, b) => b.length - a.length)) {
    for (const at of placesOf(rest, t).reverse()) {
      rest = cutOut(rest, at, t.length)
      hit = true
    }
  }
  return hit ? rest.trim() : null
}

/** The box with these messages in it once each, when the app has put its own copy of one next to the mod's; else null. */
export function boxOnce(box: string, items: readonly HeldItem[]): string | null {
  const mine = items.map(boxText).join('\n\n')
  const raws = [...new Set(items.map(i => i.raw.trim()))].filter(t => t !== '').sort((a, b) => b.length - a.length)
  let out = box
  for (const raw of raws) {
    // Not a copy: the one with the list of its attachments, or one inside a longer message.
    const isPart = (at: number) =>
      items.some(i => i.files.length > 0 && i.raw.trim() === raw && out.startsWith(boxText(i).trim(), at)) ||
      raws.some(t => t.length > raw.length && placesOf(out, t).some(p => p <= at && at + raw.length <= p + t.length))
    const places = placesOf(out, raw)
    const surplus = Math.max(0, places.length - placesOf(mine, raw).length)
    for (const at of places.filter(p => !isPart(p)).reverse().slice(0, surplus)) out = cutOut(out, at, raw.length)
  }
  return out === box ? null : out.trim()
}

export function modeName(mode: CacheClockMode): string {
  return mode === 'manual' ? 'Keep warm' : mode === 'auto' ? 'Auto keep warm' : 'Silent keep warm'
}

/** The status line under the band, and whether it is a warning (red) line. */
export function statusLine(w: CacheClockWarm, c: CacheClockClock, now: number): { text: string; isAlert: boolean } {
  const parts = [modeName(w.mode)]
  if (w.sending) parts.push(`sending ping ${w.pings + 1}`)
  else if (w.pings === 0) parts.push(`first ping in ${mmss(nextDue(w, c) - now)}`)
  else parts.push(`ping ${w.pings} · next in ${mmss(nextDue(w, c) - now)}`)
  let isAlert = false
  const last = w.last
  if (last && !last.ok) {
    parts.push(`last ping failed (${last.error}), trying again`)
    isAlert = true
  } else if (last && last.write > last.read) {
    parts.push(`the cache had gone cold; ping ${last.n} wrote ${kTokens(last.write)} tokens again`)
    isAlert = true
  } else if (last) {
    parts.push(`last ping read ${kTokens(last.read)} cached tokens`)
  }
  return { text: parts.join(' · '), isAlert }
}

// ---------------------------------------------------------------- pilot JSONL

export type PilotEvent =
  | { sid: string; ts: string; ev: 'start'; tokens: number }
  | { sid: string; ts: string; ev: 'ping'; n: number; read: number; write: number; out: number; input: number; tokens: number; minIdle: number; error: string }
  | { sid: string; ts: string; ev: 'wake'; pings: number; minSincePing: number; minIdle: number; tokens: number }
  | { sid: string; ts: string; ev: 'stop'; pings: number; why: string }

const whole = (ms: number) => Math.max(0, Math.floor(ms / MIN))

export function evStart(sid: string, now: number, tokens: number): PilotEvent {
  return { sid, ts: isoSeconds(now), ev: 'start', tokens }
}

export function evPing(sid: string, now: number, p: CacheClockPing, tokens: number, realReplyEnd: number): PilotEvent {
  return { sid, ts: isoSeconds(now), ev: 'ping', n: p.n, read: p.read, write: p.write, out: p.out, input: p.input, tokens, minIdle: whole(now - realReplyEnd), error: p.ok ? '' : p.error || 'failed' }
}

export function evWake(sid: string, now: number, pings: number, lastPingAt: number, prevRealReplyEnd: number, tokens: number): PilotEvent {
  return { sid, ts: isoSeconds(now), ev: 'wake', pings, minSincePing: whole(now - lastPingAt), minIdle: whole(now - prevRealReplyEnd), tokens }
}

export function evStop(sid: string, now: number, pings: number, why: string): PilotEvent {
  return { sid, ts: isoSeconds(now), ev: 'stop', pings, why: collapse(why).slice(0, WHY_MAX) }
}

// ---------------------------------------------------------------- network failures

/**
 * The network was refused before the API was reached (a VPN exit, a proxy, a region), in the app's words or as the
 * status and kind of a request. Any other 403 is a real "no". The same line stands in auto-reconnect.
 */
export const BLOCKED_NETWORK = /request blocked before it reached|network this request came from isn.t allowed|403 forbidden|api.error 403 invalid_request/i
const NOT_NETWORK = /\blimit\b|too long|not enough messages|credit|billing|api error:? ?4(?!08)\d\d/i
const NETWORK =
  /connection|network|ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EPIPE|socket|fetch failed|timed out|no answer within|overloaded|certificat|\bSSL\b|\bTLS\b|getaddrinfo|can't reach|internal server error|(?:HTTP|api error:?) ?(?:0|408|5\d\d)\b/i

/** Whether an error text describes a failure that clears once the network or the service is back. */
export function isNetworkFailure(text: string): boolean {
  return BLOCKED_NETWORK.test(text) || (NETWORK.test(text) && !NOT_NETWORK.test(text))
}

/** An API failure as text; a dropped connection has no status and counts as 0. */
export function apiError(status: number | null | undefined, kind: string | undefined): string {
  return `api error ${status ?? 0}${kind ? ` ${kind}` : ''}`
}

/** Whether the person stopped the compaction themselves. */
export function isCancelled(text: string): boolean {
  return /cancel|\babort|interrupted by/i.test(text) && !isNetworkFailure(text)
}

/** Whether what /compact printed says it failed. */
export function commandFailed(text: string): boolean {
  return /^\s*(error|not enough messages|api error)|failed|cancel/i.test(text.slice(0, 200))
}

/** The pause before the next network check. */
export function netDelay(attempt: number, elapsedMs: number): number {
  if (elapsedMs >= NET_FAST_MS) return NET_SLOW_MS
  return NET_BACKOFF_MS[Math.min(attempt, NET_BACKOFF_MS.length - 1)]!
}

// ---------------------------------------------------------------- held messages on disk

/** One message that waits: the person's words, and where its attachments were saved. */
export type HeldItem = {
  raw: string
  files: string[]
  /** How often it stood in the chat right before it was handed over; only then is it known whether it went in. */
  seen?: number
}

/**
 * What the file of a waiting message holds. `waiting`: not handed over yet, so it can still be sent. `sending`: it was
 * being handed over, so it may have gone in. `offer`: only the person sends it. `owner` and `beat` say which running
 * program has it. `held` (the texts as sent) is what versions before 1.1.0's release read.
 */
export type Held = { savedAt: number; phase: 'waiting' | 'sending' | 'offer'; items: HeldItem[]; owner: string; beat: number; /** An `offer` that may have gone in before. */ isDoubt?: boolean }

export function heldJson(h: Held): string {
  return `${JSON.stringify({ savedAt: h.savedAt, phase: h.phase, held: h.items.map(heldText), raw: h.items.map(i => i.raw), files: h.items.map(i => i.files), seen: h.items.map(i => i.seen ?? null), owner: h.owner, beat: h.beat, ...(h.isDoubt ? { isDoubt: true } : {}) })}\n`
}

/** The saved messages, or null when the file is broken or empty. */
export function parseHeld(json: string): Held | null {
  try {
    const d = JSON.parse(json) as Record<string, unknown>
    const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string')
    const { held, raw, files, seen, phase } = d
    const seenOf = (i: number) => {
      const n: unknown = Array.isArray(seen) ? seen[i] : undefined
      return typeof n === 'number' ? { seen: n } : {}
    }
    if (typeof d.savedAt !== 'number' || !texts(held) || !held.length || !texts(raw) || raw.length !== held.length) return null
    // A file with no list of attachments names them in the text itself.
    const isNew = Array.isArray(files) && files.length === raw.length && files.every(texts)
    return {
      savedAt: d.savedAt,
      phase: phase === 'sending' || phase === 'offer' ? phase : 'waiting',
      items: isNew ? raw.map((t, i) => ({ raw: t, files: (files as string[][])[i]!, ...seenOf(i) })) : held.map(t => ({ raw: t, files: [] })),
      owner: typeof d.owner === 'string' ? d.owner : '',
      beat: typeof d.beat === 'number' ? d.beat : 0,
      ...(d.isDoubt === true ? { isDoubt: true } : {}),
    }
  } catch {
    return null
  }
}

/**
 * How many of the chat's messages hold this text. A short one must be the whole message or a line of its own (the app
 * can join two waiting messages into one), as "yes" is in many.
 */
export function timesSaid(said: readonly string[], text: string): number {
  const want = collapse(text)
  if (want.length >= 20) return said.filter(t => collapse(t).includes(want)).length
  return said.filter(t => collapse(t) === want || t.split('\n').some(line => collapse(line) === want)).length
}

/** The files a message names with @. The app attaches those only to a message the person sends. */
export function mentions(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/(?:^|\s)@(?:"([^"\n]+)"|([^\s"@]*[^\s"@.,;:!?)]))/g)) {
    const name = m[1] ?? m[2] ?? ''
    if (/[./\\]/.test(name) && !out.includes(name)) out.push(name)
  }
  return out
}

/** A waiting message as the mod sends it: with a note for what the app would have attached itself. */
export function heldText(i: HeldItem): string {
  const named = mentions(i.raw)
  return boxText(i) + (named.length ? `\n\n[Not attached, because this message waited for a compaction. Files among these can be opened with the Read tool: ${named.join(', ')}]` : '')
}

/** A waiting message as it goes back in the prompt box: there the app handles an @file itself. */
export function boxText(i: HeldItem): string {
  return i.raw + heldNote(i.files)
}

// ---------------------------------------------------------------- compact-first

export type ColdState = { cold: boolean; ageMs: number; tokens: number }

export type CompactPlan = 'send' | 'auto' | 'offer'

export function compactPlan(s: ColdState, words: number): CompactPlan {
  if (s.cold && s.tokens >= AUTO_COMPACT_AT) return 'auto'
  if (((s.cold && s.tokens >= OFFER_COLD_AT) || (!s.cold && s.tokens >= OFFER_WARM_AT)) && words >= OFFER_MIN_WORDS) return 'offer'
  return 'send'
}

/** True when the chat was compacted with no reply since. */
export function alreadyCompacted(o: { seenCompactionAt: number; realReplyEnd: number; scan: Scan | null }): boolean {
  if (o.seenCompactionAt > 0 && o.seenCompactionAt >= o.realReplyEnd) return true
  const s = o.scan
  return !!s && s.lastBoundaryMs > 0 && s.lastBoundaryMs >= s.lastAssistantMs
}

export function compactInstructions(message: string): string {
  const head = collapse(message).slice(0, INSTRUCTION_MSG_CHARS)
  return `Keep what the next task needs: the goals, decisions, open work, file paths and facts it depends on. The person's next message, sent right after this compaction, begins: """${head}"""`
}

export function offerQuestion(s: ColdState): string {
  const when = s.cold ? `This chat's cache went cold ${coldAgo(s.ageMs)} and it holds ${kTokens(s.tokens)} tokens.` : `This chat holds ${kTokens(s.tokens)} tokens.`
  return `${when} Compacting first reads the old chat once; later turns then re-read only the short summary. If this work does not need this chat, a new chat is cheaper still. Compact before sending?`
}

// ---------------------------------------------------------------- attachments

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
}

/** png/jpg/gif/webp/pdf from the media type, else the pasted file's extension, else bin. */
export function extFor(mediaType: string | undefined, filename: string | undefined): string {
  const byType = EXT[(mediaType ?? '').toLowerCase().split(';')[0]!.trim()]
  if (byType) return byType
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(filename ?? '')
  return m ? m[1]!.toLowerCase() : 'bin'
}

export function heldNote(paths: readonly string[]): string {
  if (!paths.length) return ''
  const head = `[${paths.length} attachment${paths.length === 1 ? ' was' : 's were'} saved as files while the chat compacted; open each with the Read tool:`
  return `\n\n${head}\n${paths.map(p => `- ${p}`).join('\n')}]`
}

export type MediaSlice = { base64?: string; mediaType?: string; next?: number; deny?: string; unreadable?: string }
export type AttachmentItem = { id?: string; mediaType?: string; filename?: string }
export type SaveDeps = {
  read: (id: string, offset: number | undefined) => Promise<MediaSlice>
  write: (path: string, base64: string) => Promise<void>
}

const MAX_SLICES = 256

/**
 * Reads every attachment whole (following slices to the end) and writes each to
 * `dir/<sid8>-<stamp>-<n>.<ext>`. Throws on any item with no handle, denied,
 * unreadable, empty, or not written: the caller then compacts nothing.
 */
export async function saveAttachments(deps: SaveDeps, items: readonly AttachmentItem[], dir: string, sid: string, now: number): Promise<string[]> {
  // Read everything first, so a later failure writes nothing half-way.
  const blobs: { base64: string; ext: string }[] = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (!item.id) throw new Error(`attachment ${i + 1} has no handle`)
    let base64 = ''
    let mediaType = item.mediaType
    let offset: number | undefined
    for (let slices = 0; ; slices++) {
      if (slices >= MAX_SLICES) throw new Error(`attachment ${i + 1} has too many slices`)
      const part = await deps.read(item.id, offset)
      if (part.deny !== undefined) throw new Error(`attachment ${i + 1} denied: ${part.deny}`)
      if (part.unreadable !== undefined) throw new Error(`attachment ${i + 1} unreadable: ${part.unreadable}`)
      base64 += part.base64 ?? ''
      mediaType = part.mediaType || mediaType
      if (part.next === undefined) break
      offset = part.next
    }
    if (!base64) throw new Error(`attachment ${i + 1} is empty`)
    blobs.push({ base64, ext: extFor(mediaType, item.filename) })
  }
  const paths: string[] = []
  const at = stamp(now)
  for (let i = 0; i < blobs.length; i++) {
    const path = `${dir}/${sid.slice(0, 8)}-${at}-${i + 1}.${blobs[i]!.ext}`
    await deps.write(path, blobs[i]!.base64)
    paths.push(path)
  }
  return paths
}

// ---------------------------------------------------------------- logging

export function logLine(now: number, sid: string, text: string): string {
  return `${new Date(now).toISOString()} ${(sid || '--------').slice(0, 8)} ${collapse(text)}`
}

export function appendCapped(old: string, line: string, keep = LOG_KEEP): string {
  const lines = old ? old.replace(/\r?\n$/, '').split(/\r?\n/).filter(l => l !== '') : []
  lines.push(line)
  return `${lines.slice(-keep).join('\n')}\n`
}

/** The autotest file's `until`, or null when the file is broken. */
export function parseAutotest(json: string): number | null {
  try {
    const o = JSON.parse(json) as Record<string, unknown>
    return o && typeof o === 'object' && typeof o.until === 'number' ? o.until : null
  } catch {
    return null
  }
}
