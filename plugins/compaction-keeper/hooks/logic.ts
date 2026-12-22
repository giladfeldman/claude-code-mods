// compaction-keeper: the pure parts (no $), tested in logic.test.ts.

/** Claude Code reads at most this many characters of a PreCompact hook's instructions. */
export const MAX_CHARS = 10_000
/** Measured: the first automatic compaction comes at about the window minus this. */
export const COMPACT_MARGIN = 35_000
/** The window Claude Code uses by default on a model whose own limit is 1M tokens. */
export const NATIVE_1M_DEFAULT = 400_000
export const NATIVE_1M = 1_000_000
export const DEFAULT_LEAD = 50_000
export const LOG_KEEP_LINES = 500
export const PLUGIN = 'compaction-keeper'

export const DEFAULT_NOTICE_TEXT =
  'write a short progress note to the state file if one is configured, otherwise summarise progress in your reply'

/** Never trimmed. The order of the seven parts is the order the summary should keep. */
export const CORE_INSTRUCTIONS = [
  'Instructions for this summary (from the compaction-keeper plugin). The summary replaces the earlier',
  'conversation, so write it for whoever continues the work. Keep the following, explicitly, under these',
  'headings and in this order:',
  '1. Goal as first asked: the user\'s goal as first stated (quote it if it is short), and any later change to it.',
  '2. Constraints and decisions: every constraint and decision the user stated, verbatim where it is short.',
  '3. Done and verified: work finished AND verified, with the file paths and how each item was checked',
  '   (the test, command or inspection, and its result).',
  '4. Started, not finished: work begun but not complete, where it stands, and its file paths.',
  '5. Waiting on the user: open questions put to the user that are not yet answered.',
  '6. Next steps: the exact next steps, in order.',
  '7. Files to re-read: the path of every plan, handoff or state file mentioned in the conversation.',
  'Rules: quote the user\'s instructions rather than paraphrase them where they are short. Never mark',
  'anything done or verified that the conversation does not show was verified; when in doubt, put it under',
  '"Started, not finished" and say what is unverified. Drop bulk (whole file contents, long command output)',
  'but keep its conclusion and where the full version is saved.',
].join('\n')

const TRIM_MARK = '\n[... trimmed by compaction-keeper to fit the 10,000-character limit ...]\n'

export type Settings = {
  stateFile: string
  extraInstructions: string
  notice: boolean
  noticeLead: number
  noticeText: string
  window: number
}

export const DEFAULTS: Settings = {
  stateFile: '',
  extraInstructions: '',
  notice: false,
  noticeLead: DEFAULT_LEAD,
  noticeText: '',
  window: 0,
}

/** The plugin's options as the engine hands them over, checked field by field. */
export function readSettings(options: Readonly<Record<string, unknown>> | undefined): Settings {
  const o = options ?? {}
  const str = (k: string, d: string) => (typeof o[k] === 'string' ? (o[k] as string).trim() : d)
  const num = (k: string, d: number) => {
    const v = typeof o[k] === 'number' ? (o[k] as number) : typeof o[k] === 'string' ? Number(o[k]) : NaN
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : d
  }
  const bool = (k: string, d: boolean) => (typeof o[k] === 'boolean' ? (o[k] as boolean) : o[k] === 'true' ? true : o[k] === 'false' ? false : d)
  return {
    stateFile: str('stateFile', DEFAULTS.stateFile),
    extraInstructions: str('extraInstructions', DEFAULTS.extraInstructions),
    notice: bool('notice', DEFAULTS.notice),
    noticeLead: num('noticeLead', DEFAULTS.noticeLead),
    noticeText: str('noticeText', DEFAULTS.noticeText),
    window: num('window', DEFAULTS.window),
  }
}

/** Forward slashes, no trailing slash. */
export function slashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '')
}

/** The state file's path with `{cwd}` and a leading `~` filled in; '' when none is set. */
export function expandPath(template: string, cwd: string, home: string): string {
  let p = template.trim()
  if (!p) return ''
  if (p.includes('{cwd}')) {
    if (!cwd) return ''
    p = p.split('{cwd}').join(slashes(cwd))
  }
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    if (!home) return ''
    p = slashes(home) + p.slice(1)
  }
  return p.replace(/\\/g, '/')
}

