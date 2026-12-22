// brain-dump: the pure parts (no engine calls), so each rule is testable alone.

/** Fixed wording (from the spec). */
export const ORIGINAL_HEADING =
  'ORIGINAL NOTES (my words before shaping, kept for the record; if the brief above contradicts them, ask me)'
/** Fixed wording (from the spec). */
export const ATTACHED_HEADING =
  'ATTACHED FILES (sent with my original message; open each one with the Read tool before you start)'

export const BRIEF_HEADINGS = ['THE JOB', 'THE WHY', 'THE GUARDRAILS', 'DONE MEANS'] as const

export const MIN_WORDS = 60
export const MAX_QUESTIONS = 3
export const MAX_OPTIONS = 3

// ---------------------------------------------------------------- triggers

/** The keyword at the very start, as a whole word, with any trailing `: , . ; -` and spaces. */
const KEYWORD = /^brain[ -]?dump(?![\p{L}\p{N}_])[\s:,.;-]*/iu

/**
 * If the trimmed text starts with the keyword, the text after it (trimmed, maybe empty);
 * otherwise null.
 */
export function stripKeyword(text: string): string | null {
  const t = text.trim()
  const m = KEYWORD.exec(t)
  if (!m) return null
  return t.slice(m[0].length).trim()
}

export function isSlashCommand(text: string): boolean {
  return text.trim().startsWith('/')
}

export function wordCount(text: string): number {
  return text.split(/\s+/).filter(w => w.length > 0).length
}

const HEADING_LINE = /^#{1,6} /
const LIST_LINE = /^(?:[-*•]|\d+[.)]) /

/** Whether the text already reads as a brief, handoff or list rather than loose prose. */
export function isStructured(text: string): boolean {
  if (text.includes('THE JOB')) return true
  if (text.includes('```')) return true
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0)
  if (lines.some(l => HEADING_LINE.test(l))) return true
  const listLines = lines.filter(l => LIST_LINE.test(l)).length
  return listLines >= 3 && listLines / lines.length >= 0.4
}

export type OfferContext = {
  text: string
  /** True only when the engine confirmed the chat has no earlier messages. */
  isFirst: boolean
  /** True when the person typed it while Claude was still working on a turn. */
  isMidTurn: boolean
}

/** Path B: whether to ask "shape it?" for this prompt. */
export function shouldOffer(c: OfferContext): boolean {
  if (!c.isFirst || c.isMidTurn) return false
  if (isSlashCommand(c.text)) return false
  if (isStructured(c.text)) return false
  return wordCount(c.text) >= MIN_WORDS
}

export type Trigger = { path: 'keyword'; dump: string } | { path: 'offer'; dump: string } | { path: 'none' }

/** Which path, if any, a typed prompt takes (on/off and origin are checked by the caller). */
export function classify(c: OfferContext): Trigger {
  if (isSlashCommand(c.text)) return { path: 'none' }
  const rest = stripKeyword(c.text)
  if (rest !== null) return rest ? { path: 'keyword', dump: rest } : { path: 'none' }
  if (shouldOffer(c)) return { path: 'offer', dump: c.text.trim() }
  return { path: 'none' }
}

// ---------------------------------------------------------------- text cleaning

/** Em and en dashes become ", " (with the spaces around them absorbed). */
export function replaceDashes(text: string): string {
  return text.replace(/[ \t]*[–—][ \t]*/g, ', ')
}

/** Removes one code fence wrapped around the whole text, if there is one. */
export function stripFence(text: string): string {
  const t = text.trim()
  const m = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(t)
  return m ? m[1]!.trim() : t
}

// ---------------------------------------------------------------- gap questions

export type GapQuestion = { question: string; options: string[] }

function optionText(o: unknown): string {
  if (typeof o === 'string') return o
  if (o && typeof o === 'object') {
    const r = o as Record<string, unknown>
    for (const k of ['label', 'option', 'text', 'value']) if (typeof r[k] === 'string') return r[k] as string
  }
  return ''
}

