import type { EngineInterface, PromptSubmitInput, PromptSubmitResult, Register } from 'claude-code'

import {
  type Answer,
  assemble,
  BRIEF_SYSTEM,
  briefPrompt,
  classify,
  cleanBrief,
  extensionFor,
  GAP_SYSTEM,
  gapPrompt,
  type GapQuestion,
  homeFromRoot,
  missingHeadings,
  parseGaps,
  stamp,
  switchedOff,
} from './logic'

// brain-dump 1.0.0: offers to turn a long, loose prompt into a short four-part brief,
// asks up to three questions about real gaps first, and puts the brief back in the
// prompt box for the person to check and send. Their own words are kept under it.

const MODEL = 'sonnet'
const GAP_TIMEOUT_MS = 45_000
const GAP_MAX_TOKENS = 700
const BRIEF_TIMEOUT_MS = 60_000
const BRIEF_MAX_TOKENS = 2_000
const SWITCH_TTL_MS = 3_000
/** 4 MiB a slice: 64 slices is a 256 MiB ceiling per attachment. */
const MAX_SLICES = 64
const LOG_KEEP_LINES = 1_000
const STORE_KEY = 'enabled'

const OFFER_QUESTION = 'This looks like a brain dump. Shape it into a clear brief before sending?'
const OPT_SHAPE = 'Shape it'
const OPT_AS_IS = 'Send as is'

let home = ''
let switchOff = false
let switchReadAt = -Infinity

// ---------------------------------------------------------------- small helpers

function ms(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 200)
}

