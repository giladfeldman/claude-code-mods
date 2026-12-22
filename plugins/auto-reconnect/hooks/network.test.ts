import type { On } from 'claude-code'
import { expect, mock, test, type TestBody } from 'claude-code/testing'

import { isTransient } from './register'

// Every way a drop, a slow answer, a restart or another mod can meet the retry loop, one test each.

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = 1_765_620_000_000
const SID = 'abcdef12-3456-7890-abcd-ef1234567890'
const PENDING = `C:/Users/tester/.claude/mods-logs/auto-reconnect-pending-${SID}.json`
const SUMMARY = [{ role: 'user', text: 'Summary of the chat so far.', toolUses: [] }]
const LONG = { timeoutMs: 60_000 }
const BLOCKED =
  "API Error: Request blocked before it reached Anthropic's API (HTTP 403) \u00b7 the network this request came from isn't allowed"
type $T = Parameters<TestBody>[0]

async function setup($: $T, on: On, o: { files?: Record<string, string>; start?: boolean } = {}) {
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, { USERPROFILE: 'C:/Users/tester' })
  const key = (p: string) => p.split('\\').join('/')
  const w = {
    clock,
    files: new Map(Object.entries(o.files ?? {})),
    sid: SID,
    downUntil: 0,
    /** How long a probe takes to answer. */
    probeMs: 0,
    probeThrows: false,
    probes: 0,
    refuse: 0,
    submitMs: 0,
    submitted: [] as string[],
    toasts: [] as string[],
    statuses: [] as (string | undefined)[],
    cutCompaction: false,
    messages: [] as unknown[],
    /** In steps a mocked clock can take. */
    go: async (ms: number) => {
      for (let left = ms; left > 0; left -= 30 * MIN) await clock.advance(Math.min(left, 30 * MIN))
    },
  }
  on('ui.status', (_, e) => {
    w.statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: w.files.has(key(e.path)) }))
  on('fs.read', (_, e) => (w.files.has(key(e.path)) ? { value: w.files.get(key(e.path))! } : { deny: 'ENOENT' }))
  on('fs.write', (_, e) => {
    w.files.set(key(e.path), e.text ?? '')
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    w.files.delete(key(e.path))
    return { value: undefined }
  })
  on('session.id', () => ({ value: w.sid }))
  on('session.messages', () => ({ value: w.messages }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('classic.StopFailure', () => ({}))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.compact', async () => {
    if (w.cutCompaction) {
      // The order the engine really has (measured 2026-12-22): the failure hook first, the throw a second later.
      await $.classic.StopFailure({ error: 'server_error', last_assistant_message: 'Error during compaction: API Error' })
      await clock.sleep(1_000)
      throw new Error('Error during compaction: API Error: Connection dropped (ECONNRESET).')
    }
    return { messages: SUMMARY, tokensBefore: 0 } as never
  })
  on('model.complete', async () => {
    w.probes += 1
    if (w.probeThrows) throw new Error('refused')
    if (w.probeMs) await clock.sleep(w.probeMs)
    const usage = { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    return (clock.now() < w.downUntil
      ? { value: { isAnswered: false, reason: 'api-error', status: 0, error: 'unknown', usage } }
      : { value: { isAnswered: true, text: 'OK', model: 'haiku', usage } }) as never
  })
  on('prompt.submit', async (_, e) => {
    if (e.origin.kind === 'plugin') {
      if (w.submitMs) await clock.sleep(w.submitMs)
      if (w.refuse > 0) {
        w.refuse -= 1
        return { drop: 'busy' }
      }
    }
    w.submitted.push(e.text)
    return { text: e.text }
  })
  if (o.start !== false) await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true } as never)
  return w
}
const fail = ($: $T, error = 'server_error', text?: string) => $.classic.StopFailure({ error, ...(text ? { last_assistant_message: text } : {}) } as never)

test('blocked network (a VPN exit): waited out and resumed, though the app calls it a bad request', LONG, async ($, on) => {
  const w = await setup($, on)
  w.downUntil = T0 + 5 * MIN
  await fail($, 'invalid_request', BLOCKED)
  await w.go(4 * MIN)
  expect(w.submitted).toEqual([])
  await w.go(2 * MIN)
  expect(w.submitted.length).toBe(1)
})

