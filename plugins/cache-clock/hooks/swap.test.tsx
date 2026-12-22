import { expect, test } from 'claude-code/testing'

import { HELD, kept, logText, LONG, MEDIUM, MIN, reply, send, setup, SID, SKEW_FILE, skewPlugin, SURFACES, T0 } from './testkit'

// What the third review found (2026-12-23). One cause runs through it: something is checked, then a slow step follows,
// and by then the chat, the owner of the file or the app's answer is another one. One test per member.

const MSG = 'please build the new export page for the reports team next'
const LATE = 'and use the blue template'
const OTHER = '99999999-3456-7890-abcd-ef1234567890'
const iso = (ms: number) => new Date(ms).toISOString()
const texts = (w: { submitted: { text: string }[] }) => w.submitted.map(s => s.text)
type S = 'terminal' | 'desktop'

async function coldChat($: Parameters<typeof setup>[0], on: Parameters<typeof setup>[1], surface: S) {
  const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000 })
  w.sessionCompact = 'refuse'
  await reply($, w)
  await w.clock.advance(6 * MIN)
  return w
}
const file = (o: Record<string, unknown> = {}) =>
  JSON.stringify({ savedAt: T0 - 2 * MIN, phase: 'waiting', held: [MSG], raw: [MSG], files: [[]], owner: 'gone', beat: T0 - 2 * MIN, ...o })
