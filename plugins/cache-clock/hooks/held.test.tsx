import { expect, test } from 'claude-code/testing'

import { band, HELD, HOME, kept, logText, LONG, MEDIUM, MIN, reply, setup, SID, SURFACES, T0, typed } from './testkit'

// The class: something the person typed is lost, sent twice, sent out of order or sent into the wrong chat, or
// the chat stays blocked. One test per way that was found in the review of 2026-12-23.

const MSG = 'please build the new export page for the reports team next'
const LATE = 'and use the blue template'
const NEXT = 'then tell me when it is done'
const OTHER = '99999999-3456-7890-abcd-ef1234567890'
const iso = (ms: number) => new Date(ms).toISOString()
const drop = (r: unknown) => (r as { drop?: string }).drop
const texts = (w: { submitted: { text: string }[] }) => w.submitted.map(s => s.text)
type S = 'terminal' | 'desktop'

async function coldChat($: Parameters<typeof setup>[0], on: Parameters<typeof setup>[1], surface: S) {
  const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000 })
  w.sessionCompact = 'refuse' // the desktop app: only /compact works
  await reply($, w)
  await w.clock.advance(6 * MIN)
  return w
}
const file = (o: Record<string, unknown> = {}) =>
  JSON.stringify({ savedAt: T0 - 2 * MIN, phase: 'waiting', held: [MSG], raw: [MSG], files: [[]], owner: 'gone', beat: T0 - 2 * MIN, ...o })