test('the failure event carries no text: it is read from the chat', LONG, async ($, on) => {
  const w = await setup($, on)
  w.messages = [{ role: 'assistant', text: BLOCKED, toolUses: [] }]
  await fail($, 'invalid_request')
  await w.go(MIN)
  expect(w.submitted.length).toBe(1)
})

test('down for 3 hours: checks slow down, and the chat is still resumed', LONG, async ($, on) => {
  const w = await setup($, on)
  w.downUntil = T0 + 3 * HOUR
  await fail($)
  await w.go(3 * HOUR)
  expect(w.probes).toBeLessThanOrEqual(100)
  expect(w.submitted).toEqual([])
  await w.go(6 * MIN)
  expect(w.submitted.length).toBe(1)
})

test('down for good: stops after 12 hours and says so', LONG, async ($, on) => {
  const w = await setup($, on)
  w.downUntil = T0 + 1000 * HOUR
  await fail($)
  await w.go(12 * HOUR + 10 * MIN)
  const at = w.probes
  await w.go(HOUR)
  expect(w.probes).toBe(at)
  expect(w.toasts.some(t => t.includes('after 12 hours'))).toBe(true)
  expect(w.files.has(PENDING)).toBe(false)
})

test('a check that never answers, or one the app refuses, does not end the checking', LONG, async ($, on) => {
  const w = await setup($, on)
  w.probeMs = 1000 * HOUR
  await fail($)
  await w.go(MIN)
  w.probeMs = 0
  w.probeThrows = true
  await w.go(MIN)
  expect(w.probes).toBeGreaterThan(1)
  w.probeThrows = false
  await w.go(MIN)
  expect(w.submitted.length).toBe(1)
})

test('the person types while a check is out: a late answer resumes nothing and claims nothing', LONG, async ($, on) => {
  const w = await setup($, on)
  w.probeMs = 10_000
  await fail($)
  await w.go(6_000)
  await $.prompt.submit({ text: 'mine', origin: { kind: 'composer' } } as never)
  await w.go(5 * MIN)
  expect(w.submitted).toEqual(['mine'])
  expect(w.toasts).toEqual([])
})

test('the person types within the 3 seconds before the checking begins: it never begins', LONG, async ($, on) => {
  const w = await setup($, on)
  await $.turn.complete({ reason: 'error', answer: '' } as never)
  await w.go(1_000)
  await $.prompt.submit({ text: 'mine', origin: { kind: 'composer' } } as never)
  await w.go(5 * MIN)
  expect(w.probes).toBe(0)
  expect(w.submitted).toEqual(['mine'])
})

test("another mod sends the person's own message: it counts as the person's", LONG, async ($, on) => {
  const w = await setup($, on)
  await fail($)
  await $.prompt.submit({ text: 'held', origin: { kind: 'plugin', name: 'cache-clock', asUser: true } } as never)
  await w.go(5 * MIN)
  expect(w.submitted).toEqual(['held'])
  expect(w.probes).toBe(0)
})

test('a /compact the connection cuts off is not resumed with "continue"', LONG, async ($, on) => {
  const w = await setup($, on)
  w.cutCompaction = true
  const done = $.session.compact({ trigger: 'manual', messages: SUMMARY } as never).catch(() => undefined)
  await w.go(5 * MIN)
  await done
  expect(w.submitted).toEqual([])
  expect(w.probes).toBe(0)
  await fail($) // the next real failure is
  await w.go(MIN)
  expect(w.submitted.length).toBe(1)
})

test('an automatic compaction cut off in the middle of a turn is resumed', LONG, async ($, on) => {
  const w = await setup($, on)
  w.cutCompaction = true
  const done = $.session.compact({ trigger: 'auto', messages: SUMMARY } as never).catch(() => undefined)
  await w.go(MIN)
  await done
  expect(w.submitted.length).toBe(1)
})