const takenBy = (w: { files: Map<string, string> }, path: string, owner: string) =>
  w.files.set(path, w.files.get(path)!.replace(/"owner":"[^"]*"/, `"owner":"${owner}"`))

for (const surface of SURFACES) {
  // ---- the app never confirms a message

  test(`[${surface}] never confirmed, but it stands in the chat: nothing is kept, and the same words are a new message`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 600 * MIN
    expect(await send($, w, 'continue')).toBeDefined()
    await w.clock.advance(MIN)
    expect(kept(w).map(k => k.phase)).toEqual(['sending'])
    w.rows = [{ role: 'user', text: `${LATE}\ncontinue` }] // the app joined it with another one
    await reply($, w)
    expect(kept(w)).toEqual([])
    expect(await send($, w, 'continue')).toBeUndefined()
  })

  test(`[${surface}] never confirmed and not in the chat: a repeat is stopped once, then it goes`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 600 * MIN
    await send($, w, 'continue')
    await w.clock.advance(MIN)
    expect(await send($, w, 'continue')).toMatch(/handed over already/)
    expect(await send($, w, 'continue')).toBeUndefined()
  })

  test(`[${surface}] never confirmed: after a while, and in another chat, the same words are a new message`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 600 * MIN
    await send($, w, 'continue')
    await w.clock.advance(12 * MIN)
    expect(await send($, w, 'continue')).toBeUndefined()
    w.tokens = 210_000
    await reply($, w)
    await w.clock.advance(12 * MIN)
    await send($, w, 'go on')
    await w.clock.advance(MIN)
    w.sid = OTHER
    expect(await send($, w, 'go on')).toBeUndefined()
  })

  test(`[${surface}] never confirmed, in the chat, and then compacted away: not offered again`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 600 * MIN
    await send($, w, MSG)
    await w.clock.advance(MIN)
    w.rows = [{ role: 'user', text: MSG }]
    await $.session.compact({ trigger: 'manual', messages: [] } as never)
    w.rows = []
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] refused after another chat was opened: what that chat says does not count`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 2 * MIN
    w.refuseTimes = 9
    await send($, w, MSG)
    await w.clock.advance(MIN)
    w.sid = OTHER
    w.rows = [{ role: 'user', text: MSG }]
    await w.clock.advance(5 * MIN)
    expect(texts(w)).toEqual([])
    expect(w.box).toBe(MSG)
  })

  test(`[${surface}] a message that may have gone in before the restart is offered with that said`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [HELD]: file({ phase: 'sending', seen: [0] }) }, lastAssistantTs: iso(T0 - 20 * MIN), boxGone: true })
    await w.clock.advance(20_000)
    expect(JSON.parse([...w.files].find(([p]) => p === HELD)![1]).isDoubt).toBe(true) // also for the next restart
    w.boxGone = false
    await w.clock.advance(20_000)
    expect(w.box).toBe(MSG)
    expect(w.toasts.some(t => /may not have been sent/.test(t))).toBe(true)
  })

  // ---- another running program takes the file over

  for (const [name, wait] of [
    ['long after', 20_000],
    ['right after', 10],
  ] as const) {
    test(`[${surface}] a message typed ${name} another program took the first one over: sent here, the first not`, MEDIUM, async ($, on) => {
      const w = await coldChat($, on, surface)
      w.compactDelayMs = MIN
      await send($, w, MSG)
      await w.clock.advance(16_000)
      const path = kept(w)[0]!.path
      takenBy(w, path, 'other')
      await w.clock.advance(wait)
      await send($, w, LATE)
      await w.clock.advance(3 * MIN)
      expect(texts(w)).toEqual([LATE])
      expect(kept(w).map(k => [k.path, k.raw, k.owner])).toEqual([[path, [MSG], 'other']])
    })
  }

  test(`[${surface}] a message that arrives as the compaction ends does not take along what another program has`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    await send($, w, MSG)
    await w.clock.advance(1_000)
    takenBy(w, kept(w)[0]!.path, 'other')
    await send($, w, LATE)
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([LATE])
    expect(kept(w).map(k => k.owner)).toEqual(['other'])
  })

  test(`[${surface}] after a sleep the file is gone: another program sent it, so this one does not`, { ...MEDIUM, plugins: [skewPlugin] }, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.compactDelayMs = 3 * MIN
    await send($, w, MSG)
    await w.clock.advance(16_000)
    w.files.delete(kept(w)[0]!.path)
    w.files.set(SKEW_FILE, String(2 * MIN))
    await w.clock.advance(3 * MIN)
    expect(texts(w)).toEqual([])
    expect(await send($, w, LATE)).toBeUndefined()
  })

  test(`[${surface}] the kept file is deleted by hand while the message waits: still sent, once`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.compactDelayMs = MIN
    await send($, w, MSG)
    await w.clock.advance(20_000)
    w.files.delete(kept(w)[0]!.path)
    await w.clock.advance(3 * MIN)
    expect(texts(w)).toEqual([MSG])
    expect(kept(w)).toEqual([])
  })

  // ---- after a restart

  for (const name of [HELD, HELD.replace('.json', `-${T0 - 2 * MIN}-1.json`)]) {
    test(`[${surface}] a message being recovered stands on disk all the time (${name.slice(-8)})`, MEDIUM, async ($, on) => {
      const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [name]: file() }, lastAssistantTs: iso(T0 - 20 * MIN) })
      for (let i = 0; i < 4 && !texts(w).length; i++) {
        expect(kept(w).map(k => k.raw)).toEqual([[MSG]])
        await w.clock.advance(1_000)
      }
      await w.clock.advance(20_000)
      expect(texts(w)).toEqual([MSG])
      expect(kept(w)).toEqual([])
    })
  }

  for (const [name, o] of [
    ['a waiting message', {}],
    ['a message to be offered', { phase: 'offer' }],
    ['a half sent message', { phase: 'sending' }],
  ] as const) {
    test(`[${surface}] another chat is opened while ${name} is being recovered: it stays with its own chat`, MEDIUM, async ($, on) => {
      const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, lastAssistantTs: iso(T0 - 20 * MIN) })
      w.files.set(HELD, file(o))
      w.sid = OTHER
      await w.clock.advance(5_000)
      w.scanDelayMs = 5_000
      w.sid = SID // back in the first chat: its message is looked at
      await w.clock.advance(6_000)
      w.sid = OTHER
      await w.clock.advance(MIN)
      expect(texts(w)).toEqual([])
      expect(w.box).toBe('')
      expect(kept(w).map(k => k.raw)).toEqual([[MSG]])
      w.scanDelayMs = 0
      w.sid = SID
      await w.clock.advance(2 * MIN)
      expect([...texts(w), w.box].filter(t => t !== '')).toEqual([MSG])
      expect(kept(w)).toEqual([])
    })
  }

  test(`[${surface}] a kept file that cannot be read for a moment is looked at again, and the others do not wait for it`, MEDIUM, async ($, on) => {
    const [a, b] = [HELD.replace('.json', '-1.json'), HELD.replace('.json', '-2.json')]
    const w = await setup($, on, {
      surface, ttl: '5m', tokens: 210_000, lastAssistantTs: iso(T0 - 20 * MIN), readFails: { [a]: 1 },
      files: { [a]: file({ phase: 'offer' }), [b]: file({ held: [LATE], raw: [LATE], phase: 'offer' }) },
    })
    await w.clock.advance(5_000)
    expect(w.box).toBe(LATE)
    await w.clock.advance(2 * MIN)
    expect(w.box).toBe(`${MSG}\n\n${LATE}`)
    expect(kept(w)).toEqual([])
  })

  // ---- another chat is opened during a slow step

  test(`[${surface}] /clear while the chat is read right before the hand-over: not into the new chat`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    await send($, w, MSG)
    await w.clock.advance(1_000)
    w.rowsDelayMs = 2_000
    await w.clock.advance(4_000)
    w.sid = OTHER
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([])
    expect(w.box).toBe(MSG)
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] /clear while a second message takes the first along: both back in the box, once`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.appPutsBack = true
    await send($, w, MSG)
    await w.clock.advance(1_000)
    w.rowsDelayMs = 2_000
    w.box = ''
    const two = send($, w, LATE)
    await w.clock.advance(500)
    w.sid = OTHER
    await w.clock.advance(MIN)
    await two
    expect(texts(w)).toEqual([])
    expect(w.box).toBe(`${MSG}\n\n${LATE}`)
    expect(kept(w)).toEqual([])
  })

  for (const [name, answer] of [
    ['"send as is"', 'Send as is'],
    ['no answer', null],
    ['"compact"', 'Compact first, then send'],
  ] as const) {
    test(`[${surface}] /clear while the question is open, then ${name}: not into the new chat, once in the box`, MEDIUM, async ($, on) => {
      const w = await setup($, on, { surface, ttl: '5m', tokens: 120_000 })
      await reply($, w)
      await w.clock.advance(6 * MIN)
      w.appPutsBack = true
      w.askDelayMs = MIN
      w.answers = [answer]
      const one = send($, w, MSG)
      await w.clock.advance(20_000)
      w.sid = OTHER
      await w.clock.advance(3 * MIN)
      await one
      await w.clock.advance(5_000)
      expect(texts(w)).toEqual([])
      expect(w.box).toBe(MSG)
      expect(kept(w)).toEqual([])
    })
  }

  test(`[${surface}] "I'll start a new chat" with no prompt box: the message is kept and offered`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 120_000 })
    await reply($, w)
    await w.clock.advance(6 * MIN)
    w.answers = ["Don't send, I'll start a new chat"]
    w.boxGone = true
    expect(await send($, w, MSG)).toBeDefined()
    await w.clock.advance(5_000)
    expect(kept(w).map(k => [k.phase, k.raw])).toEqual([['offer', [MSG]]])
    w.boxGone = false
    await w.clock.advance(5_000)
    expect(w.box).toBe(MSG)
  })

  // ---- the mod is turned off

  for (const [name, wait] of [
    ['while it compacts', 10_000],
    ['right after the compaction', 62_000],
  ] as const) {
    test(`[${surface}] turned off ${name}: the message comes back and is not sent`, MEDIUM, async ($, on) => {
      const w = await coldChat($, on, surface)
      w.compactDelayMs = MIN
      await send($, w, MSG)
      await w.clock.advance(wait)
      await $.session.end({ reason: 'unload', sessionId: SID, resume: { id: SID } } as never)
      await w.clock.advance(5 * MIN)
      expect(w.box).toBe(MSG)
      expect(texts(w)).toEqual([])
      expect(kept(w)).toEqual([])
    })
  }

  test(`[${surface}] turned off with no prompt box, or half sent: it says in which file the message is`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.compactDelayMs = MIN
    w.boxGone = true
    await send($, w, MSG)
    await w.clock.advance(10_000)
    await $.session.end({ reason: 'unload', sessionId: SID, resume: { id: SID } } as never)
    expect(w.toasts.some(t => t.includes(kept(w)[0]!.path))).toBe(true)
    expect(w.toasts.some(t => /offered to you again/.test(t))).toBe(false)
  })

  test(`[${surface}] turned off while the message is being handed over: it says where the text is`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 20_000
    await send($, w, MSG)
    await w.clock.advance(10_000)
    await $.session.end({ reason: 'unload', sessionId: SID, resume: { id: SID } } as never)
    expect(w.toasts.some(t => t.includes(kept(w)[0]!.path))).toBe(true)
    await w.clock.advance(MIN)
    expect(texts(w)).toEqual([MSG])
  })

  test(`[${surface}] what the person adds to a message in the box is left as it is`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 120_000 })
    await reply($, w)
    await w.clock.advance(6 * MIN)
    w.answers = ["Don't send, I'll start a new chat"]
    await send($, w, MSG)
    await w.clock.advance(1_000)
    w.box = `${MSG} and more`
    await w.clock.advance(5_000)
    expect(w.box).toBe(`${MSG} and more`)
    expect(logText(w)).not.toMatch(/error/)
  })

  // ---- the fourth review: what the fixes above left open

  for (const [name, isTaken] of [
    ['takes', true],
    ['refuses', false],
  ] as const) {
    test(`[${surface}] two messages, the first on its way, another chat and no prompt box; the app ${name} the first: back there, each is right`, LONG, async ($, on) => {
      const w = await coldChat($, on, surface)
      w.submitDelayMs = 20_000
      if (!isTaken) w.refuseTimes = 9
      await send($, w, MSG)
      await w.clock.advance(6_000)
      await send($, w, LATE)
      w.boxGone = true
      w.sid = OTHER
      await w.clock.advance(3 * MIN)
      expect(texts(w)).toEqual(isTaken ? [MSG] : [])
      expect(kept(w).map(k => [k.phase, k.raw]).sort()).toEqual((isTaken ? [['offer', [LATE]]] : [['offer', [MSG]], ['offer', [LATE]]]).sort())
      w.boxGone = false
      w.sid = SID
      await w.clock.advance(2 * MIN)
      expect(texts(w)).toEqual(isTaken ? [MSG] : []) // nothing is sent by itself
      expect(w.box).toBe(isTaken ? LATE : `${MSG}\n\n${LATE}`)
      expect(kept(w)).toEqual([])
    })
  }

  test(`[${surface}] turned off with one message on its way, one waiting and no prompt box: each file says how it stands`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.submitDelayMs = 20_000
    await send($, w, MSG)
    await w.clock.advance(6_000)
    await send($, w, LATE)
    w.boxGone = true
    await $.session.end({ reason: 'unload', sessionId: SID, resume: { id: SID } } as never)
    expect(kept(w).map(k => [k.phase, k.raw]).sort()).toEqual([['offer', [LATE]], ['sending', [MSG]]])
  })

  test(`[${surface}] a short message comes back next to the app's copy and a draft: each once`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.appPutsBack = true
    await send($, w, MSG)
    await w.clock.advance(1_000)
    w.rowsDelayMs = 2_000
    w.box = 'also check the totals'
    const two = send($, w, 'use blue')
    await w.clock.advance(500)
    w.sid = OTHER
    await w.clock.advance(MIN)
    await two
    expect(w.box).toBe(`${MSG}\n\nuse blue\n\nalso check the totals`)
  })

  test(`[${surface}] a message typed while the first goes back in the box, with a slow disk: each once`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface)
    w.appPutsBack = true
    w.refuseOwnSubmit = 'busy'
    await send($, w, MSG)
    w.box = ''
    w.fillDelayMs = 2_000
    let two: Promise<unknown> | null = null
    for (let i = 0; i < 40 && !two; i++) {
      await w.clock.advance(1_000)
      if (/sending failed/.test(logText(w))) {
        w.logDelayMs = 3_000
        two = send($, w, LATE)
      }
    }
    await w.clock.advance(MIN)
    await two
    expect(w.box).toBe(`${MSG}\n\n${LATE}`)
  })

  test(`[${surface}] an offered message that another program has claimed: once in this box, it is offered nowhere else`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [HELD]: file({ phase: 'offer' }) }, lastAssistantTs: iso(T0 - 20 * MIN), boxGone: true })
    await w.clock.advance(10_000)
    takenBy(w, HELD, 'other')
    w.boxGone = false
    await w.clock.advance(10_000)
    expect(w.box).toBe(MSG)
    expect(kept(w)).toEqual([])
  })

  test(`[${surface}] the disk refuses the new file of a recovered message at first: the old one goes once the new one stands`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 210_000, files: { [HELD]: file() }, lastAssistantTs: iso(T0 - 20 * MIN), writeFails: 1 })
    w.compactDelayMs = 2 * MIN
    w.sessionCompact = 'refuse'
    expect(kept(w).map(k => k.path)).toEqual([HELD])
    await reply($, w) // the clock runs
    await w.clock.advance(40_000)
    expect(kept(w).map(k => k.raw)).toEqual([[MSG]])
    expect(kept(w)[0]!.path).not.toBe(HELD)
    await w.clock.advance(5 * MIN)
    expect(texts(w)).toEqual([MSG])
    expect(kept(w)).toEqual([])
  })

  for (const [name, first, want] of [
    ['both waiting', {}, { sent: [MSG], box: '' }],
    ['one offered', { phase: 'offer' }, { sent: [] as string[], box: MSG }],
  ] as const) {
    test(`[${surface}] the same message in two files after a restart (${name}): once`, MEDIUM, async ($, on) => {
      const w = await setup($, on, {
        surface, ttl: '5m', tokens: 210_000, lastAssistantTs: iso(T0 - 20 * MIN),
        files: { [HELD.replace('.json', '-1.json')]: file(), [HELD.replace('.json', '-2.json')]: file(first) },
      })
      await w.clock.advance(20_000)
      expect(texts(w)).toEqual([...want.sent])
      expect(w.box).toBe(want.box)
      expect(kept(w)).toEqual([])
    })
  }
}
