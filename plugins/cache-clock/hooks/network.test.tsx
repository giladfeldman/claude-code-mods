import { expect, test } from 'claude-code/testing'

import { HELD, HOUR, LONG, MEDIUM, MIN, SURFACES, T0, cmd, failFork, kept, logText, okFork, reply, setup, typed } from './testkit'

// What a dropped connection, a closed app or a refusing app can do to a held message, one test per way.
// The rule for all of them: the message goes in once, or the person sees it in the box, or it stays on disk
// for the next start. Texts of the cut are the engine's own, measured with a cut connection 2026-12-22.

const MSG = 'please build the new export page for the reports team next'
const LATE = 'and use the blue template'
const iso = (ms: number) => new Date(ms).toISOString()
type S = 'terminal' | 'desktop'

async function coldChat($: Parameters<typeof setup>[0], on: Parameters<typeof setup>[1], surface: S) {
  const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000 })
  w.sessionCompact = 'refuse' // the desktop app: only /compact works
  await reply($, w)
  await w.clock.advance(6 * MIN)
  return w
}
const held = (o: Record<string, unknown> = {}) => ({ [HELD]: JSON.stringify({ savedAt: T0 - 2 * MIN, phase: 'waiting', held: [MSG], raw: [MSG], ...o }) })

for (const surface of SURFACES) {
  test(`[${surface}] cut during the compaction: waits for the network, compacts again, sends once`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 1
    w.downUntil = w.clock.now() + 2 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(1_000)
    expect(w.statuses.some(s => /Connection lost\. Your message is kept/.test(s ?? ''))).toBe(true) // at once, not after 5 minutes
    await w.clock.advance(MIN)
    expect(w.submitted).toEqual([])
    expect(kept(w).length).toBe(1)
    await w.clock.advance(2 * MIN)
    expect(w.compactCommands.length).toBe(2)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
    expect(w.statuses.at(-1)).toBeUndefined()
    expect(kept(w)).toEqual([])
    expect(w.filled).toEqual([])
  })

  test(`[${surface}] a cut that also ends a turn with no size is still seen as a cut, not as a compaction`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 1
    w.cutEndsTurn = true
    w.downUntil = w.clock.now() + 2 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(MIN)
    expect(w.submitted).toEqual([])
    w.tokens = 210_000
    await w.clock.advance(2 * MIN)
    expect(w.compactCommands.length).toBe(2)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  test(`[${surface}] a message typed while the network is down goes in with the first`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 1
    w.downUntil = w.clock.now() + 2 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(MIN)
    await $.prompt.submit(typed(LATE))
    await w.clock.advance(3 * MIN)
    expect(w.submitted.map(s => s.text)).toEqual([`${MSG}\n\n${LATE}`])
  })

  test(`[${surface}] cut three times: the message goes in without a compaction`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 9
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(2 * MIN)
    expect(w.compactCommands.length).toBe(3)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
    expect(w.toasts.some(t => /could not compact this chat/.test(t))).toBe(true)
  })

  test(`[${surface}] a connection check that never answers does not stop the checking`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 1
    w.probeHangs = true
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(MIN)
    w.probeHangs = false
    await w.clock.advance(2 * MIN)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  test(`[${surface}] a "new task?" check that never answers: the message goes in as typed`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 120_000 })
    await reply($, w)
    await w.clock.advance(6 * MIN)
    w.probeHangs = true
    const sent = $.prompt.submit(typed(MSG))
    await w.clock.advance(25_000)
    await sent
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  test(`[${surface}] down for 45 minutes: the checks slow down, and it is still sent when the network is back`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 1
    w.downUntil = w.clock.now() + 45 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(45 * MIN)
    expect(w.submitted).toEqual([])
    expect(w.probes.length).toBeLessThanOrEqual(66)
    await w.clock.advance(6 * MIN)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  test(`[${surface}] the person stops the compaction: the message goes back in the box, above the draft`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.cutCompactions = 1
    w.cutText = 'Compaction canceled.'
    w.box = 'a draft I am typing'
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(MIN)
    expect(w.submitted).toEqual([])
    expect(w.box).toBe(`${MSG}\n\na draft I am typing`)
    expect(kept(w)).toEqual([])
    await $.prompt.submit(typed(MSG)) // "press Enter to send it" is true: it is not held a second time
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  test(`[${surface}] the app refuses the message twice: the third try goes in`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.refuseTimes = 2
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(20_000)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
    expect(w.filled).toEqual([])
  })

  test(`[${surface}] no box to put it back in: kept on disk, and the notice does not claim otherwise`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.refuseOwnSubmit = 'busy'
    w.boxGone = true
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(20_000)
    expect(kept(w)).toMatchObject([{ phase: 'offer', held: [MSG] }])
    expect(w.toasts.some(t => /back in the prompt box/.test(t))).toBe(false)
    expect(w.toasts.some(t => /is offered to you again/.test(t))).toBe(true)
  })

  test(`[${surface}] app closed while compacting: the next start compacts and sends`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: held(), lastAssistantTs: iso(T0 - 20 * MIN) })
    await w.clock.advance(10_000)
    expect(w.compactions.length).toBe(1)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] app closed after the compaction: the next start only sends`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 20_000, files: held(), lastAssistantTs: iso(T0 - 20 * MIN), lastBoundaryTs: iso(T0 - MIN) })
    await w.clock.advance(10_000)
    expect(w.compactions).toEqual([])
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  for (const [name, saved, last] of [
    ['closed while the message was being handed over', { phase: 'sending' }, T0 - 20 * MIN],
    ['a message from yesterday', { savedAt: T0 - 24 * HOUR }, T0 - 48 * HOUR],
    ['the chat has gone on since', {}, T0 - MIN],
  ] as const) {
    test(`[${surface}] ${name}: offered back in the box, never sent twice`, MEDIUM, async ($, on) => {
      const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: held(saved), lastAssistantTs: iso(last) })
      await w.clock.advance(10_000)
      expect(w.submitted).toEqual([])
      expect(w.compactions).toEqual([])
      expect(w.box).toBe(MSG)
    })
  }

  test(`[${surface}] a broken kept file is removed and stops nothing`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, files: { [HELD]: '{half' } })
    await w.clock.advance(10_000)
    expect(kept(w)).toEqual([])
    expect(w.submitted).toEqual([])
    expect(w.filled).toEqual([])
  })

  test(`[${surface}] the same chat starting again mid-compaction keeps the message, sent once`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.compactDelayMs = 2 * MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(30_000)
    await $.session.start({ cwd: '/', surface, isInteractive: true } as never)
    await w.clock.advance(3 * MIN)
    expect(w.compactCommands.length).toBe(1)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  test(`[${surface}] auto keep warm rides out a short drop and is still on after it`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    let downTo = 0
    w.forkImpl = () => (w.clock.now() < downTo ? { ...failFork, status: 403, error: 'invalid_request' } as never : okFork(w.tokens))
    await cmd($, 'keepwarm', 'auto')
    downTo = T0 + 57 * MIN
    await w.clock.advance(59 * MIN)
    expect(w.forks.length).toBeGreaterThan(3)
    expect(w.toasts.some(t => /stopped/.test(t))).toBe(false)
    expect(await cmd($, 'keepwarm', 'off')).toBe('Auto keep warm is off.')
  })

  test(`[${surface}] the 60-second demo does not make a warm chat count as cold`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', tokens: 210_000 })
    await reply($, w)
    await cmd($, 'cacheclock', 'demo')
    await w.clock.advance(2 * MIN)
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(1_000)
    expect(w.compactions).toEqual([])
    expect(w.submitted.length).toBe(1)
  })
}