function asQuestion(q: unknown): GapQuestion | null {
  if (!q || typeof q !== 'object') return null
  const r = q as Record<string, unknown>
  let question = typeof r.question === 'string' ? r.question : typeof r.text === 'string' ? r.text : ''
  question = replaceDashes(question).trim()
  if (!question) return null
  if (!question.endsWith('?')) question = `${question.replace(/[\s.:;,!]+$/, '')}?`
  const seen = new Set<string>()
  const options: string[] = []
  for (const raw of Array.isArray(r.options) ? r.options : []) {
    const o = replaceDashes(optionText(raw)).trim()
    if (!o) continue
    if (/^other\b/i.test(o)) continue
    const key = o.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    options.push(o)
    if (options.length === MAX_OPTIONS) break
  }
  return options.length >= 2 ? { question, options } : null
}

/**
 * Reads the gap check's reply. Tolerates a code fence and text around the JSON object.
 * Throws when no JSON object with a `questions` list can be found.
 */
export function parseGaps(reply: string): GapQuestion[] {
  const t = stripFence(reply)
  const start = t.indexOf('{')
  const end = t.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('no JSON object in the reply')
  let data: unknown
  try {
    data = JSON.parse(t.slice(start, end + 1))
  } catch (err) {
    throw new Error(`bad JSON: ${String(err).slice(0, 80)}`)
  }
  const list = (data as Record<string, unknown> | null)?.questions
  if (!Array.isArray(list)) throw new Error('the JSON has no "questions" list')
  const out: GapQuestion[] = []
  for (const q of list) {
    const ok = asQuestion(q)
    if (ok) out.push(ok)
    if (out.length === MAX_QUESTIONS) break
  }
  return out
}

// ---------------------------------------------------------------- the brief

const HEADING_RE = new RegExp(`^[#*_\\s]*(${BRIEF_HEADINGS.join('|')})[*_\\s]*:?[*_\\s]*(.*)$`)

/**
 * Cleans the brief call's reply: strips a surrounding fence, replaces dashes, drops any
 * preamble before THE JOB and writes each heading alone on its line.
 */
export function cleanBrief(reply: string): string {
  const lines = replaceDashes(stripFence(reply)).split(/\r?\n/)
  const out: string[] = []
  let started = false
  for (const line of lines) {
    const m = HEADING_RE.exec(line)
    if (m) {
      if (m[1] === 'THE JOB') started = true
      if (!started) continue
      out.push(m[1]!)
      const rest = m[2]!.trim()
      if (rest) out.push(rest)
      continue
    }
    if (started) out.push(line.trimEnd())
  }
  return (started ? out.join('\n') : replaceDashes(stripFence(reply))).trim()
}

/** The headings missing from a cleaned brief (each must stand alone on a line). */
export function missingHeadings(brief: string): string[] {
  const lines = new Set(brief.split('\n').map(l => l.trim()))
  return BRIEF_HEADINGS.filter(h => !lines.has(h))
}

/** Brief, then the person's own words, then the saved attachments (if any). */
export function assemble(brief: string, dump: string, files: readonly string[]): string {
  let text = `${brief.trim()}\n\n${ORIGINAL_HEADING}\n${dump.trim()}`
  if (files.length) text += `\n\n${ATTACHED_HEADING}\n${files.map(f => `- ${f}`).join('\n')}`
  return text
}

// ---------------------------------------------------------------- model prompts

export const GAP_SYSTEM = `You read a person's unedited brain dump: a loose, spoken-style request they are about to hand to an AI assistant. Your only job is to spot real gaps that would make the work go wrong if nobody resolved them first.

A real gap is one of these:
1. Two instructions in the dump that contradict each other.
2. A missing fact that would change the work itself: who it is for, when it is due, what format it must take, or which source to use.

Never ask about style, tone, wording, nice-to-haves, or anything the dump already settles or a sensible worker could decide alone. Most dumps are clear enough; then return no questions.

Reply with one JSON object and nothing else:
{"questions": [{"question": "Short question?", "options": ["first choice", "second choice"]}]}

Rules:
- 0 to 3 questions. Each is one short sentence ending with a question mark.
- Each question has 2 or 3 short options of a few words.
- For a contradiction, each side of it is one option.
- Never add an "Other" option; the person can type their own answer.
- Do not use em dashes or en dashes.`

