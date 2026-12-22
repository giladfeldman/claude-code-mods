import type { EngineInterface, Register, SessionCompactResult } from 'claude-code'

import type { CompactionKeeperCycle } from '../types'
import {
  appendLog,
  buildInstructions,
  CORE_INSTRUCTIONS,
  DEFAULTS,
  expandPath,
  changeShared,
  homeFromRoot,
  knownTokens,
  type LogFields,
  logLine,
  looksLikePath,
  noticeAt,
  noticeMessage,
  postCompactNote,
  readSettings,
  resolveWindow,
  type Settings,
  settingsReport,
  slashes,
  switchedOff,
  type WindowInfo,
} from './logic'

// compaction-keeper: tells Claude Code's summariser what a compaction must keep (and
// hands it the state file), tells Claude afterwards that the chat was compacted, and (opt-in)
// warns Claude shortly before an automatic compaction, after tool steps as well as at turn end.
// It never blocks or vetoes a compaction: another hook that holds one back is left to do so.

type $T = EngineInterface

const CYCLE = { plugin: 'compaction-keeper', key: 'cycle' } as const
const EMPTY_CYCLE: CompactionKeeperCycle = { noticeFired: false, compactions: 0 }
const SWITCH_TTL_MS = 3_000

let home = ''
let switchOff = false
let switchReadAt = -Infinity
let checking = false

function ms(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 200)
}

async function now($: $T): Promise<number> {
  try {
    return await $.clock.now()
  } catch {
    return Date.now()
  }
}

async function resolveHome($: $T): Promise<string> {
  if (home) return home
  home = homeFromRoot($.plugin.root)
  if (!home) {
    let v: string | undefined
    try {
      v = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
    } catch {
      v = undefined
    }
    if (v) home = slashes(v)
  }
  return home
}

/** The log file: CLAUDE_COMPACTION_KEEPER_LOG when set (tests), else ~/.claude/mods-logs/compaction-keeper.log. */
async function logPath($: $T): Promise<string> {
  try {
    const o = await $.env.get('CLAUDE_COMPACTION_KEEPER_LOG')
    if (o && o.trim()) return slashes(o.trim())
  } catch {
    // fall through to the default
  }
  const h = await resolveHome($)
  return h ? `${h}/.claude/mods-logs/compaction-keeper.log` : ''
}

let logChain: Promise<void> = Promise.resolve()

async function readShared($: $T, path: string): Promise<{ version: number; text: string }> {
  if (!(await $.fs.exists(path))) return { version: 0, text: '' }
  const { version } = await $.fs.stat(path) // before the text: a change in between is then noticed
  if (version === undefined) throw new Error('no file version')
  return { version, text: String(await $.fs.read(path)) }
}

/** Appends one line; calls run one after another. Never throws. */
function log($: $T, f: LogFields): Promise<void> {
  logChain = logChain.then(async () => {
    try {
      const path = await logPath($)
      if (!path) return
      let session = ''
      try {
        session = await $.session.id()
      } catch {
        session = ''
      }
      const line = logLine(await now($), { session, ...f })
      await changeShared(
        {
          read: () => readShared($, path),
          write: async (text, ifVersion) => (await $.fs.write(path, text, { ifVersion })).isSet,
          sleep: ms => new Promise<void>(resolve => void $.clock.after(ms, () => resolve())), // a `$.clock.sleep` would spend the hook's own 10 seconds
        },
        old => appendLog(old, line),
      )
    } catch {
      // Logging never breaks anything.
    }
  })
  return logChain
}

/** The shared switchboard, re-read at most every few seconds; read errors keep the last value. */
async function isSwitchedOff($: $T): Promise<boolean> {
  const t = await now($)
  if (t - switchReadAt < SWITCH_TTL_MS) return switchOff
  switchReadAt = t
  try {
    const h = await resolveHome($)
    if (!h) return (switchOff = false)
    const path = `${h}/.claude/mods/switches.json`
    if (!(await $.fs.exists(path))) return (switchOff = false)
    switchOff = switchedOff(String(await $.fs.read(path)))
  } catch {
    // unreadable: keep the last known value
  }
  return switchOff
}

async function cwdOf($: $T): Promise<string> {
  try {
    return await $.session.cwd()
  } catch {
    return ''
  }
}

