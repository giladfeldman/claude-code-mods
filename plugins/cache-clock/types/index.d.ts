// cache-clock's plugin state: the clock the band draws and the keep-warm run.

/** Where the cache length came from. */
export type CacheClockTtlSource = 'detected' | 'default' | 'demo'

/** Which keep warm runs: the person's manual or auto choice, or the silent pilot. */
export type CacheClockMode = 'manual' | 'auto' | 'pilot'

export type CacheClockClock = {
  /** When the last main-chat reply ended (or a successful ping started), ms; 0 before the first. */
  lastReplyEnd: number
  /** When the last REAL main-chat reply ended (pings never move this), ms. */
  realReplyEnd: number
  /** The cache length in force, ms. */
  ttlMs: number
  ttlSource: CacheClockTtlSource
  /** The length the transcript showed, ms; null until detected. */
  detectedTtlMs: number | null
  /** The chat's context size in tokens, as the engine last reported it. */
  tokens: number
  /** The time of the last redraw tick, ms. */
  now: number
  /** An optional extra line under the band. */
  note?: string
}

export type CacheClockPing = {
  n: number
  ok: boolean
  read: number
  write: number
  input: number
  out: number
  error: string
}

export type CacheClockWarm = {
  mode: CacheClockMode
  startedAt: number
  /** Pings sent so far (successful or not). */
  pings: number
  /** Failed pings in a row. */
  failures: number
  /** When to retry after a failure; 0 when no retry is pending. */
  retryAt: number
  lastPingAt: number
  /** True while a ping is out. */
  sending: boolean
  last: CacheClockPing | null
  /** The person's last own message, ms (0: none seen). */
  lastPersonMsgAt: number
  /** Whether the person sent a message since the last successful ping. */
  msgSincePing: boolean
  /** Whether the previous ping succeeded, and the chat size it found. */
  prevOk: boolean
  prevSize: number
  /** Pilot only: the real reply its 8 hours count from. */
  pilotSince: number
}

export type CacheClockView = {
  hidden: boolean
  off: boolean
  demo: boolean
  working: boolean
  /** A message waits for a compaction; null when none does. */
  hold: CacheClockHold | null
}

export type CacheClockHold = {
  /** What the wait is for: the compaction, the connection, or the app to take the message. */
  phase: 'compacting' | 'offline' | 'sending'
  since: number
  now: number
  /** The start of the held message, and how many messages are held. */
  text: string
  count: number
}

declare module 'claude-code' {
  interface PluginState {
    'cache-clock': {
      clock: CacheClockClock
      warm: CacheClockWarm | null
      view: CacheClockView
    }
  }
}