test('the app refuses the resume twice: the third try goes in; refused for good, it says so and later drops still work', LONG, async ($, on) => {
  const w = await setup($, on)
  w.refuse = 2
  await fail($)
  await w.go(MIN)
  expect(w.submitted.length).toBe(1)
  await w.go(10 * MIN)
  w.refuse = 3
  await fail($)
  await w.go(MIN)
  expect(w.submitted.length).toBe(1)
  expect(w.toasts.some(t => t.includes('could not resume'))).toBe(true)
  await w.go(10 * MIN)
  await fail($)
  await w.go(MIN)
  expect(w.submitted.length).toBe(2)
})

test('the app never confirms the resume: the next drop is still seen', LONG, async ($, on) => {
  const w = await setup($, on)
  w.submitMs = 5 * MIN
  await fail($)
  await w.go(10 * MIN)
  expect(w.submitted.length).toBe(1)
  w.submitMs = 0
  await fail($)
  await w.go(MIN)
  expect(w.submitted.length).toBe(2)
})

test('resumes that keep failing at once: 3 quick, then 3 ten minutes apart, then it gives up and says so', LONG, async ($, on) => {
  const w = await setup($, on)
  for (let i = 0; i < 6; i += 1) {
    await fail($)
    await w.go(i < 3 ? 10_000 : 9 * MIN)
    expect(w.submitted.length).toBe(i < 3 ? i + 1 : i)
    if (i >= 3) await w.go(MIN)
    expect(w.submitted.length).toBe(i + 1)
  }
  await fail($)
  await w.go(HOUR)
  expect(w.submitted.length).toBe(6)
  expect(w.toasts.some(t => t.includes('gave up'))).toBe(true)
})

test('the app closed during a drop: the next start picks it up; an old one is dropped', LONG, async ($, on) => {
  const w = await setup($, on, { files: { [PENDING]: JSON.stringify({ startedAt: T0 - 10 * MIN }) } })
  await w.go(MIN)
  expect(w.submitted.length).toBe(1)
  expect(w.files.has(PENDING)).toBe(false)
  w.files.set(PENDING, JSON.stringify({ startedAt: T0 - 5 * HOUR }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true } as never)
  await w.go(MIN)
  expect(w.submitted.length).toBe(1)
  expect(w.files.has(PENDING)).toBe(false)
})

test('a drop leaves its note on disk while it lasts', LONG, async ($, on) => {
  const w = await setup($, on)
  w.downUntil = T0 + 5 * MIN
  await fail($)
  await w.go(MIN)
  expect(w.files.has(PENDING)).toBe(true)
  await w.go(6 * MIN)
  expect(w.files.has(PENDING)).toBe(false)
})

test('another chat starts in the same window (/clear): the old drop is not resumed in it', LONG, async ($, on) => {
  const w = await setup($, on)
  w.downUntil = T0 + 5 * MIN
  await fail($)
  await w.go(MIN)
  w.sid = '99999999-3456-7890-abcd-ef1234567890'
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true } as never)
  await w.go(10 * MIN)
  expect(w.submitted).toEqual([])
})

for (const [name, at] of [
  ['while it waits', MIN],
  ['while the resume is refused and tried again', 7_000],
] as const) {
  test(`/clear ${name}, with no session.start for it: "continue" does not go into the new chat`, LONG, async ($, on) => {
    const w = await setup($, on)
    if (at === MIN) w.downUntil = T0 + 5 * MIN
    else w.refuse = 1
    await fail($)
    await w.go(at === MIN ? MIN : 5_500)
    w.sid = '99999999-3456-7890-abcd-ef1234567890'
    await w.go(10 * MIN)
    expect(w.submitted).toEqual([])
    expect(w.files.has(PENDING)).toBe(false)
    expect(w.statuses.at(-1)).toBeUndefined()
    await fail($) // a drop in the new chat is its own
    await w.go(MIN)
    expect(w.submitted.length).toBe(1)
  })
}