for (const surface of SURFACES) {
  test(`[${surface}] a second message while it is still being decided about the first: both go in once, in order`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.scanDelayMs = 2_000
    const one = $.prompt.submit(typed(MSG))
    const two = $.prompt.submit(typed(LATE))
    await w.clock.advance(MIN)
    await Promise.all([one, two])
    await w.clock.advance(MIN)
    expect(texts(w).join('\n\n')).toBe(`${MSG}\n\n${LATE}`)
    expect(w.compactCommands.length).toBe(1)
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] a question about the first message stays open: a second one is not held up for long`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 120_000 })
    await reply($, w)
    await w.clock.advance(6 * MIN)
    w.askDelayMs = 5 * MIN
    w.answers = ['Send as is']
    const one = $.prompt.submit(typed(MSG))
    await w.clock.advance(1_000)
    const two = $.prompt.submit(typed(LATE))
    await w.clock.advance(8_000)
    await two
    expect(texts(w)).toEqual([LATE])
    await w.clock.advance(6 * MIN)
    await one
    expect(texts(w)).toEqual([LATE, MSG])
  })

  for (const [name, isDown] of [
    ['while it waits for the network', true],
    ['while it compacts', false],
  ] as const) {
    test(`[${surface}] /clear ${name}: nothing goes into the new chat; the message is back in the box`, LONG, async ($, on) => {
      const w = await coldChat($, on, surface)
      if (isDown) {
        w.cutCompactions = 1
        w.downUntil = w.clock.now() + 3 * MIN
      } else w.compactDelayMs = 3 * MIN
      await $.prompt.submit(typed(MSG))
      await w.clock.advance(MIN)
      w.sid = OTHER // no session.start is raised for /clear
      w.box = 'a new thought'
      await w.clock.advance(6 * MIN)
      expect(texts(w)).toEqual([])
      expect(w.box).toBe(`${MSG}\n\na new thought`)
      expect(kept(w)).toEqual([])
      expect(w.toasts.some(t => /You opened another chat/.test(t))).toBe(true)
      w.box = ''
      expect(drop(await $.prompt.submit(typed(NEXT)))).toBeUndefined() // and the new chat is not blocked
      expect(texts(w)).toEqual([NEXT])
    })
  }

  test(`[${surface}] /clear right before the message is handed over: still not into the new chat`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(3_500) // compacted; the wait for a late message is nearly over
    w.sid = OTHER
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([])
    expect(w.box).toBe(MSG)
  })

  test(`[${surface}] after /clear a keep warm of the old chat is over`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    await $.command.run({ command: 'keepwarm', args: 'auto' } as never)
    w.sid = OTHER
    await w.clock.advance(55 * MIN)
    expect(w.forks).toEqual([])
  })

  test(`[${surface}] a run that ends late leaves the next one alone`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.compactDelayMs = 30 * MIN // the first /compact never seems to end
    w.compactCommand = 'nothing'
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(21 * MIN)
    expect(texts(w)).toEqual([MSG])
    w.tokens = 210_000
    await reply($, w)
    await w.clock.advance(11 * MIN)
    await $.prompt.submit(typed(LATE))
    await w.clock.advance(35 * MIN)
    expect(texts(w)).toEqual([MSG, LATE])
    expect(kept(w)).toEqual([])
    w.tokens = 20_000
    expect(drop(await $.prompt.submit(typed(NEXT)))).toBeUndefined()
  })

  test(`[${surface}] a message kept for want of a prompt box survives the next one, and is offered when there is a box`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.refuseOwnSubmit = 'busy'
    w.boxGone = true
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(20_000)
    expect(kept(w).map(k => [k.phase, k.raw])).toEqual([['offer', [MSG]]])
    w.refuseOwnSubmit = ''
    w.tokens = 210_000
    await reply($, w)
    await w.clock.advance(11 * MIN)
    await $.prompt.submit(typed(LATE))
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([LATE])
    expect(kept(w).map(k => k.raw)).toEqual([[MSG]])
    w.boxGone = false
    await w.clock.advance(5_000)
    expect(w.box).toBe(MSG)
    expect(kept(w)).toEqual([])
    expect(texts(w)).toEqual([LATE])
  })

  test(`[${surface}] the held message is refused once while a later one arrives: still in order`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.refuseTimes = 1
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(5_000)
    expect(drop(await $.prompt.submit(typed(LATE)))).toBeDefined()
    expect(drop(await $.prompt.submit(typed(NEXT)))).toBeDefined()
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([MSG, `${LATE}\n\n${NEXT}`])
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] the same words again while they are being sent: once`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 5_000
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(5_000)
    expect(drop(await $.prompt.submit(typed(MSG)))).toMatch(/already kept/)
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([MSG])
  })

  test(`[${surface}] a third message while the second takes the first along goes after both`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(1_000)
    const two = $.prompt.submit(typed(LATE))
    const three = $.prompt.submit(typed(NEXT))
    await w.clock.advance(MIN)
    await Promise.all([two, three])
    expect(texts(w).join('\n\n')).toBe(`${MSG}\n\n${LATE}\n\n${NEXT}`)
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] a message typed over a running turn does not pass the one that waits`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 1
    w.downUntil = w.clock.now() + 2 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(MIN)
    await $.prompt.submit(typed(LATE, { turnId: 't9' }))
    await w.clock.advance(4 * MIN)
    expect(texts(w)).toEqual([`${MSG}\n\n${LATE}`])
  })

  test(`[${surface}] a slash command typed while a message waits goes ahead, and the mod says so`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.compactDelayMs = MIN
    await $.prompt.submit(typed(MSG))
    await $.prompt.submit(typed('/review', { command: { name: 'review', args: '' } }))
    expect(w.toasts).toContain('/review goes in before your kept message.')
    await w.clock.advance(2 * MIN)
    expect(texts(w)).toEqual(['/review', MSG])
  })

  test(`[${surface}] a refused network (403) on every check counts as no connection; a real no does not`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 1
    w.downStatus = 403
    w.downError = 'invalid_request'
    w.downUntil = w.clock.now() + 2 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([])
    w.downError = 'permission_error' // the service was reached
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([MSG])
  })

  for (const [label, key, want] of [
    ['Put it back in the box', 'back', { sent: [] as string[], box: MSG }],
    ['Send it now', 'send', { sent: [MSG], box: '' }],
  ] as const) {
    test(`[${surface}] offline, the button "${label}" ends the wait at once`, LONG, async ($, on) => {
      const w = await coldChat($, on, surface)
      w.cutCompactions = 1
      w.downUntil = w.clock.now() + 60 * MIN
      await $.prompt.submit(typed(MSG))
      await w.clock.advance(MIN)
      const ui = await $.ui.mount(band(surface))
      expect(await ui.find({ type: 'Button', key })).toBeDefined()
      await ui.press({ key })
      await w.clock.advance(20_000)
      expect(texts(w)).toEqual(want.sent)
      expect(w.box).toBe(want.box)
      expect(kept(w)).toEqual([])
      expect(drop(await $.prompt.submit(typed(NEXT)))).toBeUndefined()
    })
  }

  test(`[${surface}] a draft that is also part of the kept message is not wiped`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 1
    w.cutText = 'Compaction canceled.'
    w.box = 'reports team'
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(MIN)
    expect(w.box).toBe(`${MSG}\n\nreports team`)
  })

  test(`[${surface}] never confirmed by the app: the file stays until the app does, and is then removed`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 5 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(2 * MIN)
    expect(kept(w).map(k => [k.phase, k.raw])).toEqual([['sending', [MSG]]])
    await w.clock.advance(5 * MIN)
    expect(texts(w)).toEqual([MSG])
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] a message sent on by the mod names the @files the app does not attach then`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    await $.prompt.submit(typed('summarise @notes/report.md for me please'))
    await w.clock.advance(MIN)
    expect(texts(w)[0]).toMatch(/^summarise @notes\/report\.md for me please\n\n\[Not attached.*notes\/report\.md\]$/)
  })

  test(`[${surface}] deciding about the first takes longer than the second waits: neither is lost`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.scanDelayMs = 8_000
    const one = $.prompt.submit(typed(MSG))
    await w.clock.advance(500)
    const two = $.prompt.submit(typed(LATE))
    await w.clock.advance(500)
    const three = $.prompt.submit(typed(NEXT))
    await w.clock.advance(2 * MIN)
    await Promise.all([one, two, three])
    await w.clock.advance(MIN)
    expect(texts(w).join('\n\n').split('\n\n').sort()).toEqual([LATE, MSG, NEXT].sort())
    expect(w.compactCommands.length).toBe(1)
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] /clear while the question about a message is open, then "compact": not into the new chat`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 120_000 })
    await reply($, w)
    await w.clock.advance(6 * MIN)
    w.askDelayMs = MIN
    w.answers = ['Compact first, then send']
    const one = $.prompt.submit(typed(MSG))
    await w.clock.advance(20_000)
    w.sid = OTHER
    await w.clock.advance(3 * MIN)
    await one
    expect(texts(w)).toEqual([])
    expect(w.compactions).toEqual([])
    expect(w.box).toBe(MSG)
  })

  test(`[${surface}] /clear while the app keeps refusing the message: back in the box`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.refuseTimes = 1
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(5_200) // refused once; the next try is due
    expect(logText(w)).toMatch(/refused the message/)
    w.sid = OTHER
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([])
    expect(w.box).toBe(MSG)
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] kept without a box, another chat, and back: offered then`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.refuseOwnSubmit = 'busy'
    w.boxGone = true
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(20_000)
    w.sid = OTHER
    await w.clock.advance(MIN)
    w.boxGone = false
    await w.clock.advance(MIN)
    expect(w.box).toBe('') // it belongs to the other chat
    w.sid = SID
    await w.clock.advance(MIN)
    expect(w.box).toBe(MSG)
    expect(kept(w)).toEqual([])
    await $.prompt.submit(typed(MSG)) // and Enter sends it, without a second hold
    expect(texts(w)).toEqual([MSG])
  })

  test(`[${surface}] the same message again after the app has not confirmed the first: once`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 3 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(MIN)
    expect(drop(await $.prompt.submit(typed(MSG)))).toMatch(/handed over already/)
    await w.clock.advance(5 * MIN)
    expect(texts(w)).toEqual([MSG])
    expect(drop(await $.prompt.submit(typed(MSG)))).toBeUndefined() // later it is a new message
  })

  test(`[${surface}] the mod is turned off while a message waits: the message comes back`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.compactDelayMs = 2 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(10_000)
    await $.session.end({ reason: 'unload', sessionId: SID, resume: { id: SID } } as never)
    expect(w.box).toBe(MSG)
    expect(kept(w)).toEqual([])
    await w.clock.advance(5 * MIN)
    expect(texts(w)).toEqual([])
  })

  test(`[${surface}] another program has taken the message over meanwhile: this one does not send it as well`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.compactDelayMs = MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(20_000)
    const path = kept(w)[0]!.path
    w.files.set(path, w.files.get(path)!.replace(/"owner":"[^"]*"/, '"owner":"other"'))
    await w.clock.advance(3 * MIN)
    expect(texts(w)).toEqual([])
    expect(kept(w).map(k => k.owner)).toEqual(['other'])
    expect(drop(await $.prompt.submit(typed(NEXT)))).toBeUndefined()
  })

  // ---- after a restart

  for (const [name, o, rows, want] of [
    ['half sent, and not in the chat', { phase: 'sending' }, [], { sent: [], box: MSG }],
    ['half sent, and it is in the chat', { phase: 'sending', seen: [0] }, [{ role: 'user', text: MSG }], { sent: [], box: '' }],
    ['half sent, and only an older copy is in the chat', { phase: 'sending', seen: [1] }, [{ role: 'user', text: MSG }], { sent: [], box: MSG }],
    ['two half sent, one of them is in the chat', { phase: 'sending', held: [MSG, LATE], raw: [MSG, LATE], files: [[], []], seen: [0, null] }, [{ role: 'user', text: MSG }], { sent: [], box: LATE }],
    ['waiting, and an older copy is in the chat', {}, [{ role: 'user', text: MSG }], { sent: [MSG], box: '' }],
    ['offered before', { phase: 'offer' }, [], { sent: [], box: MSG }],
    ['waiting', {}, [], { sent: [MSG], box: '' }],
    ['kept by an older version', { files: undefined, owner: undefined, beat: undefined }, [], { sent: [MSG], box: '' }],
  ] as const) {
    test(`[${surface}] restart with a kept message (${name})`, MEDIUM, async ($, on) => {
      const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [HELD]: file(o) }, lastAssistantTs: iso(T0 - 20 * MIN), rows: [...rows] })
      await w.clock.advance(20_000)
      expect(texts(w)).toEqual([...want.sent])
      expect(w.box).toBe(want.box)
      expect(kept(w)).toEqual([])
    })
  }

  test(`[${surface}] restart, half sent and no box: never sent on its own at a later start`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [HELD]: file({ phase: 'sending' }) }, lastAssistantTs: iso(T0 - 20 * MIN), boxGone: true })
    await w.clock.advance(20_000)
    expect(kept(w).map(k => k.phase)).toEqual(['offer'])
    expect(texts(w)).toEqual([])
  })

  test(`[${surface}] restart with an unreadable chat: offered, not sent`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [HELD]: file() }, scanCrash: 'no python' })
    await w.clock.advance(20_000)
    expect(texts(w)).toEqual([])
    expect(w.box).toBe(MSG)
  })

  test(`[${surface}] restart with the mod switched off: offered, not sent`, MEDIUM, async ($, on) => {
    const w = await setup($, on, {
      surface, ttl: '5m', tokens: 210_000, lastAssistantTs: iso(T0 - 20 * MIN),
      files: { [HELD]: file(), [`${HOME}/.claude/mods/switches.json`]: '{"cache-clock":false}' },
    })
    await w.clock.advance(20_000)
    expect(texts(w)).toEqual([])
    expect(w.box).toBe(MSG)
  })

  test(`[${surface}] two kept messages after a restart: both, in order, none written over`, MEDIUM, async ($, on) => {
    const w = await setup($, on, {
      surface, ttl: '5m', tokens: 210_000, lastAssistantTs: iso(T0 - 20 * MIN),
      files: { [HELD.replace('.json', '-1.json')]: file({ savedAt: T0 - 3 * MIN }), [HELD.replace('.json', '-2.json')]: file({ held: [LATE], raw: [LATE] }) },
    })
    await w.clock.advance(20_000)
    expect(texts(w)).toEqual([`${MSG}\n\n${LATE}`])
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] another running program has the message: left alone while that one lives, taken over when it is gone`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [HELD]: file({ owner: 'other', beat: T0 }) }, lastAssistantTs: iso(T0 - 20 * MIN) })
    await w.clock.advance(25_000)
    w.files.set(HELD, file({ owner: 'other', beat: w.clock.now() }))
    await w.clock.advance(25_000)
    expect(texts(w)).toEqual([])
    await w.clock.advance(MIN) // no sign of life any more
    expect(texts(w)).toEqual([MSG])
  })

  test(`[${surface}] a still fresh kept message, and a new one typed first: the old one is offered in the end`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [HELD]: file({ owner: 'gone', beat: T0 - 1_000 }) }, lastAssistantTs: iso(T0 - 20 * MIN) })
    w.compactDelayMs = 2 * MIN
    w.sessionCompact = 'refuse'
    await $.prompt.submit(typed(LATE))
    await w.clock.advance(3 * MIN)
    expect(texts(w)).toEqual([LATE])
    w.lastAssistantTs = iso(w.clock.now())
    await w.clock.advance(2 * MIN)
    expect(texts(w)).toEqual([LATE])
    expect(w.box).toBe(MSG)
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] "Put it back in the box" right after a restart of a compacted chat is honoured`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 20_000, files: { [HELD]: file() }, lastAssistantTs: iso(T0 - 20 * MIN), lastBoundaryTs: iso(T0 - MIN) })
    await w.clock.advance(1_000)
    const ui = await $.ui.mount(band(surface))
    await ui.press({ key: 'back' })
    await w.clock.advance(20_000)
    expect(texts(w)).toEqual([])
    expect(w.box).toBe(MSG)
  })

  test(`[${surface}] several messages offered at once stand in the order they were written`, MEDIUM, async ($, on) => {
    const w = await setup($, on, {
      surface, ttl: '5m', tokens: 210_000, lastAssistantTs: iso(T0 - 20 * MIN),
      files: { [HELD.replace('.json', '-9.json')]: file({ savedAt: T0 - 3 * MIN, phase: 'offer' }), [HELD.replace('.json', '-10.json')]: file({ held: [LATE], raw: [LATE], phase: 'offer' }) },
    })
    await w.clock.advance(20_000)
    expect(w.box).toBe(`${MSG}\n\n${LATE}`)
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] a kept message of another chat is never touched`, MEDIUM, async ($, on) => {
    const other = HELD.replace(SID, OTHER)
    const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [other]: file() } })
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([])
    expect(w.files.get(other)).toBe(file())
  })

  test(`[${surface}] while a message waits, its file shows a sign of life`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.compactDelayMs = 2 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(100_000)
    expect(w.clock.now() - kept(w)[0]!.beat).toBeLessThan(25_000)
    expect(logText(w)).not.toMatch(/could not be kept/)
  })
}
