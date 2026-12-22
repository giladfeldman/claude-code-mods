import type { On } from 'claude-code'
import { expect, mock, test, type MockClock, type TestBody } from 'claude-code/testing'

import { ATTACHED_HEADING, ORIGINAL_HEADING } from './logic'

/** Hook tests passed in under 5 s idle but took 6-7 s at 100% CPU (2026-12-17); the default 5 s cut them off. */
const MEDIUM = { timeoutMs: 30_000 }

// Hook-level tests: every hook the test registers stands for the engine beneath the mod.

const HOME = 'C:/Users/tester'
const SWITCHES = `${HOME}/.claude/mods/switches.json`
const SURFACES = ['terminal', 'desktop'] as const

const words = (n: number) =>
  Array.from({ length: n }, (_, i) => ['so', 'I', 'need', 'the', 'report', 'for', 'Anna', 'by', 'Friday'][i % 9]).join(' ')
const LONG = words(70)

const GOOD_BRIEF = 'THE JOB\nWrite the report.\n\nTHE WHY\nAnna needs it.\n\nTHE GUARDRAILS\n- unknown: ask me\n\nDONE MEANS\n- Sent by Friday.'

type Ask = { question: string; header?: string; options: string[] }
type World = {
  submitted: string[]
  /** How many attachments each submitted prompt carried. */
  attachments: number[]
  filled: string[]
  toasts: string[]
  statuses: (string | undefined)[]
  asks: Ask[]
  modelCalls: { system?: string; prompt: string }[]
  files: Map<string, string>
  versions: Map<string, number>
  box: string
  /** The mod's own store (the engine keeps it across sessions). */
  store: Map<string, unknown>
  clock: MockClock
}

type Options = {
  surface: (typeof SURFACES)[number]
  isFirst?: boolean | 'unknown'
  /** Answers to the dialogs in order: a label, free text, or null for dismissed. */
  answers?: (string | null)[]
  /** Model replies in order: text, or null for a failed call. */
  /** 'hang': the call never settles (a lost connection). */
  replies?: (string | null)[]
  hang?: boolean
  fill?: 'ok' | 'refuse' | 'throw'
  store?: Record<string, unknown>
  files?: Record<string, string>
}

