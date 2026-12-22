import type { EngineInterface, Register } from 'claude-code'

// auto-reconnect 2026-12-07: a turn that dies on a network or certificate error
// (seen when a VPN comes up after joining a new network) is resumed on its own.
// The mod probes the API with a tiny Haiku call on a backoff and, once one answers,
// submits a "continue" prompt to this session. Each session runs its own copy,
// so every open session recovers by itself.
//
// 0.3.0 (2026-12-10), after the 02:48 UTC drop left six sessions unresumed:
//  - a turn that ends with an error starts the same probing even when classic.StopFailure
//    never arrives for it (before, turn.complete only wrote a log line);
//  - each session writes its own log file (the shared file lost lines when sessions wrote at once);
//  - probing stops after 30 minutes and says so, instead of running on forever.

/** Seconds between probes: quick at first, then every 30 s until the network is back. */
export const BACKOFF_S = [5, 10, 20, 30]
/** Resumes that failed again right away; past this the mod cools down first. */
export const MAX_QUICK_REFAILS = 3
/** A failure within this long after a resume counts as a quick refail. */
export const REFAIL_WINDOW_MS = 3 * 60_000
/** Then the mod waits this long before it tries again, at most MAX_COOLDOWNS times. */
export const COOLDOWN_MS = 10 * 60_000
export const MAX_COOLDOWNS = 3
/** After 30 minutes the checks slow down to one every 5 minutes; they stop after 12 hours. */
export const FAST_PROBE_MS = 30 * 60_000
export const SLOW_DELAY_MS = 5 * 60_000
export const MAX_PROBE_MS = 12 * 60 * 60_000
/** A check that has not settled by now counts as failed (its own limit is 20 s). */
export const PROBE_WATCHDOG_MS = 45_000
/** Pauses before a refused resume is handed over again. */
export const RESEND_MS = [2_000, 10_000]
export const SUBMIT_CONFIRM_MS = 30_000
/** A drop from before a restart is picked up when it is younger than this. */
export const RESTORE_MAX_MS = 2 * 60 * 60_000
/** After a turn ends with an error, wait this long for StopFailure to classify it. */
export const CLASSIFY_GRACE_MS = 3_000
const RESUME_TEXT =
  'The connection to the API dropped (network or VPN change) and is back now. Continue exactly where you left off.'

const NETWORK_DETAIL =
  /certificat|cert_|ssl|tls|self.signed|unable to (get|verify)|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|socket|network|connect|fetch failed|timed? ?out|proxy|getaddrinfo|dns/i

/**
 * The network was refused before the API was reached (a VPN exit, a proxy, a region): the app reports
 * this as invalid_request, or as authentication_failed when the refusing page is a plain 403.
 * Seen in 60 of 61 failed turns the mod had left alone up to 2026-12-22. The same line stands in cache-clock.
 */
export const BLOCKED_NETWORK = /request blocked before it reached|network this request came from isn.t allowed|403 forbidden|api.error 403 invalid_request/i
const PERMANENT = /too long|\blimit\b|credit|billing|invalid|not enough/i

/**
 * Whether an API failure that ended a turn may clear by itself once the network is back.
 * A network that is not allowed always qualifies, whatever error word it comes with, and so do
 * server-side hiccups; `unknown` (where connection and certificate errors land) qualifies when its
 * text looks like a network problem or there is none. Sign-in, billing, rate limits, bad requests
 * and output-length stops never do. `message` is the error text the chat shows.
 */
export function isTransient(error: string, details: string | undefined, message?: string): boolean {
  if (/^(rate_limit|billing)/.test(error)) return false // the text can be an older row's
  if (BLOCKED_NETWORK.test(`${details ?? ''} ${message ?? ''}`)) return true
  if (error === 'server_error' || error === 'overloaded') return true
  if (error !== 'unknown') return false
  const d = (details ?? '').trim()
  if (d) return NETWORK_DETAIL.test(d)
  const m = (message ?? '').trim()
  return NETWORK_DETAIL.test(m) || !PERMANENT.test(m)
}

export const VERSION = '1.1.0'

/** Engine retries since the last model response: one drop's length, in retries. */
let retryStreak = 0

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? ''
  } catch {
    return ''
  }
}

/**
 * A short line for a notice row that records one of Claude Code's own API retries
 * (attempt, error code, message), or undefined for any other notice.
 */