async function resolveHome($: EngineInterface): Promise<string> {
  if (home) return home
  home = homeFromRoot($.plugin.root)
  if (!home) {
    // A folder loaded with --plugin-dir outside ~/.claude: fall back to the environment.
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

let logChain: Promise<void> = Promise.resolve()

/** Appends one line to the log; calls run one after another so no line is lost. */
function log($: EngineInterface, line: string): Promise<void> {
  logChain = logChain.then(() => writeLog($, line))
  return logChain
}

async function writeLog($: EngineInterface, line: string): Promise<void> {
  try {
    const h = await resolveHome($)
    if (!h) return
    const path = `${h}/.claude/mods-logs/brain-dump.log`
    const old = (await $.fs.exists(path)) ? String(await $.fs.read(path)) : ''
    const lines = old ? old.trimEnd().split('\n').slice(-(LOG_KEEP_LINES - 1)) : []
    lines.push(`${new Date(await $.clock.now()).toISOString()} ${line.replace(/\r?\n/g, ' ')}`)
    await $.fs.write(path, `${lines.join('\n')}\n`)
  } catch {
    // Logging must never break a prompt.
  }
}

/** The shared switchboard, re-read at most every few seconds; read errors keep the last value. */
async function isSwitchedOff($: EngineInterface): Promise<boolean> {
  let now = 0
  try {
    now = await $.clock.now()
  } catch {
    now = Date.now()
  }
  if (now - switchReadAt < SWITCH_TTL_MS) return switchOff
  switchReadAt = now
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

async function isEnabled($: EngineInterface): Promise<boolean> {
  try {
    return (await $.store.get(STORE_KEY)) !== false
  } catch {
    return true
  }
}

/** True only when the engine says the conversation holds no earlier messages. */
async function isFirstMessage($: EngineInterface): Promise<boolean> {
  try {
    const rows = await $.session.messages()
    return Array.isArray(rows) && rows.length === 0
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- shaping steps

async function saveAttachments(
  $: EngineInterface,
  list: NonNullable<PromptSubmitInput['attachments']>,
): Promise<string[]> {
  const h = await resolveHome($)
  if (!h) throw new Error('no home folder to save into')
  const dir = `${h}/.claude/mods-logs/brain-dump-attachments`
  const at = stamp(await $.clock.now())
  const saved: string[] = []
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!
    if (!item.id) throw new Error(`attachment ${i + 1} has no handle to read`)
    let base64 = ''
    let mediaType = item.mediaType
    let offset: number | undefined
    let slices = 0
    for (;;) {
      if (++slices > MAX_SLICES) throw new Error(`attachment ${i + 1} is larger than ${MAX_SLICES} slices`)
      const part = await $.prompt.media(offset === undefined ? { id: item.id } : { id: item.id, offset })
      if (part.deny !== undefined) throw new Error(`attachment ${i + 1} refused: ${part.deny}`)
      if (part.unreadable !== undefined) throw new Error(`attachment ${i + 1} unreadable: ${part.unreadable}`)
      base64 += part.base64
      mediaType = part.mediaType || mediaType
      if (part.next === undefined) break
      offset = part.next
    }
    const path = `${dir}/${at}-${i + 1}.${extensionFor(mediaType)}`
    await $.fs.write(path, { base64 })
    saved.push(path)
  }
  return saved
}

async function gapCheck($: EngineInterface, dump: string): Promise<GapQuestion[]> {
  try {
    const r = await $.model.complete({
      model: MODEL,
      effort: 'low',
      system: GAP_SYSTEM,
      prompt: gapPrompt(dump),
      maxTokens: GAP_MAX_TOKENS,
      timeoutMs: GAP_TIMEOUT_MS,
    })
    if (!r.isAnswered) {
      await log($, `gap check failed: ${r.reason}`)
      return []
    }
    if (!r.text.trim()) {
      await log($, 'gap check failed: empty reply')
      return []
    }
    try {
      return parseGaps(r.text)
    } catch (err) {
      await log($, `gap check failed: ${ms(err)} | reply: ${r.text.replace(/\s+/g, ' ').slice(0, 80)}`)
      return []
    }
  } catch (err) {
    await log($, `gap check failed: ${ms(err)}`)
    return []
  }
}

async function askGaps($: EngineInterface, questions: readonly GapQuestion[]): Promise<Answer[]> {
  const answers: Answer[] = []
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!
    $.ui.status(`Brain dump: question ${i + 1} of ${questions.length}`)
    let answer: string | null = null
    try {
      const got = (await $.ui.ask(q.question, { options: q.options, header: `Dump ${i + 1} of ${questions.length}` })).trim()
      answer = got || null
    } catch {
      answer = null // dismissed, or nobody there
    }
    answers.push({ question: q.question, answer })
  }
  return answers
}

async function writeBrief($: EngineInterface, dump: string, answers: readonly Answer[]): Promise<string> {
  const r = await $.model.complete({
    model: MODEL,
    effort: 'low',
    system: BRIEF_SYSTEM,
    prompt: briefPrompt(dump, answers),
    maxTokens: BRIEF_MAX_TOKENS,
    timeoutMs: BRIEF_TIMEOUT_MS,
  })
  if (!r.isAnswered) throw new Error(r.reason === 'aborted' ? 'the brief took too long' : `the brief call failed (${r.reason})`)
  const brief = cleanBrief(r.text)
  const missing = missingHeadings(brief)
  if (missing.length) throw new Error(`the brief is missing ${missing.join(', ')}`)
  return brief
}

type Send = () => Promise<PromptSubmitResult>

/** The whole shaping run, after the person said yes (or used the keyword). */
async function shape(
  $: EngineInterface,
  e: PromptSubmitInput,
  dump: string,
  byKeyword: boolean,
  sendAsTyped: Send,
): Promise<PromptSubmitResult> {
  const started = await $.clock.now().catch(() => Date.now())

  let files: string[] = []
  if (e.attachments?.length) {
    try {
      files = await saveAttachments($, e.attachments)
      await log($, `attachments saved: ${files.join(', ')}`)
    } catch (err) {
      await log($, `attachments not saved, sent as is: ${ms(err)}`)
      $.ui.toast('Brain dump: could not keep the attached files, so your message was sent as is.')
      return sendAsTyped()
    }
  }

  $.ui.toast('Brain dump: shaping your message into a brief...')
  try {
    $.ui.status('Brain dump: reading for gaps')
    const questions = await gapCheck($, dump)
    const answers = await askGaps($, questions)
    $.ui.status('Brain dump: writing the brief')
    const brief = await writeBrief($, dump, answers)
    const text = assemble(brief, dump, files)

    let filled
    try {
      filled = await $.prompt.fill({ text, mode: 'replace' })
    } catch (err) {
      await log($, `prompt box refused: ${ms(err)}`)
      throw new Error('the prompt box did not take the brief')
    }
    if (!filled.isFilled) {
      await log($, `prompt box refused: ${filled.refusal ?? 'no reason given'}`)
      throw new Error('the prompt box did not take the brief')
    }

    $.ui.status(undefined)
    const answered = answers.filter(a => a.answer !== null).length
    const secs = ((((await $.clock.now().catch(() => Date.now())) - started) / 1000) || 0).toFixed(1)
    await log(
      $,
      `shaped in ${secs}s (keyword=${byKeyword ? 'yes' : 'no'}, questions=${questions.length}, answered=${answered}, skipped=${answers.length - answered}, files=${files.length})`,
    )
    $.ui.toast(
      files.length
        ? `Brief ready: check it, then press Enter to send. ${files.length} attached file${files.length === 1 ? ' is' : 's are'} listed at the end.`
        : 'Brief ready: check it, then press Enter to send.',
    )
    return { drop: 'Brain dump: the brief is in the prompt box for you to check and send.' }
  } catch (err) {
    $.ui.status(undefined)
    const reason = ms(err)
    await log($, `shape failed, sent as is: ${reason}`)
    $.ui.toast(`Brain dump could not shape it: ${reason}. Sent as is.`)
    return sendAsTyped()
  }
}

// ---------------------------------------------------------------- hooks

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      await resolveHome($)
      await $.command.register({
        name: 'shape',
        description:
          'Turn brain-dump shaping on or off. It offers on a first message of 60+ words; later, start a message with "braindump".',
      })
    } catch (err) {
      await log($, `setup failed: ${ms(err)}`)
    }
    return r
  })

  on('command.run', { command: 'shape' }, async $ => {
    if (await isSwitchedOff($)) {
      return { text: 'brain-dump is switched off for every chat. Turn it on from /mods.' }
    }
    const now = !(await isEnabled($))
    try {
      await $.store.set(STORE_KEY, now)
    } catch (err) {
      await log($, `could not save the /shape choice: ${ms(err)}`)
      return { text: 'brain-dump could not save the setting; shaping is unchanged.' }
    }
    await log($, `shaping turned ${now ? 'on' : 'off'} with /shape`)
    const text = now
      ? 'Brain dump shaping is on: a first message of 60+ words gets an offer; later, start a message with "braindump".'
      : 'Brain dump shaping is off. Type /shape again to turn it back on.'
    $.ui.toast(now ? 'Brain dump shaping is on.' : 'Brain dump shaping is off.')
    return { text }
  })

  on('prompt.submit', async ($, e, next) => {
    let sent = false
    let fallback = e.text // what "send as typed" means; without the keyword on that path
    const send = (text: string): Promise<PromptSubmitResult> => {
      sent = true
      return next(text === e.text ? e : { ...e, text })
    }
    try {
      if (e.command || e.isMeta) return send(e.text)
      if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge') return send(e.text)
      if (await isSwitchedOff($)) return send(e.text)
      if (!(await isEnabled($))) return send(e.text)

      const isMidTurn = e.turnId !== undefined
      // Only the offer path needs to know whether this is the chat's first message.
      const looksKeyword = classify({ text: e.text, isFirst: false, isMidTurn }).path === 'keyword'
      const isFirst = !looksKeyword && !isMidTurn ? await isFirstMessage($) : false
      const trigger = classify({ text: e.text, isFirst, isMidTurn })
      if (trigger.path === 'none') return send(e.text)

      if (trigger.path === 'offer') {
        let choice = ''
        try {
          choice = await $.ui.ask(OFFER_QUESTION, { options: [OPT_SHAPE, OPT_AS_IS], header: 'Brain dump' })
        } catch {
          return send(e.text) // dismissed, or nobody there to answer
        }
        if (choice !== OPT_SHAPE) return send(e.text)
      }

      if (trigger.path === 'keyword') fallback = trigger.dump
      return await shape($, e, trigger.dump, trigger.path === 'keyword', () => send(fallback))
    } catch (err) {
      await log($, `hook error: ${ms(err)}`)
      if (sent) throw err
      return send(fallback)
    }
  }).catch(($, e, next) => next(e))
}
