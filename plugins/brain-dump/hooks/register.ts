import type { EngineInterface, PromptSubmitInput, PromptSubmitResult, Register } from 'claude-code'

import {
  type Answer,
  assemble,
  boxAfterDrop,
  BRIEF_SYSTEM,
  briefPrompt,
  changeShared,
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
  readWhole,
} from './logic'

// brain-dump: offers to turn a long, loose prompt into a short four-part brief,
// asks up to three questions about real gaps first, and puts the brief back in the
// prompt box for the person to check and send. Their own words are kept under it.

const MODEL = 'sonnet'
const GAP_TIMEOUT_MS = 45_000
const GAP_MAX_TOKENS = 700
const BRIEF_TIMEOUT_MS = 60_000
const BRIEF_MAX_TOKENS = 2_000
const SWITCH_TTL_MS = 3_000
/** A model call that has not settled this long after its own time limit counts as failed. */
const WATCHDOG_MS = 15_000
/** When the box is looked at after the brief went in: the app puts a stopped message back within a second. */
const BOX_CHECKS_MS = [500, 1_500, 4_000]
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

async function readShared($: EngineInterface, path: string): Promise<{ version: number; text: string }> {
  if (!(await $.fs.exists(path))) return { version: 0, text: '' }
  const { version } = await $.fs.stat(path) // before the text: a change in between is then noticed
  if (version === undefined) throw new Error('no file version')
  return { version, text: String(await $.fs.read(path)) }
}

async function writeLog($: EngineInterface, line: string): Promise<void> {
  try {
    const h = await resolveHome($)
    if (!h) return
    const path = `${h}/.claude/mods-logs/brain-dump.log`
    const entry = `${new Date(await $.clock.now()).toISOString()} ${line.replace(/\r?\n/g, ' ')}`
    await changeShared(
      {
        read: () => readShared($, path),
        write: async (text, ifVersion) => (await $.fs.write(path, text, { ifVersion })).isSet,
        sleep: ms => new Promise<void>(resolve => void $.clock.after(ms, () => resolve())),
      },
      old => `${[...(old ? old.trimEnd().split('\n').slice(-(LOG_KEEP_LINES - 1)) : []), entry].join('\n')}\n`,
    )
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
    const id = item.id
    const { base64, mediaType } = await readWhole(offset => $.prompt.media(offset === undefined ? { id } : { id, offset }), item.mediaType, i + 1)
    const path = `${dir}/${at}-${i + 1}.${extensionFor(mediaType)}`
    await $.fs.write(path, { base64 })
    saved.push(path)
  }
  return saved
}

/** The call's own answer, or a failure when it never settles: a lost connection must not hold the message. */
async function within<T>($: EngineInterface, limitMs: number, call: Promise<T>): Promise<T> {
  // A timer, so that it can be cancelled once the answer is there.
  let timer: { cancel: () => void } | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = $.clock.after(limitMs, () => reject(new Error('no answer from the model')))
  })
  try {
    return await Promise.race([call, limit])
  } finally {
    timer?.cancel()
  }
}

async function gapCheck($: EngineInterface, dump: string): Promise<GapQuestion[]> {
  try {
    const r = await within($, GAP_TIMEOUT_MS + WATCHDOG_MS, $.model.complete({
      model: MODEL,
      effort: 'low',
      system: GAP_SYSTEM,
      prompt: gapPrompt(dump),
      maxTokens: GAP_MAX_TOKENS,
      timeoutMs: GAP_TIMEOUT_MS,
    }))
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
  const r = await within($, BRIEF_TIMEOUT_MS + WATCHDOG_MS, $.model.complete({
    model: MODEL,
    effort: 'low',
    system: BRIEF_SYSTEM,
    prompt: briefPrompt(dump, answers),
    maxTokens: BRIEF_MAX_TOKENS,
    timeoutMs: BRIEF_TIMEOUT_MS,
  }))
  if (!r.isAnswered) throw new Error(r.reason === 'aborted' ? 'the brief took too long' : `the brief call failed (${r.reason})`)
  const brief = cleanBrief(r.text)
  const missing = missingHeadings(brief)
  if (missing.length) throw new Error(`the brief is missing ${missing.join(', ')}`)
  return brief
}

/** Puts the brief back when the app has laid the stopped message over it. */
async function keepBrief($: EngineInterface, brief: string, typed: string): Promise<void> {
  try {
    const fixed = boxAfterDrop((await $.prompt.read()).text, brief, typed)
    if (fixed === null) return
    await $.prompt.fill({ text: fixed, mode: 'replace' })
    await log($, 'the app put the original message back over the brief; the brief was restored')
  } catch {
    // the brief stays as it is
  }
}

/** What stands in the prompt box besides the message itself, which the app can put back there. */
async function draftInBox($: EngineInterface, typed: string): Promise<string> {
  try {
    const box = (await $.prompt.read()).text.trim()
    return box.split(typed.trim()).join('').trim()
  } catch {
    return ''
  }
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
    // Shaping takes a while: what the person has typed meanwhile stays, below the brief.
    const draft = await draftInBox($, e.text)
    const text = [assemble(brief, dump, files), ...(draft ? [draft] : [])].join('\n\n')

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

    for (const wait of BOX_CHECKS_MS) $.clock.after(wait, () => void keepBrief($, text, e.text))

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
