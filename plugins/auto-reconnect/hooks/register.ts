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
/** Resumes that failed again right away; past this the mod stops and says so. */
export const MAX_QUICK_REFAILS = 3
/** A failure within this long after a resume counts as a quick refail. */
export const REFAIL_WINDOW_MS = 3 * 60_000
/** Probing stops this long after a drop began (0.3.0): 30 minutes at 30 s is about 60 probes. */
export const MAX_PROBE_MS = 30 * 60_000
/** After a turn ends with an error, wait this long for StopFailure to classify it. */
export const CLASSIFY_GRACE_MS = 3_000
const RESUME_TEXT =
  'The connection to the API dropped (network or VPN change) and is back now. Continue exactly where you left off.'

const NETWORK_DETAIL =
  /certificat|cert_|ssl|tls|self.signed|unable to (get|verify)|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|socket|network|connect|fetch failed|timed? ?out|proxy|getaddrinfo|dns/i

/**
 * Whether an API failure that ended a turn may clear by itself once the network is back.
 * Server-side hiccups always qualify; `unknown` (where connection and certificate errors
 * land) qualifies when its details look like a network problem or carry none.
 * Auth, billing, rate limits, bad requests and output-length stops never do.
 */
export function isTransient(error: string, details: string | undefined): boolean {
  if (error === 'server_error' || error === 'overloaded') return true
  if (error !== 'unknown') return false
  const d = (details ?? '').trim()
  return d === '' || NETWORK_DETAIL.test(d)
}

export const VERSION = '1.0.1'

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

export function delayFor(attempt: number): number {
  return BACKOFF_S[Math.min(attempt, BACKOFF_S.length - 1)]! * 1000
}

let home = ''

/**
 * The home folder for logs. From an installed copy (~/.claude/plugins/...) it is the part of the
 * plugin root before /.claude/; a folder loaded in place (a directory marketplace, --plugin-dir)
 * has no /.claude/ in its root, so the environment's home is used instead (2026-12-14: 88 logs had
 * landed inside the plugin's own source folder).
 */