/** A file's text, or null when it is missing or cannot be read. */
async function readText($: $T, path: string): Promise<string | null> {
  if (!path) return null
  try {
    if (!(await $.fs.exists(path))) return null
    return String(await $.fs.read(path))
  } catch {
    return null
  }
}

async function contextTokens($: $T): Promise<{ tokens: number | null; modelWindow?: number }> {
  try {
    const u = await $.session.usage()
    return { tokens: knownTokens(u?.context?.tokens), modelWindow: u?.context?.window }
  } catch {
    return { tokens: null }
  }
}

/**
 * The window this chat compacts at, resolved once per chat and cached (1.1.0): Claude Code fixes a
 * running chat's window, so another chat saving a new size later must not move this chat's notice.
 * Re-resolved after a `/autocompact <size>` in this chat (see the command.run hook) or when the
 * session's model changes.
 */
let windowCache: { model: string; info: WindowInfo } | undefined

async function resolveFresh($: $T, windowSetting: number, modelWindow: number | undefined, model: string): Promise<WindowInfo | null> {
  let env: string | undefined
  let fromSettings: unknown
  let modelSettings: unknown
  try {
    env = await $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW')
  } catch {
    env = undefined
  }
  try {
    fromSettings = await $.settings.read({ key: 'autoCompactWindow' })
  } catch {
    fromSettings = undefined
  }
  try {
    modelSettings = await $.settings.read({ key: 'modelSettings' })
  } catch {
    modelSettings = undefined
  }
  return resolveWindow({ setting: windowSetting, env, modelSettings, model: model || undefined, settings: fromSettings, modelWindow })
}

async function windowInfo($: $T, windowSetting: number, modelWindow: number | undefined): Promise<WindowInfo | null> {
  let model = ''
  try {
    model = await $.session.model()
  } catch {
    model = ''
  }
  if (windowCache && windowCache.model === model) return windowCache.info
  const info = await resolveFresh($, windowSetting, modelWindow, model)
  if (info) windowCache = { model, info } // an unknown window is asked again next time
  return info
}

async function getCycle($: $T): Promise<CompactionKeeperCycle> {
  try {
    const { value } = await $.state.get(CYCLE)
    return value ?? EMPTY_CYCLE
  } catch {
    return EMPTY_CYCLE
  }
}

async function setCycle($: $T, v: CompactionKeeperCycle): Promise<void> {
  try {
    await $.state.set(CYCLE, v)
  } catch {
    // a lost write only means the notice may fire once more
  }
}

function summaryLength(r: SessionCompactResult): number | undefined {
  if (!r || r.skip !== undefined || !Array.isArray(r.messages) || !r.messages.length) return undefined
  const first = r.messages[0]
  return typeof first?.text === 'string' ? first.text.length : undefined
}

let settings: Settings = DEFAULTS

async function statePath($: $T): Promise<string> {
  if (!settings.stateFile) return ''
  return expandPath(settings.stateFile, await cwdOf($), await resolveHome($))
}


/** The block this mod adds to a compaction's instructions; core alone if anything fails. */
async function ours($: $T, reserved: number): Promise<{ text: string; note?: string }> {
  try {
    const path = await statePath($)
    const state = path ? await readText($, path) : null
    let extra: string | null = settings.extraInstructions || null
    let note: string | undefined
    if (extra && looksLikePath(extra)) {
      const p = expandPath(extra, await cwdOf($), await resolveHome($))
      extra = await readText($, p)
      if (extra === null) note = `extra instructions file not found: ${p}`
    }
    if (settings.stateFile && state === null) note = [note, `state file not found: ${path || settings.stateFile}`].filter(Boolean).join('; ')
    const built = buildInstructions({ statePath: path, state, extra, reserved })
    if (built.stateTrimmed) note = [note, `state file trimmed to ${built.stateChars} chars`].filter(Boolean).join('; ')
    return { text: built.text, note }
  } catch (err) {
    return { text: CORE_INSTRUCTIONS, note: `fell back to core instructions: ${ms(err)}` }
  }
}


