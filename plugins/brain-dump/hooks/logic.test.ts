import { expect, test } from 'claude-code/testing'

import {
  assemble,
  ATTACHED_HEADING,
  classify,
  cleanBrief,
  extensionFor,
  homeFromRoot,
  isStructured,
  missingHeadings,
  ORIGINAL_HEADING,
  parseGaps,
  shouldOffer,
  stripKeyword,
  switchedOff, readWhole, type MediaPart } from './logic'

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ')
const first = { isFirst: true, isMidTurn: false }
const later = { isFirst: false, isMidTurn: false }
const midTurn = { isFirst: false, isMidTurn: true }

// ---------------------------------------------------------------- length trigger

test('60 words on a first message triggers; 59 does not', () => {
  expect(shouldOffer({ text: words(60), ...first })).toBe(true)
  expect(shouldOffer({ text: words(59), ...first })).toBe(false)
  expect(classify({ text: words(60), ...first }).path).toBe('offer')
  expect(classify({ text: words(59), ...first }).path).toBe('none')
})

test('a later message never triggers on length alone; nor mid-turn on a first message', () => {
  expect(shouldOffer({ text: words(500), ...later })).toBe(false)
  expect(shouldOffer({ text: words(500), isFirst: true, isMidTurn: true })).toBe(false)
  expect(classify({ text: words(500), ...later }).path).toBe('none')
})

// ---------------------------------------------------------------- keyword

test('keyword variants trigger on later and mid-turn messages and are removed', () => {
  for (const ctx of [later, midTurn]) {
    expect(classify({ text: 'braindump: fix the login page', ...ctx })).toEqual({ path: 'keyword', dump: 'fix the login page' })
    expect(classify({ text: 'Brain dump, fix the login page', ...ctx })).toEqual({ path: 'keyword', dump: 'fix the login page' })
    expect(classify({ text: 'brain-dump fix the login page', ...ctx })).toEqual({ path: 'keyword', dump: 'fix the login page' })
    expect(classify({ text: '  BRAINDUMP -  fix it', ...ctx })).toEqual({ path: 'keyword', dump: 'fix it' })
  }
})

test('keyword alone, keyword mid-sentence and "braindumps" do not trigger', () => {
  expect(classify({ text: 'braindump', ...later }).path).toBe('none')
  expect(classify({ text: 'Brain dump: ', ...later }).path).toBe('none')
  expect(classify({ text: 'here is my braindump: fix it', ...later }).path).toBe('none')
  expect(classify({ text: 'braindumps are nice', ...later }).path).toBe('none')
  expect(stripKeyword('braindumps are nice')).toBe(null)
  expect(stripKeyword('braindump:')).toBe('')
})

test('slash commands never trigger', () => {
  expect(classify({ text: `/review ${words(80)}`, ...first }).path).toBe('none')
  expect(classify({ text: '  /braindump fix it', ...later }).path).toBe('none')
  expect(shouldOffer({ text: `/ship ${words(80)}`, ...first })).toBe(false)
})

// ---------------------------------------------------------------- structure

test('structured detection: heading, THE JOB, code fence and a 3-item list count', () => {
  const prose = words(70)
  expect(isStructured(`# Handoff: login fix\n\n${prose}`)).toBe(true)
  expect(isStructured(`## Context\n${prose}\n### Next\nmore`)).toBe(true)
  expect(isStructured(`THE JOB\n${prose}`)).toBe(true)
  expect(isStructured(`${prose}\n\`\`\`\ncode\n\`\`\``)).toBe(true)
  expect(isStructured('Steps:\n- one thing\n- two things\n- three things')).toBe(true)
  expect(isStructured('Plan:\n1. one\n2) two\n\u2022 three')).toBe(true)
  for (const t of [`# Handoff\n\n${prose}`, `THE JOB\n${prose}`]) expect(shouldOffer({ text: t, ...first })).toBe(false)
})