export function pickHome(root: string, envHome: string | undefined): string {
  const p = root.replace(/\\/g, '/')
  const i = p.indexOf('/.claude/')
  if (i > 0) return p.slice(0, i)
  return (envHome ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
}
let sid = ''
let timer: { cancel: () => void } | undefined
let grace: { cancel: () => void } | undefined
let attempt = 0
let lastResumeAt = 0
let dropStartedAt = 0
let quickRefails = 0
let resuming = false
/**
 * Set by the StopFailure hook for the turn that just ended: true = transient, false = not.
 * undefined = no classification since the last main-chat turn ended.
 */
let lastFailure: boolean | undefined

/** One log file per session (0.3.0): sessions writing one shared file overwrote each other's lines. */
async function log($: EngineInterface, line: string) {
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
}

function stop($: EngineInterface, why: string) {
  timer?.cancel()
  timer = undefined
  attempt = 0
  dropStartedAt = 0
  $.ui.status(undefined)
  void log($, `stopped: ${why}`)
}

function schedule($: EngineInterface) {
  const ms = delayFor(attempt)
  $.ui.status(`Connection lost. Retrying in ${ms / 1000}s (try ${attempt + 1})`)
  timer = $.clock.after(ms, () => {
    probe($).catch(err => {
      // A refused probe or submit must not end the loop silently: log it and try again later.
      void log($, `error: ${String(err).slice(0, 200)}`)
      if (!resuming && timer) schedule($)
      else if (!timer) $.ui.toast('Auto-reconnect could not resume this session. Press Try again by hand.')
    })
  })
}

/** Starts probing for a drop, unless one is already running or the quick-refail limit was hit. */
async function startDrop($: EngineInterface, label: string) {
  if (timer) return
  const now = await $.clock.now()
  if (lastResumeAt && now - lastResumeAt < REFAIL_WINDOW_MS) quickRefails += 1
  else quickRefails = 0
  if (quickRefails >= MAX_QUICK_REFAILS) {
    quickRefails = 0
    $.ui.toast(`Auto-reconnect gave up: the session failed again right after ${MAX_QUICK_REFAILS} resumes. Press Try again by hand.`)
    void log($, 'gave up after repeated quick refails')
    return
  }
  dropStartedAt = now
  attempt = 0
  void log($, `drop started (${label})`)
  schedule($)
}

async function probe($: EngineInterface) {
  if (!timer) return
  const before = await $.clock.now()
  if (dropStartedAt && before - dropStartedAt > MAX_PROBE_MS) {
    stop($, '30-minute cap reached without the API answering')
    $.ui.toast('Auto-reconnect stopped after 30 minutes without the API. Press Try again by hand.')
    return
  }
  attempt += 1
  $.ui.status(`Connection lost. Checking (try ${attempt})...`)
  const r = await $.model.complete({ model: 'haiku', prompt: 'Reply with OK.', maxTokens: 5, timeoutMs: 20_000 })
  if (!timer) return // the person typed something meanwhile
  if (!r.isAnswered) {
    const why = r.reason === 'api-error' ? `api-error ${r.status} ${r.error}` : r.reason
    void log($, `probe ${attempt} failed: ${why}`)
    schedule($)
    return
  }
  timer = undefined
  void log($, `probe ${attempt} answered; resuming`)
  $.ui.status(undefined)
  $.ui.toast('Connection is back. Resuming this session.')
  attempt = 0
  dropStartedAt = 0
  lastResumeAt = await $.clock.now()
  resuming = true
  try {
    await $.prompt.submit({ text: RESUME_TEXT })
  } finally {
    resuming = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      sid = await $.session.id()
      let envHome: string | undefined
      try {
        envHome = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
      } catch {
        envHome = undefined
      }
      home = pickHome($.plugin.root, envHome)
      // 2026-12-07: proves the mod is live in this session (the first real drop left no trace).
      void log($, `loaded v${VERSION} in ${e.cwd ?? '?'}`)
    } catch {
      // Logging stays off; retrying does not need it.
    }
    return r
  })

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
  })

  // A model response ends a drop: log how many retries it took, once.
  on('session.append', { door: 'response' }, async ($, e, next) => {
    if (!e.agentId && retryStreak > 0) {
      void log($, `recovered by Claude Code's own retries after ${retryStreak}`)
      retryStreak = 0
    }
    return next(e)
  })

  // 0.3.0: a main-chat turn that ended with an error starts probing when StopFailure does not
  // classify it within a few seconds. A classified failure is left to the StopFailure hook.
  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      const known = lastFailure
      lastFailure = undefined
      if (e.reason === 'error') {
        void log($, `turn ended with error (probing=${timer ? 'yes' : 'no'}, classified=${known === undefined ? 'no' : known})`)
        if (known === undefined && !timer) {
          grace?.cancel()
          grace = $.clock.after(CLASSIFY_GRACE_MS, () => {
            grace = undefined
            if (lastFailure !== undefined) return // StopFailure arrived in time
            void startDrop($, 'turn error with no StopFailure')
          })
        }
      }
    }
    return next(e)
  })

  on('classic.StopFailure', async ($, e, next) => {
    const r = await next(e)
    if (e.agent_id) return r // a subagent's failure is its parent turn's business
    retryStreak = 0
    const transient = isTransient(e.error, e.error_details)
    lastFailure = transient
    grace?.cancel()
    grace = undefined
    void log($, `turn failed: ${e.error} | ${(e.error_details ?? '').slice(0, 200)} | transient=${transient}`)
    if (transient) await startDrop($, `StopFailure ${e.error}`)
    return r
  })

  // A prompt the person sends themselves takes over; so does any turn that starts.
  on('prompt.submit', async ($, e, next) => {
    if (timer && !resuming && e.origin.kind !== 'plugin') stop($, 'the person sent a prompt')
    return next(e)
  })
}