test('the person types while the resume is being handed over and refused: no second try behind their message', LONG, async ($, on) => {
  const w = await setup($, on)
  w.refuse = 1
  w.submitMs = 3_000
  await fail($)
  await w.go(6_000)
  await $.prompt.submit({ text: 'stop, do this instead', origin: { kind: 'composer' }, wait: false } as never)
  await w.go(5 * MIN)
  expect(w.submitted).toEqual(['stop, do this instead'])
})

test('a slash command that starts no turn leaves the drop alone; one that starts a turn takes over', LONG, async ($, on) => {
  const w = await setup($, on)
  w.downUntil = T0 + 2 * MIN
  await fail($)
  const command = (name: string) => $.prompt.submit({ text: `/${name}`, command: { name, args: '' }, origin: { kind: 'composer' }, wait: false } as never)
  await command('keepwarm')
  await w.go(4 * MIN)
  expect(w.submitted.filter(t => !t.startsWith('/')).length).toBe(1)
  await w.go(5 * MIN)
  w.downUntil = w.clock.now() + 2 * MIN
  await fail($)
  await command('review')
  await $.turn.start({ text: 'x', turnId: 't7' } as never)
  await w.go(10 * MIN)
  expect(w.submitted.filter(t => !t.startsWith('/')).length).toBe(1)
})

test('after /clear the first turn fails and the app does not say why: this chat is resumed all the same', LONG, async ($, on) => {
  const w = await setup($, on)
  w.sid = '99999999-3456-7890-abcd-ef1234567890'
  await $.turn.start({ text: 'x', turnId: 't1' } as never)
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: false, turnId: 't1', reason: 'error' } as never)
  await w.go(MIN)
  expect(w.submitted.length).toBe(1)
})

test('a turn fails, the app does not say why, and another chat is opened at once: nothing goes into that one', LONG, async ($, on) => {
  const w = await setup($, on)
  await $.turn.start({ text: 'x', turnId: 't1' } as never)
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: false, turnId: 't1', reason: 'error' } as never)
  await w.go(1_000)
  w.sid = '99999999-3456-7890-abcd-ef1234567890'
  await w.go(5 * MIN)
  expect(w.submitted).toEqual([])
})

test('the resumed turn fails while the app is still confirming the resume: tried again', LONG, async ($, on) => {
  const w = await setup($, on)
  w.submitMs = 20_000
  await fail($)
  await w.go(10_000)
  await fail($)
  await w.go(5 * MIN)
  expect(w.submitted.length).toBe(2)
})

test('a usage limit is no network problem, whatever an older row of the chat says', () => {
  expect(isTransient('rate_limit', undefined, BLOCKED)).toBe(false)
  expect(isTransient('billing_error', undefined, '403 Forbidden')).toBe(false)
  expect(isTransient('authentication_failed', undefined, '403 Forbidden')).toBe(true)
})

for (const [name, takeOver] of [
  ['the person sends a message', async ($: $T) => void (await $.prompt.submit({ text: 'stop, do this instead', origin: { kind: 'composer' }, wait: false } as never))],
  ['another chat is opened', async (_: $T, w: { sid: string }) => void (w.sid = '99999999-3456-7890-abcd-ef1234567890')],
] as const) {
  test(`the resumed turn fails while the app is still confirming the resume, and then ${name}: nothing more goes in`, LONG, async ($, on) => {
    const w = await setup($, on)
    w.submitMs = 20_000
    await fail($)
    await w.go(10_000)
    await fail($)
    await takeOver($, w)
    const before = w.submitted.length
    await w.go(10 * MIN)
    expect(w.submitted.slice(before).filter(t => /connection to the API dropped/.test(t)).length).toBe(1) // the one on its way
    expect(w.files.has(PENDING)).toBe(false)
  })
}

test('the resumed turn fails while the app is still confirming, and the app does not say why: tried again', LONG, async ($, on) => {
  const w = await setup($, on)
  w.submitMs = 20_000
  await fail($)
  await w.go(10_000)
  await $.turn.start({ text: 'x', turnId: 't1' } as never)
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: false, turnId: 't1', reason: 'error' } as never)
  await w.go(5 * MIN)
  expect(w.submitted.length).toBe(2)
})