test('two prose paragraphs with one aside bullet are not structured, and that prose shapes', () => {
  const text = `${words(40)}\n\n${words(30)}\n- by the way, Anna is out on Monday`
  expect(isStructured(text)).toBe(false)
  expect(shouldOffer({ text, ...first })).toBe(true)
})

test('three list lines under 40% of the lines are not structured', () => {
  const text = ['a', 'b', 'c', 'd', 'e', '- one', '- two', '- three'].join('\n')
  expect(isStructured(text)).toBe(false)
})

// ---------------------------------------------------------------- assembly

test('the original-notes block is appended with the exact heading', () => {
  const out = assemble('THE JOB\nx', '  my words here \n', [])
  expect(out).toBe(`THE JOB\nx\n\n${ORIGINAL_HEADING}\nmy words here`)
  expect(ORIGINAL_HEADING).toBe(
    'ORIGINAL NOTES (my words before shaping, kept for the record; if the brief above contradicts them, ask me)',
  )
})

test('the attachment list goes after the brief and notes; no attachments appends nothing', () => {
  const files = ['C:/Users/a/.claude/mods-logs/brain-dump-attachments/t-1.png', 'C:/Users/a/x/t-2.pdf']
  const out = assemble('THE JOB\nx', 'words', files)
  expect(out.endsWith(`\n\n${ATTACHED_HEADING}\n- ${files[0]}\n- ${files[1]}`)).toBe(true)
  expect(out.indexOf(ORIGINAL_HEADING) < out.indexOf(ATTACHED_HEADING)).toBe(true)
  expect(ATTACHED_HEADING).toBe(
    'ATTACHED FILES (sent with my original message; open each one with the Read tool before you start)',
  )
  expect(assemble('THE JOB\nx', 'words', [])).not.toContain('ATTACHED FILES')
})

// ---------------------------------------------------------------- gap parsing

test('gap parsing reads fenced JSON', () => {
  const r = parseGaps('```json\n{"questions":[{"question":"Who is it for?","options":["Anna","Board"]}]}\n```')
  expect(r).toEqual([{ question: 'Who is it for?', options: ['Anna', 'Board'] }])
})

test('gap parsing tolerates prose around the JSON', () => {
  const r = parseGaps('Sure! Here you go: {"questions": []} Hope that helps.')
  expect(r).toEqual([])
})

test('more than 3 questions are capped at 3', () => {
  const qs = [1, 2, 3, 4, 5].map(i => ({ question: `Q${i}?`, options: ['a', 'b'] }))
  expect(parseGaps(JSON.stringify({ questions: qs })).map(q => q.question)).toEqual(['Q1?', 'Q2?', 'Q3?'])
})

test('"Other", duplicate and empty options are dropped; at most 3 options', () => {
  const r = parseGaps(
    JSON.stringify({ questions: [{ question: 'Format?', options: ['PDF', 'pdf', '', 'Other', 'Other (please specify)', 'Slides', 'Word', 'HTML'] }] }),
  )
  expect(r[0]!.options).toEqual(['PDF', 'Slides', 'Word'])
})

test('a question left with one option, or empty, is dropped', () => {
  const r = parseGaps(
    JSON.stringify({
      questions: [
        { question: 'Only one?', options: ['yes', 'Other'] },
        { question: '  ', options: ['a', 'b'] },
        { question: 'Kept?', options: ['a', 'b'] },
      ],
    }),
  )
  expect(r.map(q => q.question)).toEqual(['Kept?'])
})

test('a missing "?" is added and dashes become ", "', () => {
  const r = parseGaps(JSON.stringify({ questions: [{ question: 'Which deadline \u2014 Friday or Monday.', options: ['Friday \u2013 noon', 'Monday'] }] }))
  expect(r[0]!.question).toBe('Which deadline, Friday or Monday?')
  expect(r[0]!.options).toEqual(['Friday, noon', 'Monday'])
})

test('garbage throws', () => {
  expect(() => parseGaps('no json here')).toThrow()
  expect(() => parseGaps('{not: valid json}')).toThrow()
  expect(() => parseGaps('{"answer": 42}')).toThrow()
})