/** Extra instructions given as a single line that looks like a file path (read the file then). */
export function looksLikePath(text: string): boolean {
  const t = text.trim()
  if (!t || t.length > 400 || /[\r\n]/.test(t)) return false
  return /^(~[\\/]|\/|[A-Za-z]:[\\/]|\.{1,2}[\\/]|\{cwd\})/.test(t) && /\.[A-Za-z0-9]{1,6}$/.test(t)
}

/**
 * The newest checkpoint section of a Markdown file: from the last heading whose text holds
 * "checkpoint" to the next heading of the same or a higher level. Null when there is none.
 */
export function newestCheckpoint(text: string): { start: number; end: number } | null {
  const lines = text.split('\n')
  const offsets: number[] = []
  let at = 0
  for (const l of lines) {
    offsets.push(at)
    at += l.length + 1
  }
  let found = -1
  let level = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^(#{1,6})\s+(.*)$/.exec(lines[i]!)
    if (m && /checkpoint/i.test(m[2]!)) {
      found = i
      level = m[1]!.length
      break
    }
  }
  if (found < 0) return null
  let end = text.length
  for (let j = found + 1; j < lines.length; j++) {
    const m = /^(#{1,6})\s+/.exec(lines[j]!)
    if (m && m[1]!.length <= level) {
      end = offsets[j]!
      break
    }
  }
  return { start: offsets[found]!, end }
}

/**
 * Cuts the state file to `budget` characters: the head, then the newest checkpoint section
 * (whole where it fits). With no checkpoint section: the head and the tail.
 */
export function trimState(text: string, budget: number): string {
  if (budget <= 0) return ''
  if (text.length <= budget) return text
  const room = budget - TRIM_MARK.length
  if (room <= 0) return text.slice(0, budget)
  const cp = newestCheckpoint(text)
  if (cp) {
    let section = text.slice(cp.start, cp.end)
    const headStart = cp.start === 0 ? '' : text.slice(0, cp.start)
    if (!headStart) return section.slice(0, budget)
    // Keep at least a quarter for the head; the section gets the rest.
    const headMin = Math.min(headStart.length, Math.floor(room / 4))
    if (section.length > room - headMin) section = section.slice(0, room - headMin)
    const head = headStart.slice(0, room - section.length)
    return head.length === headStart.length ? head + section : head + TRIM_MARK + section
  }
  const headLen = Math.ceil(room * 0.6)
  return text.slice(0, headLen) + TRIM_MARK + text.slice(text.length - (room - headLen))
}

export type Instructions = { text: string; stateChars: number; stateTrimmed: boolean; extraChars: number }

/**
 * Core instructions, then the state file (labelled), then the extra instructions; never over MAX_CHARS
 * together with `reserved`, the characters of the instructions that come before this block (the person's
 * own, or another mod's). The core is never cut.
 */
export function buildInstructions(args: { statePath?: string; state?: string | null; extra?: string | null; reserved?: number }): Instructions {
  const max = Math.max(CORE_INSTRUCTIONS.length, MAX_CHARS - (args.reserved ?? 0))
  let text = CORE_INSTRUCTIONS
  let room = max - text.length
  let extraBlock = ''
  const extra = (args.extra ?? '').trim()
  if (extra) {
    const head = '\n\nAdditional instructions for this summary:\n'
    const fit = room - head.length
    if (fit > 0) extraBlock = head + extra.slice(0, fit)
    room -= extraBlock.length
  }
  let stateBlock = ''
  let stateChars = 0
  let stateTrimmed = false
  const state = args.state ?? ''
  if (state.trim() && args.statePath) {
    const head =
      `\n\nAuthoritative plan: the state file ${args.statePath}, as it stood at this compaction. ` +
      'Treat it as the authoritative plan: keep its goal, its latest checkpoint and its next steps in the summary, ' +
      'and name its path so it can be re-read.\n<<<STATE FILE\n'
    const tail = '\nSTATE FILE>>>'
    const fit = room - head.length - tail.length
    if (fit > 0) {
      const body = trimState(state, fit)
      stateTrimmed = body.length < state.length
      stateChars = body.length
      stateBlock = head + body + tail
    }
  }
  text += stateBlock + extraBlock
  return { text: text.slice(0, max), stateChars, stateTrimmed, extraChars: extraBlock ? extra.length : 0 }
}

/** What Claude is told right after a compaction. */
export function postCompactNote(trigger: string, statePath: string | null): string {
  const first = `This conversation was just compacted (${trigger}): the summary above stands in for the earlier messages.`
  return statePath
    ? `${first} Before continuing, re-read the state file ${statePath}; it is the authoritative plan for this work.`
    : `${first} Check the summary's next steps and open questions before continuing.`
}

export type WindowSource = 'setting' | 'env' | 'model-settings' | 'model-settings-auto' | 'settings' | 'model-default' | 'model-limit'
export type WindowInfo = { window: number; source: WindowSource; point: number }

const positive = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

/**
 * The window saved for one model under `modelSettings` (what `/autocompact <size>` writes since
 * Claude Code 2.1.288): a token count, 'auto' (the model's tuned default), or null when none is
 * saved. Keys are model ids as `$.session.model()` gives them (`claude-opus-5-5`); a `[1m]`
 * suffix is also tried without it.
 */
export function modelSettingsWindow(modelSettings: unknown, model: string | undefined): number | 'auto' | null {
  if (!model || !modelSettings || typeof modelSettings !== 'object') return null
  const all = modelSettings as Record<string, unknown>
  const keys = [model, model.replace(/\[1m\]$/i, '')]
  for (const k of keys) {
    const entry = all[k]
    if (!entry || typeof entry !== 'object') continue
    const v = (entry as Record<string, unknown>).autoCompactWindow
    if (typeof v === 'string' && v.trim().toLowerCase() === 'auto') return 'auto'
    const n = positive(v)
    if (n) return n
  }
  return null
}

/** The model's tuned default: 400,000 on a native 1M model, else the model's own limit. */
function modelDefault(model: number | null): [number, WindowSource] | null {
  if (!model) return null
  return model >= NATIVE_1M ? [NATIVE_1M_DEFAULT, 'model-default'] : [model, 'model-limit']
}

/**
 * The window automatic compaction measures against, first found:
 * 1. the plugin's own `window` setting (an override for this mod's notice only);
 * 2. CLAUDE_CODE_AUTO_COMPACT_WINDOW (Claude Code: beats the command, the flag and settings);
 * 3. `modelSettings[<session model>].autoCompactWindow` (a size, or 'auto' = the model's default),
 *    which the docs rank above the top-level key;
 * 4. top-level `autoCompactWindow` in settings;
 * 5. the model's default (400,000 on a native 1M model, else the model's limit).
 * Never above the model's limit when that is known. Null when nothing is known.
 * Not covered: the `--autocompact` launch flag (a mod cannot read it), which ranks between 2 and 3.
 */
export function resolveWindow(a: {
  setting?: number
  env?: string
  modelSettings?: unknown
  model?: string
  settings?: unknown
  modelWindow?: number
}): WindowInfo | null {
  const model = positive(a.modelWindow)
  let window: number | null = null
  let source: WindowSource = 'setting'
  const s = positive(a.setting)
  const e = positive(a.env)
  const ms = modelSettingsWindow(a.modelSettings, a.model)
  const st = positive(a.settings)
  if (s) [window, source] = [s, 'setting']
  else if (e) [window, source] = [e, 'env']
  else if (ms === 'auto') {
    const d = modelDefault(model)
    if (d) [window, source] = [d[0], 'model-settings-auto']
  } else if (ms) [window, source] = [ms, 'model-settings']
  else if (st) [window, source] = [st, 'settings']
  else {
    const d = modelDefault(model)
    if (d) [window, source] = d
  }
  if (!window) return null
  if (model && window > model) window = model
  return { window, source, point: Math.max(0, window - COMPACT_MARGIN) }
}

/** The context size at which the notice fires. */
export function noticeAt(info: WindowInfo, lead: number): number {
  return Math.max(1, info.point - lead)
}

/** A context reading that can be trusted: a positive finite number, else null (never 0). */
export function knownTokens(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
}

/**
 * The size notice. A custom text may use {tokens}, {point}, {window} and {stateFile}. The
 * default asks for a progress note in the state file when one is set, else in the reply.
 */
export function noticeMessage(tokens: number, info: WindowInfo, text: string, statePath: string | null): string {
  const custom = text.trim()
  const fill = (s: string) =>
    s
      .split('{tokens}').join(fmt(tokens))
      .split('{point}').join(fmt(info.point))
      .split('{window}').join(fmt(info.window))
      .split('{stateFile}').join(statePath ?? '(no state file configured)')
  const head =
    `Context size note: this conversation now holds about ${fmt(tokens)} tokens. Claude Code compacts it ` +
    `automatically at about ${fmt(info.point)} tokens (its ${fmt(info.window)}-token compaction window minus ` +
    `${fmt(COMPACT_MARGIN)}), so a compaction is coming soon.`
  const ask = statePath
    ? `Finish the step in hand, then write a short progress note to the state file ${statePath} (what is done and verified, what is in progress, the exact next steps).`
    : 'Finish the step in hand, then summarise progress in your reply (what is done and verified, what is in progress, the exact next steps).'
  return `${head}\n\n${custom ? fill(custom) : ask}`
}

export function fmt(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

/** Whether switches.json turns this mod off. Throws on unreadable JSON. */
export function switchedOff(json: string): boolean {
  const data: unknown = JSON.parse(json)
  return !!data && typeof data === 'object' && (data as Record<string, unknown>)[PLUGIN] === false
}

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

/** The home folder from an installed copy's path (~/.claude/plugins/...); '' when the root is elsewhere. */
export function homeFromRoot(root: string): string {
  const p = root.replace(/\\/g, '/')
  const i = p.indexOf('/.claude/plugins/')
  return i > 0 ? p.slice(0, i) : ''
}

export type LogFields = {
  event: 'pre' | 'post' | 'notice' | 'error' | 'skip'
  session?: string
  tokens?: number | null
  trigger?: string
  sent?: number
  summary?: number
  note?: string
}

/** One log line: ISO time, session id prefix, then key=value fields ('-' for unknown). */
export function logLine(nowMs: number, f: LogFields): string {
  const v = (x: unknown) => (x === undefined || x === null || x === '' ? '-' : String(x))
  const parts = [
    new Date(nowMs).toISOString(),
    `session=${v(f.session ? f.session.slice(0, 8) : '')}`,
    `event=${f.event}`,
    `tokens=${v(f.tokens)}`,
    `trigger=${v(f.trigger)}`,
    `sent=${v(f.sent)}`,
    `summary=${v(f.summary)}`,
  ]
  if (f.note) parts.push(`note=${f.note.replace(/\s+/g, ' ').slice(0, 200)}`)
  return parts.join(' ')
}

/** The log with one more line, keeping the newest LOG_KEEP_LINES. */
export function appendLog(old: string, line: string): string {
  const lines = old ? old.replace(/\r/g, '').trimEnd().split('\n') : []
  lines.push(line.replace(/\r?\n/g, ' '))
  return `${lines.slice(-LOG_KEEP_LINES).join('\n')}\n`
}

/** The /compaction-keeper report. */
export function settingsReport(a: {
  settings: Settings
  isOff: boolean
  statePath: string
  stateExists: boolean | null
  info: WindowInfo | null
  tokens: number | null
  noticeFired: boolean
  logPath: string
}): string {
  const s = a.settings
  const lines = [
    `compaction-keeper: ${a.isOff ? 'SWITCHED OFF in ~/.claude/mods/switches.json' : 'on'}`,
    '- Summary instructions: added to every compaction (manual and automatic).',
    `- State file: ${s.stateFile ? `${s.stateFile}${a.statePath && a.statePath !== s.stateFile ? ` -> ${a.statePath}` : ''} (${a.stateExists === null ? 'unknown' : a.stateExists ? 'exists' : 'not found'})` : 'none'}`,
    `- Extra instructions: ${s.extraInstructions ? (looksLikePath(s.extraInstructions) ? `file ${s.extraInstructions}` : `${s.extraInstructions.length} characters of text`) : 'none'}`,
    `- Size notice: ${s.notice ? 'ON' : 'off'}${s.notice ? `, lead ${fmt(s.noticeLead)} tokens, text: ${s.noticeText ? 'custom' : 'default'}` : ''}`,
    `- Compaction window: ${a.info ? `${fmt(a.info.window)} (from ${a.info.source}${s.window ? '' : ', no window setting in this plugin'}); compaction expected near ${fmt(a.info.point)}` : 'unknown'}`,
  ]
  if (s.notice && a.info) lines.push(`- Notice fires at: ${fmt(noticeAt(a.info, s.noticeLead))} tokens, once per compaction cycle (${a.noticeFired ? 'already fired this cycle' : 'not yet fired this cycle'})`)
  lines.push(`- Context now: ${a.tokens === null ? 'unknown' : `${fmt(a.tokens)} tokens`}`)
  lines.push(`- Log: ${a.logPath || 'unavailable (no home folder found)'}`)
  lines.push('Change these in /config (compaction-keeper rows) or under pluginConfigs in settings.json.')
  return lines.join('\n')
}