export function retryNote(json: string): string | undefined {
  if (!/api_error|Connection error|certificat|ECONN|ENOTFOUND|ENETUNREACH|ETIMEDOUT|EACCES|EAI_AGAIN/i.test(json)) return undefined
  const pick = (re: RegExp) => re.exec(json)?.[1]
  const parts = [
    pick(/"retryAttempt":(\d+)/) && `attempt ${pick(/"retryAttempt":(\d+)/)}`,
    pick(/"code":"([A-Z_]+)"/),
    pick(/"formatted":"([^"]{1,120})/) ?? pick(/"message":"([^"]{1,120})/),
  ].filter(Boolean)
  // 2026-12-08: in the desktop the notice reaches the mod as {"name":"api_error","content":[]},
  // with no code or message (the transcript keeps those); say so instead of dumping the JSON.
  return parts.length ? parts.join(' | ') : 'api_error (the engine passes no details here; see the transcript)'
}

export function delayFor(attempt: number, elapsedMs = 0): number {
  if (elapsedMs >= FAST_PROBE_MS) return SLOW_DELAY_MS
  return BACKOFF_S[Math.min(attempt, BACKOFF_S.length - 1)]! * 1000
}

let home = ''

/**
 * The home folder for logs. From an installed copy (~/.claude/plugins/...) it is the part of the
 * plugin root before /.claude/plugins/; a folder loaded in place (a directory marketplace, --plugin-dir)
 * has none in its root, so the environment's home is used instead (2026-12-14: 88 logs had
 * landed inside the plugin's own source folder).
 */