// ---------------------------------------------------------------- brief cleaning

const BRIEF = 'THE JOB\nDo it.\n\nTHE WHY\nBecause.\n\nTHE GUARDRAILS\n- careful\n\nDONE MEANS\n- done'

test('brief cleaning strips a fence, drops a preamble and replaces dashes', () => {
  expect(cleanBrief(`\`\`\`\n${BRIEF}\n\`\`\``)).toBe(BRIEF)
  expect(cleanBrief(`Here is your brief:\n\n${BRIEF}`)).toBe(BRIEF)
  expect(cleanBrief(BRIEF.replace('Because.', 'Because \u2014 Anna asked \u2013 today.'))).toContain('Because, Anna asked, today.')
  expect(cleanBrief(BRIEF)).not.toMatch(/[\u2013\u2014]/)
})

test('decorated headings are written plain, and missing ones are named', () => {
  const fancy = '## THE JOB\nDo it.\n**THE WHY:** Because.\nTHE GUARDRAILS\n- x\nDONE MEANS\n- y'
  const clean = cleanBrief(fancy)
  expect(clean).toBe('THE JOB\nDo it.\nTHE WHY\nBecause.\nTHE GUARDRAILS\n- x\nDONE MEANS\n- y')
  expect(missingHeadings(clean)).toEqual([])
  expect(missingHeadings(cleanBrief('THE JOB\nx\nTHE WHY\ny'))).toEqual(['THE GUARDRAILS', 'DONE MEANS'])
  expect(missingHeadings(cleanBrief('nothing useful'))).toEqual(['THE JOB', 'THE WHY', 'THE GUARDRAILS', 'DONE MEANS'])
})

// ---------------------------------------------------------------- small helpers

test('attachment extensions follow the media type', () => {
  expect(extensionFor('image/png')).toBe('png')
  expect(extensionFor('image/jpeg')).toBe('jpg')
  expect(extensionFor('image/gif')).toBe('gif')
  expect(extensionFor('image/webp')).toBe('webp')
  expect(extensionFor('application/pdf')).toBe('pdf')
  expect(extensionFor('audio/mpeg')).toBe('bin')
  expect(extensionFor(undefined)).toBe('bin')
})

test('home comes from the install path, Windows backslashes included', () => {
  expect(homeFromRoot('C:\\Users\\ann\\.claude\\plugins\\cache\\x\\brain-dump')).toBe('C:/Users/ann')
  expect(homeFromRoot('/home/ann/.claude/plugins/brain-dump')).toBe('/home/ann')
  expect(homeFromRoot('D:/work/brain-dump')).toBe('')
})

test('switches.json: only "brain-dump": false switches it off; bad JSON throws', () => {
  expect(switchedOff('{"brain-dump": false}')).toBe(true)
  expect(switchedOff('{"brain-dump": true, "other": false}')).toBe(false)
  expect(switchedOff('{}')).toBe(false)
  expect(() => switchedOff('nope')).toThrow()
})

test('an attachment is read whole; a slice with no data adds nothing, an empty file is refused', async () => {
  const parts = (list: MediaPart[]) => () => Promise.resolve(list.shift()!)
  expect(await readWhole(parts([{ base64: 'QUJD', next: 3 }, { next: 6 }, { base64: 'REVG', mediaType: 'image/png' }]), 'image/x', 1)).toEqual({ base64: 'QUJDREVG', mediaType: 'image/png' })
  for (const [list, why] of [
    [[{}], /attachment 2 is empty/],
    [[{ base64: 'QUJD', next: 3 }, { unreadable: 'gone' }], /unreadable: gone/],
    [[{ deny: 'no' }], /refused: no/],
  ] as [MediaPart[], RegExp][]) {
    let said = ''
    await readWhole(parts(list), 'image/png', 2).catch(err => (said = String(err)))
    expect(said).toMatch(why)
  }
})