async function checkNotice($: $T): Promise<void> {
  if (!settings.notice || checking) return
  checking = true
  try {
    if (await isSwitchedOff($)) return
    const cycle = await getCycle($)
    if (cycle.noticeFired) return
    const { tokens, modelWindow } = await contextTokens($)
    if (tokens === null) return // unknown size: stay silent, never read as 0
    const info = await windowInfo($, settings.window, modelWindow)
    if (!info || tokens < noticeAt(info, settings.noticeLead)) return
    await setCycle($, { ...cycle, noticeFired: true })
    const path = (await statePath($)) || null
    const text = noticeMessage(tokens, info, settings.noticeText, path)
    const r = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
    if (r && 'deny' in r && r.deny !== undefined) {
      await log($, { event: 'error', tokens, note: `notice refused: ${r.deny}` })
      return
    }
    await log($, { event: 'notice', tokens, sent: text.length, note: `window ${info.window} (${info.source}), fires at ${noticeAt(info, settings.noticeLead)}` })
  } catch (err) {
    await log($, { event: 'error', note: `notice check failed: ${ms(err)}` })
  } finally {
    checking = false
  }
}

export const register: Register = (on, options) => {
  settings = readSettings(options as Readonly<Record<string, unknown>> | undefined)

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      await resolveHome($)
      await $.command.register({
        name: 'compaction-keeper',
        description: 'Show compaction-keeper\'s settings: summary instructions, state file, size notice and compaction window.',
      })
    } catch (err) {
      await log($, { event: 'error', note: `setup failed: ${ms(err)}` })
    }
    return r
  })

  on('command.run', { command: 'compaction-keeper' }, async $ => {
    try {
      const path = await statePath($)
      const { tokens, modelWindow } = await contextTokens($)
      const info = await windowInfo($, settings.window, modelWindow)
      let exists: boolean | null = null
      if (path) {
        try {
          exists = await $.fs.exists(path)
        } catch {
          exists = null
        }
      }
      return {
        text: settingsReport({
          settings,
          isOff: await isSwitchedOff($),
          statePath: path,
          stateExists: exists,
          info,
          tokens,
          noticeFired: (await getCycle($)).noticeFired,
          logPath: await logPath($),
        }),
      }
    } catch (err) {
      return { text: `compaction-keeper could not read its settings: ${ms(err)}` }
    }
  })

  // 1.1.0: a `/autocompact <size>` in this chat changes this chat's window: resolve it again.
  on('command.run', { command: 'autocompact' }, async ($, e, next) => {
    const r = await next(e)
    if (e.args.trim()) windowCache = undefined
    return r
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    if (await isSwitchedOff($)) return next(e)
    const { tokens } = await contextTokens($)
    const given = typeof e.instructions === 'string' ? e.instructions.trim() : ''
    const block = await ours($, given ? given.length + 2 : 0)
    const instructions = given ? `${given}\n\n${block.text}` : block.text
    await log($, { event: 'pre', tokens, trigger: e.trigger, sent: block.text.length, note: [e.agentId ? `agent ${e.agentId}` : '', block.note ?? ''].filter(Boolean).join('; ') })

    let r: SessionCompactResult
    try {
      r = await next({ ...e, instructions })
    } catch (err) {
      // A cut connection ends a compaction here. Nothing was compacted, so nothing is counted; it can run again.
      await log($, { event: 'error', tokens, trigger: e.trigger, note: `compaction failed: ${ms(err)}` })
      throw err
    }

    try {
      if (r.skip !== undefined) {
        await log($, { event: 'skip', tokens, trigger: e.trigger, note: `held back by another hook: ${r.skip}` })
        return r
      }
      if (e.trigger === 'precompute' || e.agentId !== undefined) return r
      const cycle = await getCycle($)
      await setCycle($, { noticeFired: false, compactions: cycle.compactions + 1 })
      const path = (await statePath($)) || null
      const exists = path ? (await readText($, path)) !== null : false
      const note = postCompactNote(e.trigger, exists ? path : null)
      await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: note }] } })
      await log($, { event: 'post', tokens: r.tokensBefore ?? tokens, trigger: e.trigger, sent: note.length, summary: summaryLength(r), note: r.tokensAfter ? `after ${r.tokensAfter}` : undefined })
    } catch (err) {
      await log($, { event: 'error', trigger: e.trigger, note: `after compaction: ${ms(err)}` })
    }
    return r
  }).catch(async ($, e, next) => {
    // Never block a compaction: replay what `next` settled to, or let it run untouched.
    if (!next.called) await log($, { event: 'error', trigger: e.trigger, note: 'hook failed before compaction; passed through unchanged' })
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) await checkNotice($)
    return r
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) await checkNotice($)
    return r
  })
}