export function pickHome(root: string, envHome: string | undefined): string {
  const p = root.replace(/\\/g, '/')
  const i = p.indexOf('/.claude/plugins/')
  if (i > 0) return p.slice(0, i)
  return (envHome ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
}
let sid = ''
/** The drop being waited out. A new object per drop, so an answer that comes late is told apart. */
type Drop = { startedAt: number; attempt: number; /** The resumed turn has failed while the app was still confirming it. */ failedAgain?: boolean; timer?: { cancel: () => void } }
let drop: Drop | undefined
let grace: { cancel: () => void } | undefined
let lastResumeAt = 0
let quickRefails = 0
let cooldowns = 0
/** When the person last ran a slash command. Only one that starts a turn takes over. */
let commandAt = 0
/** A command that starts a turn does so within this long. */
export const COMMAND_TURN_MS = 10_000
/** A compaction somebody asked for is running: its failure is not a turn that needs resuming. */
let compacting = 0
/**
 * Set by the StopFailure hook for the turn that just ended: true = transient, false = not.
 * undefined = no classification since the last main-chat turn ended.
 */
let lastFailure: boolean | undefined
let logChain: Promise<void> = Promise.resolve()

/** One log file per session (0.3.0): sessions writing one shared file overwrote each other's lines. */
function log($: EngineInterface, line: string): Promise<void> {
  // One at a time: two lines written together would overwrite each other.
  logChain = logChain.then(async () => {
    try {
      if (!home) return
      const path = `${home}/.claude/mods-logs/auto-reconnect-${sid || 'unknown'}.log`
      const old = (await $.fs.exists(path)) ? String(await $.fs.read(path)) : ''
      const lines = old ? old.trimEnd().split('\n').slice(-300) : []
      lines.push(`${new Date(await $.clock.now()).toISOString()} ${sid.slice(0, 8)} ${line}`)
      await $.fs.write(path, `${lines.join('\n')}\n`)
    } catch {
      // The log must never break the retry loop.
    }
  })
  return logChain
}

const pendingPath = () => (home && sid ? `${home}/.claude/mods-logs/auto-reconnect-pending-${sid}.json` : '')

/** Notes on disk that a drop is being waited out, so a restarted app picks it up; `at` undefined clears it. */
async function savePending($: EngineInterface, at: number | undefined) {
  const path = pendingPath()
  if (!path) return
  try {
    if (at !== undefined) await $.fs.write(path, `${JSON.stringify({ startedAt: at })}\n`)
    else if (await $.fs.exists(path)) await $.fs.remove(path)
  } catch {
    // Without the note a restart is simply not picked up.
  }
}

/** Ends the waiting, and any that is about to begin. */
function stop($: EngineInterface, why: string) {
  grace?.cancel()
  grace = undefined
  if (!drop) return
  drop.timer?.cancel()
  drop = undefined
  $.ui.status(undefined)
  void savePending($, undefined)
  void log($, `stopped: ${why}`)
}

/**
 * /clear, /resume and the like swap the chat under the running mod, and /clear raises no session.start for it: the id
 * is read again before anything goes into the chat. True when it is another chat; the drop was the old one's.
 */
async function isOtherChat($: EngineInterface): Promise<boolean> {
  let id: string
  try {
    id = await $.session.id()
  } catch {
    return false
  }
  if (!id || id === sid) return false
  stop($, 'another chat was opened')
  await log($, 'another chat was opened') // under the old name; the next line goes to the new chat's file
  sid = id
  lastFailure = undefined
  retryStreak = 0
  lastResumeAt = quickRefails = cooldowns = 0
  return true
}

function schedule($: EngineInterface, d: Drop, ms: number) {
  const wait = ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${ms / 1000}s`
  $.ui.status(`Connection lost. Retrying in ${wait} (try ${d.attempt + 1})`)
  d.timer = $.clock.after(ms, () => {
    probe($, d).catch(err => {
      // Nothing may end the loop silently: log it and try again later.
      void log($, `error: ${String(err).slice(0, 200)}`)
      if (drop === d) schedule($, d, SLOW_DELAY_MS)
    })
  })
}

/** Starts probing for a drop, unless one is already running or the resumes keep failing. */
async function startDrop($: EngineInterface, label: string) {
  if (drop) {
    if (drop.failedAgain === false) drop.failedAgain = true
    return
  }
  const d: Drop = { startedAt: 0, attempt: 0 }
  drop = d // before any wait, so two failures at once start one loop
  const now = await $.clock.now()
  if (drop !== d) return
  d.startedAt = now
  let first = delayFor(0)
  if (lastResumeAt && now - lastResumeAt < REFAIL_WINDOW_MS) quickRefails += 1
  else quickRefails = cooldowns = 0
  if (quickRefails >= MAX_QUICK_REFAILS) {
    cooldowns += 1
    if (cooldowns > MAX_COOLDOWNS) {
      quickRefails = cooldowns = 0
      $.ui.toast(`Auto-reconnect gave up: the session failed again right after ${MAX_QUICK_REFAILS + MAX_COOLDOWNS} resumes. Press Try again by hand.`)
      void log($, 'gave up after repeated quick refails')
      stop($, 'gave up')
      return
    }
    first = COOLDOWN_MS
  }
  void log($, `drop started (${label})${first === COOLDOWN_MS ? `, cooling down for ${COOLDOWN_MS / 60_000} minutes` : ''}`)
  void savePending($, now)
  schedule($, d, first)
}

async function probe($: EngineInterface, d: Drop) {
  if (drop !== d || (await isOtherChat($))) return
  const elapsed = (await $.clock.now()) - d.startedAt
  if (drop !== d) return
  if (elapsed > MAX_PROBE_MS) {
    stop($, '12 hours without the API answering')
    $.ui.toast('Auto-reconnect stopped after 12 hours without the API. Press Try again by hand.')
    return
  }
  d.attempt += 1
  $.ui.status(`Connection lost. Checking (try ${d.attempt})...`)
  let why: string | undefined
  try {
    const r = await Promise.race([
      $.model.complete({ model: 'haiku', prompt: 'Reply with OK.', maxTokens: 5, timeoutMs: 20_000 }),
      $.clock.sleep(PROBE_WATCHDOG_MS).then(() => undefined),
    ])
    if (!r) why = 'no answer at all'
    else if (!r.isAnswered) why = r.reason === 'api-error' ? `api-error ${r.status} ${r.error}` : r.reason
  } catch (err) {
    why = String(err).slice(0, 200)
  }
  if (drop !== d || (await isOtherChat($))) return // the person typed something, or went elsewhere, meanwhile
  if (why !== undefined) {
    void log($, `probe ${d.attempt} failed: ${why}`)
    schedule($, d, delayFor(d.attempt, elapsed))
    return
  }
  void log($, `probe ${d.attempt} answered; resuming`)
  $.ui.status(undefined)
  d.failedAgain = false
  for (let i = 0; ; i += 1) {
    lastResumeAt = await $.clock.now()
    if (drop !== d) return
    try {
      // The app may never confirm a queued prompt; by then it has it, and the next drop must be seen.
      const r = await Promise.race([$.prompt.submit({ text: RESUME_TEXT }), $.clock.sleep(SUBMIT_CONFIRM_MS).then(() => undefined)])
      if (r && r.drop !== undefined) throw new Error(r.drop)
      break
    } catch (err) {
      void log($, `resume refused: ${String(err).slice(0, 200)}`)
    }
    const wait = RESEND_MS[i]
    if (wait === undefined) {
      if (drop === d) stop($, 'the app refused the resume')
      $.ui.toast('Auto-reconnect could not resume this session. Press Try again by hand.')
      return
    }
    await $.clock.sleep(wait)
    if (drop !== d || (await isOtherChat($))) return
  }
  // The person has taken over, or went to another chat, while the app was still confirming: nothing more goes in.
  if (drop !== d || (await isOtherChat($)) || drop !== d) return
  drop = undefined
  void savePending($, undefined)
  if (d.failedAgain as boolean | undefined) return startDrop($, 'the resumed turn failed at once')
  $.ui.toast('Connection is back. Resuming this session.')
}

/** The error text of a failed turn: from the event, or the chat's last row when the event has none. */
async function failureText($: EngineInterface, given: string | undefined): Promise<string> {
  if (given) return given
  try {
    return safeJson((await $.session.messages({ last: 1 }))).slice(0, 2_000)
  } catch {
    return ''
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      const id = await $.session.id()
      if (id !== sid) {
        stop($, 'another chat started')
        compacting = 0
        lastFailure = undefined
      }
      sid = id
      let envHome: string | undefined
      try {
        envHome = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
      } catch {
        envHome = undefined
      }
      home = pickHome($.plugin.root, envHome)
      // 2026-12-07: proves the mod is live in this session (the first real drop left no trace).
      void log($, `loaded v${VERSION} in ${e.cwd ?? '?'}`)
      const path = pendingPath()
      if (path && !drop && (await $.fs.exists(path))) {
        const at = Number((JSON.parse(String(await $.fs.read(path))) as { startedAt?: unknown }).startedAt)
        if ((await $.clock.now()) - at < RESTORE_MAX_MS) await startDrop($, 'the app closed during a drop')
        else await savePending($, undefined)
      }
    } catch {
      // Logging stays off; retrying does not need it.
    }
    return r
  })

  // Each hook that could hold something up ends in `.catch`: a fault in this mod lets it through.

  // Claude Code's own retries arrive as notice rows: logged, never acted on.
  on('session.append', { door: 'notice' }, async ($, e, next) => {
    if (!e.agentId) {
      const note = retryNote(safeJson(e.message))
      if (note) {
        retryStreak += 1
        void log($, `engine retry ${retryStreak} in this drop: ${note}`)
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // A model response ends a drop: log how many retries it took, once. The error row a failed turn
  // leaves comes the same way and is no response.
  on('session.append', { door: 'response' }, async ($, e, next) => {
    if (!e.agentId && retryStreak > 0 && !/<synthetic>|API Error/.test(safeJson(e.message))) {
      void log($, `recovered by Claude Code's own retries after ${retryStreak}`)
      retryStreak = 0
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // 0.3.0: a main-chat turn that ended with an error starts probing when StopFailure does not
  // classify it within a few seconds. A classified failure is left to the StopFailure hook.
  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      const known = lastFailure
      lastFailure = undefined
      if (e.reason === 'error') {
        await isOtherChat($) // the turn's own chat, before the wait below
        void log($, `turn ended with error (probing=${drop ? 'yes' : 'no'}, classified=${known === undefined ? 'no' : known})`)
        // Also when it is the resumed turn, while the app is still confirming the resume.
        if (known === undefined && (!drop || drop.failedAgain === false) && !compacting) {
          grace?.cancel()
          grace = $.clock.after(CLASSIFY_GRACE_MS, () => {
            grace = undefined
            if (lastFailure !== undefined) return // StopFailure arrived in time
            // Another chat by now: what failed is not in it.
            void isOtherChat($).then(isOther => (isOther ? undefined : startDrop($, 'turn error with no StopFailure')))
          })
        }
      }
    }
    return next(e)
  })

  on('classic.StopFailure', async ($, e, next) => {
    const r = await next(e)
    if (e.agent_id) return r // a subagent's failure is its parent turn's business
    await isOtherChat($)
    retryStreak = 0
    if (compacting) {
      lastFailure = false
      void log($, `a compaction failed: ${e.error}; nothing to resume`)
      return r
    }
    const text = await failureText($, e.last_assistant_message)
    const transient = isTransient(e.error, e.error_details, text)
    lastFailure = transient
    grace?.cancel()
    grace = undefined
    void log($, `turn failed: ${e.error} | ${(e.error_details || text).slice(0, 200)} | transient=${transient}`)
    if (transient) await startDrop($, `StopFailure ${e.error}`)
    return r
  }).catch(($, e, next) => next(e))

  // A compaction the person or another mod asked for (/compact) fails on its own account: "continue"
  // would run the chat before the mod that asked has compacted it (seen with a cut connection 2026-12-22).
  on('session.compact', async ($, e, next) => {
    if (e.agentId || e.trigger === 'auto' || e.trigger === 'precompute') return next(e)
    compacting += 1
    try {
      return await next(e)
    } finally {
      compacting = Math.max(0, compacting - 1)
    }
  }).catch(($, e, next) => next(e))

  // A verdict on an earlier turn says nothing about this one.
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      lastFailure = undefined
      if (drop && commandAt && (await $.clock.now()) - commandAt < COMMAND_TURN_MS) stop($, 'the person ran a command')
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // A prompt the person sends themselves takes over, also when another mod sends it for them or holds it, and also
  // while the resume is being handed over (the mod's own resume does not pass this hook). A command such as
  // /keepwarm runs without a turn and must not leave the chat stopped: that is known at turn.start.
  on('prompt.submit', async ($, e, next) => {
    if (e.command) commandAt = await $.clock.now()
    else if (e.origin.kind !== 'plugin' || e.origin.asUser === true) stop($, 'the person sent a prompt')
    return next(e)
  }).catch(($, e, next) => next(e))
}