export const BRIEF_SYSTEM = `You rewrite a person's brain dump into a short brief that they will check and send to an AI assistant as their own message.

Write exactly four parts, in this order. Put each heading alone on its own line, spelled exactly like this:
THE JOB
THE WHY
THE GUARDRAILS
DONE MEANS

What goes where:
- THE JOB: what I want done, in one to three short lines.
- THE WHY: the purpose and the context behind it.
- THE GUARDRAILS: "- " bullets with constraints, limits, things to avoid, sources and tools to use.
- DONE MEANS: "- " bullets saying how I will know the work is finished.

Rules:
- Keep every fact, name, number, date, link, file path and tool the dump mentions. Cut only filler and repetition.
- Add nothing that is not in the dump or in the answers below it. Never guess.
- When the dump says nothing that belongs in a part, that part reads exactly: unknown: ask me
- Put each answer to a gap question in the part it belongs to. Where a question was skipped, write unknown: ask me in that part.
- Write as me (I, we, my), in plain, short English and short lines.
- Copy slash commands (for example /compact or /review), file paths, URLs, DOIs, code and quoted text exactly as written. Never rename, reword or leave out a slash command.
- Do not use em dashes or en dashes.
- Output the brief alone: no greeting, no preamble, no closing remark, no code fence.`

export type Answer = { question: string; answer: string | null }

export function gapPrompt(dump: string): string {
  return `Here is the brain dump, between the markers.\n\n<<<DUMP\n${dump}\nDUMP>>>\n\nReturn the JSON object now.`
}

export function briefPrompt(dump: string, answers: readonly Answer[]): string {
  let p = `Here is my brain dump, between the markers.\n\n<<<DUMP\n${dump}\nDUMP>>>\n`
  if (answers.length) {
    p += '\nMy answers to the gap questions:\n'
    for (const a of answers) {
      p += `\nQ: ${a.question}\nA: ${a.answer ?? '(skipped: write "unknown: ask me" in the part this belongs to)'}\n`
    }
  }
  return `${p}\nWrite the brief now.`
}

// ---------------------------------------------------------------- files

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
}

export function extensionFor(mediaType: string | undefined): string {
  return EXT[(mediaType ?? '').toLowerCase().split(';')[0]!.trim()] ?? 'bin'
}

/** A file-name-safe timestamp: 2026-12-13T09-05-01-234Z. */
export function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, '-')
}

/**
 * What to put in the prompt box when the app has put the stopped message back over the brief, or next to it
 * (a dropped message returns to the box; seen live 2026-12-23, even twice). Null: leave the box alone, because it
 * shows the brief, is empty, or holds something of the person's.
 */
export function boxAfterDrop(box: string, brief: string, typed: string): string | null {
  const b = box.trim()
  if (b === '' || b === brief.trim()) return null
  const rest = b.split(brief.trim()).join('').split(typed.trim()).join('').trim()
  return rest === '' ? brief : null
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

/** The home folder from an installed copy's path (the part before `/.claude/plugins/`), or ''. */
export function homeFromRoot(root: string): string {
  const p = root.replace(/\\/g, '/')
  const i = p.indexOf('/.claude/plugins/')
  return i > 0 ? p.slice(0, i) : ''
}

/** Whether switches.json turns brain-dump off. Throws on unreadable JSON. */
export function switchedOff(json: string): boolean {
  const data: unknown = JSON.parse(json)
  return !!data && typeof data === 'object' && (data as Record<string, unknown>)['brain-dump'] === false
}

// ---------------------------------------------------------------- attachments

export const MAX_SLICES = 64
export type MediaPart = { deny?: string; unreadable?: string; base64?: string; mediaType?: string; next?: number }

/** One attachment, all its slices. Throws rather than return part of a file or an empty one. */
export async function readWhole(
  read: (offset: number | undefined) => Promise<MediaPart>,
  declaredType: string | undefined,
  n: number,
): Promise<{ base64: string; mediaType: string | undefined }> {
  let base64 = ''
  let mediaType = declaredType
  let offset: number | undefined
  for (let slices = 0; ; slices++) {
    if (slices >= MAX_SLICES) throw new Error(`attachment ${n} is larger than ${MAX_SLICES} slices`)
    const part = await read(offset)
    if (part.deny !== undefined) throw new Error(`attachment ${n} refused: ${part.deny}`)
    if (part.unreadable !== undefined) throw new Error(`attachment ${n} unreadable: ${part.unreadable}`)
    base64 += part.base64 ?? ''
    mediaType = part.mediaType || mediaType
    if (part.next === undefined) break
    offset = part.next
  }
  if (!base64) throw new Error(`attachment ${n} is empty`)
  return { base64, mediaType }
}