async function setup($: Parameters<TestBody>[0], on: On, o: Options): Promise<World> {
  const w: World = { clock: undefined as never, submitted: [], attachments: [], filled: [], toasts: [], statuses: [], asks: [], modelCalls: [], versions: new Map(), box: '', files: new Map(Object.entries(o.files ?? {})), store: new Map(Object.entries(o.store ?? {})) }
  const clock = mock.clock(on, { now: 1_765_620_000_000 })
  on('store.get', (_, e) => ({ value: w.store.get(e.key) }))
  on('store.set', (_, e) => {
    w.store.set(e.key, e.value)
    return { value: undefined }
  })
  w.clock = clock
  mock.env(on, { USERPROFILE: HOME })
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    w.statuses.push(e.text)
    return { value: undefined }
  })
  // The engine hands hooks Windows paths with backslashes; the world keys them with slashes.
  const key = (p: string) => p.split('\\').join('/')
  on('fs.exists', (_, e) => ({ value: w.files.has(key(e.path)) }))
  on('fs.read', (_, e) => (w.files.has(key(e.path)) ? { value: w.files.get(key(e.path))! } : { deny: 'ENOENT' }))
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false, version: w.versions.get(key(e.path)) ?? 1 } }) as never)
  on('fs.write', (_, e) => {
    const p = key(e.path)
    const at = w.files.has(p) ? (w.versions.get(p) ?? 1) : 0
    if (e.ifVersion !== undefined && e.ifVersion !== at) return { value: { isSet: false, version: at } } as never
    w.files.set(p, e.base64 !== undefined ? `base64:${e.base64}` : e.text)
    w.versions.set(p, at + 1)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: at + 1 } } as never
  })
  on('session.messages', () =>
    o.isFirst === 'unknown'
      ? { deny: 'cannot tell' }
      : { value: o.isFirst === false ? [{ role: 'user', text: 'earlier', toolUses: [] }] : [] },
  )
  const replies = [...(o.replies ?? [])]
  on('model.complete', async (_, e) => {
    if (o.hang) await clock.sleep(24 * 3_600_000)
    w.modelCalls.push({ system: e.system, prompt: e.prompt })
    const r = replies.shift()
    const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    return r == null
      ? { value: { isAnswered: false, reason: 'api-error', status: 500, error: 'server_error', usage } }
      : { value: { isAnswered: true, text: r, model: 'sonnet', usage } }
  })
  const answers = [...(o.answers ?? [])]
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const q = e.questions[0]!
    w.asks.push({ question: q.question, header: q.header, options: q.options.map(x => x.label) })
    const a = answers.shift()
    if (a == null) return { deny: 'The person dismissed the question.' }
    return { result: { questions: e.questions, answers: { [q.question]: a } } } as never
  })
  on('prompt.fill', (_, e) => {
    if (o.fill === 'throw') throw new Error('box gone')
    if (o.fill === 'refuse') return { isFilled: false, refusal: 'dialog' }
    w.filled.push(e.text)
    w.box = e.text
    return { isFilled: true }
  })
  on('prompt.read', () => ({ value: { text: w.box, cursor: 0 } }) as never)
  on('prompt.submit', (_, e) => {
    w.submitted.push(e.text)
    w.attachments.push(e.attachments?.length ?? 0)
    return { text: e.text }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  await $.session.start({ cwd: '/', surface: o.surface, isInteractive: true } as never)
  return w
}

const typed = (text: string, extra: Record<string, unknown> = {}) =>
  ({ text, origin: { kind: 'composer' }, wait: false, ...extra }) as never

for (const surface of SURFACES) {
  for (const [how, box] of [
    ['over the brief', (_: string, typedText: string) => typedText],
    ['after the brief', (brief: string, typedText: string) => brief + typedText],
    ['twice', (_: string, typedText: string) => typedText + typedText],
  ] as const) {
    test(`[${surface}] the app puts the stopped message back ${how}: the brief is restored`, MEDIUM, async ($, on) => {
      const w = await setup($, on, { surface, answers: ['Shape it'], replies: ['{"questions": []}', GOOD_BRIEF] })
      await $.prompt.submit(typed(LONG))
      const brief = w.box
      expect(brief).toContain(LONG)
      w.box = box(brief, LONG)
      await w.clock.advance(5_000)
      expect(w.box).toBe(brief)
    })
  }

  test(`[${surface}] what the person typed while the brief was written stays, below it`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Shape it'], replies: ['{"questions": []}', GOOD_BRIEF] })
    w.box = `${LONG}\n\nhalf a new thought` // the app had put the message back as well
    await $.prompt.submit(typed(LONG))
    expect(w.box).toMatch(/^THE JOB/)
    expect(w.box.endsWith('\n\nhalf a new thought')).toBe(true)
    expect(w.box.split('half a new thought').length).toBe(2)
    const brief = w.box
    await w.clock.advance(5_000)
    expect(w.box).toBe(brief)
  })

  test(`[${surface}] a brief the person is editing, or has sent, is left alone`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Shape it'], replies: ['{"questions": []}', GOOD_BRIEF] })
    await $.prompt.submit(typed(LONG))
    const edited = `${w.box} and one more thing`
    w.box = edited
    await w.clock.advance(1_000)
    expect(w.box).toBe(edited)
    w.box = ''
    await w.clock.advance(5_000)
    expect(w.box).toBe('')
  })

  test(`[${surface}] a 60+ word first message, shaped: two model calls, box filled, original dropped`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Shape it'], replies: ['{"questions": []}', GOOD_BRIEF] })
    const r = await $.prompt.submit(typed(LONG))
    expect(w.asks.length).toBe(1)
    expect(w.asks[0]!.options).toEqual(['Shape it', 'Send as is'])
    expect((w.asks[0]!.header ?? '').length <= 12).toBe(true)
    expect(w.modelCalls.length).toBe(2)
    expect(w.submitted).toEqual([])
    expect(r.drop).toBeDefined()
    expect(w.filled.length).toBe(1)
    expect(w.filled[0]!.startsWith('THE JOB\n')).toBe(true)
    expect(w.filled[0]).toContain(`\n\n${ORIGINAL_HEADING}\n${LONG}`)
    expect(w.filled[0]).not.toContain(ATTACHED_HEADING)
    expect(w.statuses[w.statuses.length - 1]).toBe(undefined)
    expect(w.toasts.some(t => /press Enter/.test(t))).toBe(true)
    const log = w.files.get(`${HOME}/.claude/mods-logs/brain-dump.log`) ?? ''
    expect(log).toContain('shaped in')
  })

  test(`[${surface}] "send as is": sent unchanged, no model call`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Send as is'] })
    await $.prompt.submit(typed(LONG))
    expect(w.asks.length).toBe(1)
    expect(w.modelCalls.length).toBe(0)
    expect(w.submitted).toEqual([LONG])
  })

  test(`[${surface}] dismissing the offer sends the prompt as typed`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: [null] })
    await $.prompt.submit(typed(LONG))
    expect(w.modelCalls.length).toBe(0)
    expect(w.submitted).toEqual([LONG])
  })

  test(`[${surface}] short or structured prompts pass with no dialog`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface })
    const structured = `# Handoff\n\n${LONG}`
    await $.prompt.submit(typed(words(20)))
    await $.prompt.submit(typed(structured))
    expect(w.asks.length).toBe(0)
    expect(w.submitted).toEqual([words(20), structured])
  })

  test(`[${surface}] a later message, a mid-turn first message and an unknown history get no offer`, MEDIUM, async ($, on) => {
    const later = await setup($, on, { surface, isFirst: false })
    await $.prompt.submit(typed(words(500)))
    await $.prompt.submit(typed(LONG, { turnId: 't1' }))
    expect(later.asks.length).toBe(0)
    expect(later.submitted.length).toBe(2)
  })

  test(`[${surface}] when the engine cannot tell the history, it is not a first message`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, isFirst: 'unknown' })
    await $.prompt.submit(typed(LONG))
    expect(w.asks.length).toBe(0)
    expect(w.submitted).toEqual([LONG])
  })

  test(`[${surface}] prompts not typed by the person pass straight through`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface })
    await $.prompt.submit({ text: `braindump ${LONG}`, origin: { kind: 'scheduled-trigger' }, wait: false } as never)
    expect(w.asks.length).toBe(0)
    expect(w.modelCalls.length).toBe(0)
    expect(w.submitted).toEqual([`braindump ${LONG}`])
  })

  test(`[${surface}] switched off in switches.json: passes through, no dialog`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, files: { [SWITCHES]: '{"brain-dump": false}' } })
    await $.prompt.submit(typed(LONG))
    await $.prompt.submit(typed('braindump: do the thing'))
    expect(w.asks.length).toBe(0)
    expect(w.modelCalls.length).toBe(0)
    expect(w.submitted).toEqual([LONG, 'braindump: do the thing'])
  })

  test(`[${surface}] an unreadable switches.json does not switch the mod off`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Send as is'], files: { [SWITCHES]: 'not json' } })
    await $.prompt.submit(typed(LONG))
    expect(w.asks.length).toBe(1)
  })

  test(`[${surface}] zero gap questions: straight to the brief, no question dialog`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, replies: ['{"questions": []}', GOOD_BRIEF] })
    await $.prompt.submit(typed('braindump: write the report for Anna'))
    expect(w.asks.length).toBe(0)
    expect(w.modelCalls.length).toBe(2)
    expect(w.filled.length).toBe(1)
  })

  test(`[${surface}] two gap questions are asked in turn; answers and a skip reach the brief prompt`, MEDIUM, async ($, on) => {
    const gaps = JSON.stringify({
      questions: [
        { question: 'Who reads the report?', options: ['Anna', 'The board'] },
        { question: 'Which format?', options: ['PDF', 'Slides'] },
      ],
    })
    const w = await setup($, on, { surface, answers: ['The board', null], replies: [gaps, GOOD_BRIEF] })
    await $.prompt.submit(typed('Brain dump, write the report'))
    expect(w.asks.map(a => a.header)).toEqual(['Dump 1 of 2', 'Dump 2 of 2'])
    expect(w.asks.map(a => a.question)).toEqual(['Who reads the report?', 'Which format?'])
    const briefPrompt = w.modelCalls[1]!.prompt
    expect(briefPrompt).toContain('Q: Who reads the report?\nA: The board')
    expect(briefPrompt).toContain('Q: Which format?\nA: (skipped')
    expect(w.statuses).toContain('Brain dump: question 1 of 2')
    expect(w.statuses).toContain('Brain dump: question 2 of 2')
    const log = w.files.get(`${HOME}/.claude/mods-logs/brain-dump.log`) ?? ''
    expect(log).toContain('questions=2, answered=1, skipped=1')
  })

  test(`[${surface}] bad JSON from the gap check still makes a brief`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, replies: ['I think the dump is fine!', GOOD_BRIEF] })
    await $.prompt.submit(typed('braindump write the report'))
    expect(w.asks.length).toBe(0)
    expect(w.filled.length).toBe(1)
    const log = w.files.get(`${HOME}/.claude/mods-logs/brain-dump.log`) ?? ''
    expect(log).toContain('gap check failed')
    expect(log).toContain('I think the dump is fine!')
  })

  test(`[${surface}] a failed gap call still makes a brief`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, replies: [null, GOOD_BRIEF] })
    await $.prompt.submit(typed('braindump write the report'))
    expect(w.filled.length).toBe(1)
  })

  test(`[${surface}] a brief missing a heading: sent as is, with a toast`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Shape it'], replies: ['{"questions": []}', 'THE JOB\nx\nTHE WHY\ny\nDONE MEANS\nz'] })
    await $.prompt.submit(typed(LONG))
    expect(w.filled.length).toBe(0)
    expect(w.submitted).toEqual([LONG])
    expect(w.toasts.some(t => /could not shape it: .*THE GUARDRAILS.*Sent as is\./.test(t))).toBe(true)
    expect(w.statuses[w.statuses.length - 1]).toBe(undefined)
  })

  test(`[${surface}] a failed brief call: sent as is`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Shape it'], replies: ['{"questions": []}', null] })
    await $.prompt.submit(typed(LONG))
    expect(w.submitted).toEqual([LONG])
  })

  test(`[${surface}] model calls that never answer: sent as is within 3 minutes`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, hang: true })
    const sent = $.prompt.submit({ text: `braindump ${LONG}`, origin: { kind: 'composer' }, wait: false } as never)
    await w.clock.advance(3 * 60_000)
    await sent
    expect(w.submitted).toEqual([LONG])
    expect(w.toasts.some(t => /Sent as is/.test(t))).toBe(true)
  })

  test(`[${surface}] the prompt box refuses: sent as is`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Shape it'], replies: ['{"questions": []}', GOOD_BRIEF], fill: 'refuse' })
    await $.prompt.submit(typed(LONG))
    expect(w.submitted).toEqual([LONG])
    expect(w.toasts.some(t => /Sent as is/.test(t))).toBe(true)
    expect(w.files.get(`${HOME}/.claude/mods-logs/brain-dump.log`) ?? '').toContain('prompt box refused')
  })

  test(`[${surface}] the prompt box throws: sent as is`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, replies: ['{"questions": []}', GOOD_BRIEF], fill: 'throw' })
    await $.prompt.submit(typed('braindump: write the report'))
    expect(w.submitted).toEqual(['write the report'])
  })

  test(`[${surface}] an attachment that cannot be read: sent as is with attachments, no model call`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Shape it'] })
    await $.prompt.submit(typed(LONG, { attachments: [{ type: 'image', mediaType: 'image/png', id: 'missing-1' }] }))
    expect(w.modelCalls.length).toBe(0)
    expect(w.filled.length).toBe(0)
    expect(w.submitted).toEqual([LONG])
    expect(w.attachments).toEqual([1])
    expect(w.toasts.some(t => /could not keep the attached files/.test(t))).toBe(true)
    expect(w.files.get(`${HOME}/.claude/mods-logs/brain-dump.log`) ?? '').toContain('attachments not saved')
  })

  test(`[${surface}] keyword path: no "shape it?" dialog, works mid-turn and on a later message`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, isFirst: false, replies: ['{"questions": []}', GOOD_BRIEF] })
    await $.prompt.submit(typed('braindump: write the report for Anna', { turnId: 't9' }))
    expect(w.asks.length).toBe(0)
    expect(w.filled.length).toBe(1)
    expect(w.filled[0]).toContain(`${ORIGINAL_HEADING}\nwrite the report for Anna`)
    expect(w.filled[0]).not.toContain('braindump')
  })

  test(`[${surface}] keyword path failure: sent without the keyword`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, replies: ['{"questions": []}', 'no headings at all'] })
    await $.prompt.submit(typed('brain-dump: write the report'))
    expect(w.asks.length).toBe(0)
    expect(w.submitted).toEqual(['write the report'])
  })

  test(`[${surface}] the keyword alone passes through unchanged`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface })
    await $.prompt.submit(typed('braindump:'))
    expect(w.modelCalls.length).toBe(0)
    expect(w.submitted).toEqual(['braindump:'])
  })

  test(`[${surface}] /shape toggles shaping and persists it`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, answers: ['Send as is'] })
    const off = await $.command.run({ command: 'shape', args: '' } as never)
    expect(off.text).toContain('off')
    expect(w.store.get('enabled')).toBe(false)
    await $.prompt.submit(typed(LONG))
    await $.prompt.submit(typed('braindump: x y z'))
    expect(w.asks.length).toBe(0)
    expect(w.modelCalls.length).toBe(0)
    const back = await $.command.run({ command: 'shape', args: '' } as never)
    expect(back.text).toContain('on')
    expect(w.store.get('enabled')).toBe(true)
    expect(w.toasts.filter(t => /shaping is (on|off)/.test(t)).length).toBe(2)
    await $.prompt.submit(typed(LONG))
    expect(w.asks.length).toBe(1)
  })

  test(`[${surface}] a stored "off" from an earlier session is honoured`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, store: { enabled: false } })
    await $.prompt.submit(typed(LONG))
    expect(w.asks.length).toBe(0)
    expect(w.submitted).toEqual([LONG])
  })

  test(`[${surface}] /shape while switched off says so and changes nothing`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, files: { [SWITCHES]: '{"brain-dump": false}' } })
    const r = await $.command.run({ command: 'shape', args: '' } as never)
    expect(r.text).toContain('/mods')
    expect(w.store.has('enabled')).toBe(false)
  })
}
