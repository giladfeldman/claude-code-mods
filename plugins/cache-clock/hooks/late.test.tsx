import { expect, test } from 'claude-code/testing'

import { band, HELD, LONG, MIN, logText, reply, setup, SURFACES, typed, MEDIUM } from './testkit'

// A second message typed while the chat compacts. The app holds it and lets it go just as the
// compaction ends, so it reaches the mod at any of the moments below. Whatever the moment, it must be
// sent or put back in the box: never dropped. (Seen live 2026-12-22: "resume" was dropped, logged as sent.)

const MSG = 'please build the new export page for the reports team next'
const LATE = 'and use the blue template'
const worlds = new WeakMap<object, Awaited<ReturnType<typeof setup>>>()
const drop = (r: unknown) => (r as { drop?: string }).drop

async function coldChat($: Parameters<typeof setup>[0], on: Parameters<typeof setup>[1], surface: 'terminal' | 'desktop') {
  const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000 })
  await reply($, w)
  await w.clock.advance(6 * MIN)
  return w
}

for (const surface of SURFACES) {
  test(`[${surface}] a message the app lets go as the compaction ends goes in with the held one, as one, nothing refused`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(1_000) // compacted; waiting a moment for a late message
    expect(w.compactions.length).toBe(1)
    expect(w.submitted).toEqual([])
    const r = await $.prompt.submit(typed(LATE, { attachments: [{ type: 'image', id: 'x', mediaType: 'image/png' }] }))
    expect(drop(r)).toBeUndefined()
    await w.clock.advance(MIN)
    expect(w.submitted).toEqual([{ text: `${MSG}\n\n${LATE}`, origin: 'composer', attachments: 1 }])
    expect(w.files.has(HELD)).toBe(false)
    expect(logText(w)).toMatch(/held message sent together with one typed meanwhile \(2 messages\)/)
    // and the next message is an ordinary one again
    await $.prompt.submit(typed('thanks'))
    expect(w.submitted.length).toBe(2)
  })

  test(`[${surface}] whenever the late message arrives, both go in exactly once and in order`, LONG, async ($, on) => {
    for (const at of [600, 2_000, 4_100, 4_250, 4_300, 4_310, 4_550, 4_600, 5_000]) {
      const w = worlds.get($) ?? (await coldChat($, on, surface))
      worlds.set($, w)
      w.submitted.length = 0
      w.tokens = 210_000
      w.submitDelayMs = 700
      await w.clock.advance(11 * MIN)
      await reply($, w)
      await w.clock.advance(11 * MIN)
      await $.prompt.submit(typed(MSG))
      await w.clock.advance(at)
      const late = $.prompt.submit(typed(LATE))
      await w.clock.advance(MIN)
      await late
      expect([at, w.submitted.map(s => s.text).join('\n\n')]).toEqual([at, `${MSG}\n\n${LATE}`])
    }
  })

  test(`[${surface}] a late message another mod stops: the held one still goes in, once`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(1_000)
    w.refusePerson = 'stopped by another mod'
    expect(drop(await $.prompt.submit(typed(LATE)))).toBe('stopped by another mod')
    w.refusePerson = ''
    await w.clock.advance(MIN)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
    expect(w.files.has(HELD)).toBe(false)
  })

  test(`[${surface}] the same message sent again while it waits goes in once`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.sessionCompact = 'refuse'
    w.compactDelayMs = 60_000
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(5_000)
    w.box = `${MSG}${MSG}` // the app put it back, twice
    expect(drop(await $.prompt.submit(typed(MSG)))).toMatch(/already kept/)
    await w.clock.advance(1_000)
    expect(w.box).toBe('')
    await w.clock.advance(2 * MIN)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  test(`[${surface}] while it compacts, a line above the prompt shows the kept message`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.sessionCompact = 'refuse'
    w.compactDelayMs = 90_000
    await $.prompt.submit(typed(MSG))
    w.box = MSG // the app puts a stopped message back in the box
    await w.clock.advance(61_000)
    expect(w.box).toBe('')
    let text = JSON.stringify(await (await $.ui.mount(band(surface, { isWorking: true }))).findAll({ type: 'Text' }))
    expect(text).toContain('Compacting this chat first (1:0')
    expect(text).toContain(MSG)
    await w.clock.advance(2 * MIN)
    expect(w.submitted.length).toBe(1)
    text = JSON.stringify(await (await $.ui.mount(band(surface))).findAll({ type: 'Text' }))
    expect(text).not.toContain('Compacting this chat first')
  })

  test(`[${surface}] a message that arrives while the held one is being sent goes out right after it`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 3_000
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(5_000) // compacted, the wait for a late message is over: the held one is on its way
    expect(w.compactions.length).toBe(1)
    const r = await $.prompt.submit(typed(LATE))
    expect(drop(r)).toMatch(/goes in right after the first/)
    w.box = LATE // the app puts a dropped message back in the box
    await w.clock.advance(10_000)
    expect(w.submitted.map(s => s.text)).toEqual([MSG, LATE])
    expect(w.box).toBe('') // so it is not sent twice
    expect(logText(w)).toMatch(/held message sent \(1 message\)/)
    expect(logText(w)).toMatch(/late message sent after the held one/)
  })

  test(`[${surface}] the app never confirms the held message: later messages go through as typed`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 60 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(37_000)
    const r = await $.prompt.submit(typed(LATE))
    expect(drop(r)).toBeUndefined()
    expect(w.submitted.map(s => [s.text, s.origin])).toEqual([[LATE, 'composer']])
  })

  test(`[${surface}] a late message the app refuses goes back in the box`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 3_000
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(5_000)
    await $.prompt.submit(typed(LATE))
    w.refuseOwnSubmit = 'busy'
    await w.clock.advance(60_000)
    expect(w.submitted).toEqual([])
    expect(w.box).toContain(MSG)
    expect(w.box).toContain(LATE)
  })

  test(`[${surface}] compaction stopped by the person: a message that arrives while the box is filled goes back in it too`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.sessionCompact = 'refuse'
    w.cutCompactions = 1
    w.cutText = 'Compaction canceled.'
    w.fillDelayMs = 3_000
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(1_000)
    const r = await $.prompt.submit(typed(LATE))
    expect(drop(r)).toBeDefined()
    await w.clock.advance(10_000)
    expect(w.submitted).toEqual([])
    expect(w.box).toBe(`${MSG}\n\n${LATE}`)
  })
}
