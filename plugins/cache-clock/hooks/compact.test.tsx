import { expect, test } from 'claude-code/testing'

import { LABEL_CONTINUES, OPT_AS_IS, OPT_COMPACT, OPT_NEW_CHAT } from './logic'
import { AUTOTEST, cmd, SKEW_FILE, skewPlugin, SUMMARY, LOG, MIN, reply, setup, SURFACES, T0, typed, words, LONG, MEDIUM } from './testkit'

// Compact-first: automatic, offered, headless, failure, queue, already compacted, attachments.

const iso = (ms: number) => new Date(ms).toISOString()
const MSG = 'please build the new export page for the reports team next'
const drop = (r: unknown) => (r as { drop?: string }).drop

/** A cold chat of `tokens` (5-minute cache, replied at T0, now T0 + 6 min). */
async function coldChat($: Parameters<typeof setup>[0], on: Parameters<typeof setup>[1], surface: 'terminal' | 'desktop', tokens: number) {
  const w = await setup($, on, { surface, ttl: '5m', tokens })
  await reply($, w)
  await w.clock.advance(6 * MIN)
  return w
}

for (const surface of SURFACES) {
  test(`[${surface}] cold 200k+: compacts first with no question, then sends the message once`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface, 210_000)
    const r = await $.prompt.submit(typed(MSG))
    expect(drop(r)).toMatch(/compacting this big chat first; your message follows/)
    expect(w.submitted).toEqual([])
    w.box = MSG // the engine put the dropped text back in the box
    await w.clock.advance(6_000)
    expect(w.compactions.length).toBe(1)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
    expect(w.box).toBe('') // cleared so it is not sent twice
    expect(w.asks).toEqual([])
    expect(w.classified).toEqual([])
    expect(logOf(w)).toMatch(/automatic compaction \(cold 1 min ago, 210k tokens\)/)
    expect(logOf(w)).toMatch(/held message sent \(1 message\)/)
    expect(logOf(w)).toMatch(/chat compacted \(new size 20k\)/)
  })

  test(`[${surface}] no compaction mid-turn, for a slash command, or for a prompt not from the person`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface, 210_000)
    await $.prompt.submit(typed(MSG, { turnId: 'running' }))
    await $.prompt.submit(typed('/review now', { command: { name: 'review', args: 'now' } }))
    await $.prompt.submit(typed(MSG, { origin: { kind: 'peer' } }))
    await $.prompt.submit(typed(MSG, { isMeta: true }))
    await w.clock.advance(6_000)
    expect(w.compactions).toEqual([])
    expect(w.submitted.length).toBe(4)
  })

  test(`[${surface}] a warm chat under 250k is never compacted or offered`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', tokens: 240_000 })
    await reply($, w)
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(6_000)
    expect(w.compactions).toEqual([])
    expect(w.asks).toEqual([])
    expect(w.submitted.length).toBe(1)
  })

  test(`[${surface}] under 200k cold: short messages pass; an offer needs 6+ words and a new task`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface, 150_000)
    await $.prompt.submit(typed('ok go on now'))
    await $.prompt.submit(typed(words(5)))
    expect(w.classified).toEqual([])
    w.classifyAnswer = LABEL_CONTINUES
    await $.prompt.submit(typed(MSG))
    expect(w.classified).toEqual([MSG])
    expect(w.asks).toEqual([])
    expect(w.submitted.length).toBe(3)
    expect(w.compactions).toEqual([])
    expect(logOf(w)).toMatch(/no compact offer \(cold 1 min ago, 150k tokens\): classifier said continues/)
  })

  test(`[${surface}] offer at cold 100k+: compact first, then send`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface, 120_000)
    w.answers = [OPT_COMPACT]
    const r = await $.prompt.submit(typed(MSG))
    expect(w.classified).toEqual([MSG])
    expect(w.asks.length).toBe(1)
    expect(w.asks[0]!.header).toBe('Compact?')
    expect(w.asks[0]!.header!.length).toBeLessThanOrEqual(12)
    expect(w.asks[0]!.options).toEqual([OPT_COMPACT, OPT_AS_IS, OPT_NEW_CHAT])
    expect(w.asks[0]!.question).toMatch(/went cold 1 min ago and it holds 120k tokens.*reads the old chat once.*new chat is cheaper still/)
    expect(drop(r)).toBeDefined()
    await w.clock.advance(6_000)
    expect(w.compactions.length).toBe(1)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  test(`[${surface}] offer at warm 250k+: send as is, or dismissed = send as is`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', tokens: 260_000 })
    await reply($, w)
    w.answers = [OPT_AS_IS, null]
    await $.prompt.submit(typed(MSG))
    await $.prompt.submit(typed(MSG + ' again'))
    expect(w.asks.length).toBe(2)
    expect(w.asks[0]!.question).toMatch(/^This chat holds 260k tokens/)
    expect(w.submitted.length).toBe(2)
    await w.clock.advance(6_000)
    expect(w.compactions).toEqual([])
  })

  test(`[${surface}] "new chat": the message is dropped and put back in the box half a second later`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface, 120_000)
    w.answers = [OPT_NEW_CHAT]
    const r = await $.prompt.submit(typed(MSG))
    expect(drop(r)).toMatch(/back in the prompt box/)
    expect(w.filled).toEqual([])
    await w.clock.advance(600)
    expect(w.filled).toEqual([MSG])
    expect(w.submitted).toEqual([])
    expect(w.compactions).toEqual([])
  })

  test(`[${surface}] session compaction refused: runs /compact, waits for it, sends the held message once`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface, 210_000)
    w.sessionCompact = 'refuse'
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(6_000)
    expect(w.compactCommands.length).toBe(1)
    expect(w.compactCommands[0]).toContain(MSG)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
    await w.clock.advance(10 * MIN)
    expect(w.submitted.length).toBe(1)
    expect(logOf(w)).toMatch(/held message sent/)
  })

  test(`[${surface}] a /compact that runs past the 5-minute wait but compacts still sends the held message once`, { ...MEDIUM, plugins: [skewPlugin] }, async ($, on) => {
    // Seen live 2026-12-18: on a busy machine /compact of a 250k-350k chat took 5 min 16 s to 5 min 25 s,
    // compacted, and cache-clock still reported a timeout and put the message back in the box.
    const w = await coldChat($, on, surface, 210_000)
    w.sessionCompact = 'refuse'
    w.compactDelayMs = MIN
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(10_000)
    w.files.set(SKEW_FILE, String(5.5 * MIN)) // the time jumps on: ticking through 6 minutes outlasts the test engine's own limits
    await w.clock.advance(10_000)
    expect(w.submitted).toEqual([])
    await w.clock.advance(MIN)
    expect(w.compactions.length).toBe(2) // the refused session compaction, then /compact's
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
    expect(w.filled).toEqual([])
    expect(w.toasts.some(t => /was NOT sent/.test(t))).toBe(false)
    expect(logOf(w)).not.toMatch(/compaction failed/)
    expect(logOf(w)).toMatch(/held message sent \(1 message\)/)
  })

  test(`[${surface}] the size after a compaction comes from the compaction, not the app's stale usage`, MEDIUM, async ($, on) => {
    // Seen live 2026-12-18: "chat compacted (new size 350k)" while the compaction reported 31k after.
    const w = await coldChat($, on, surface, 210_000)
    w.staleUsage = true
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(6_000)
    expect(w.compactions.length).toBe(1)
    expect(logOf(w)).toMatch(/chat compacted \(new size 20k\)/)
  })

  for (const reported of ['missing', 'zero'] as const) {
    test(`[${surface}] a compaction that reports no size after (${reported}) takes the size from the app's usage`, MEDIUM, async ($, on) => {
      const w = await coldChat($, on, surface, 210_000)
      w.tokensAfterReported = reported
      await $.prompt.submit(typed(MSG))
      await w.clock.advance(6_000)
      expect(w.compactions.length).toBe(1)
      expect(logOf(w)).toMatch(/chat compacted \(new size 20k\)/)
    })
  }

  for (const mode of ['nothing', 'skip'] as const) {
    test(`[${surface}] a /compact that does not compact (${mode}) still sends the message, once`, LONG, async ($, on) => {
      const w = await coldChat($, on, surface, 210_000)
      w.sessionCompact = 'refuse'
      w.compactCommand = mode
      await $.prompt.submit(typed(MSG))
      await w.clock.advance(5 * MIN + 9_000)
      expect(w.submitted.map(s => s.text)).toEqual([MSG])
      expect(w.filled).toEqual([])
      expect(w.toasts.some(t => /could not compact this chat .*your message goes to the full chat/.test(t))).toBe(true)
      expect(logOf(w)).toMatch(/compaction failed/)
      await w.clock.advance(MIN)
      expect(w.submitted.length).toBe(1)
    })
  }

  test(`[${surface}] a turn that ends without a compaction is a failure, not a success`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface, 210_000)
    w.sessionCompact = 'refuse'
    w.compactCommand = 'nothing'
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(6_000)
    await reply($, w)
    await w.clock.advance(12_000)
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
    expect(logOf(w)).toMatch(/not compacted .*held message sent/)
    expect(logOf(w)).toMatch(/a turn ended without a compaction/)
  })

  test(`[${surface}] messages sent while it compacts are queued and sent together`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface, 210_000)
    const r1 = await $.prompt.submit(typed(MSG))
    const r2 = await $.prompt.submit(typed('and also the second part'))
    expect(drop(r1)).toBeDefined()
    expect(drop(r2)).toMatch(/queued/)
    await w.clock.advance(6_000)
    expect(w.compactions.length).toBe(1)
    expect(w.submitted.map(s => s.text)).toEqual([`${MSG}\n\nand also the second part`])
    // the queue and the busy flag were cleared
    await w.clock.advance(11 * MIN)
    await $.prompt.submit(typed('done'))
    expect(w.submitted.length).toBe(2)
  })

  test(`[${surface}] the live-test file forces one automatic compaction, then disarms`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', tokens: 30_000, files: { [AUTOTEST]: JSON.stringify({ until: T0 + 60 * MIN }) } })
    await reply($, w)
    await $.prompt.submit(typed('hi'))
    await w.clock.advance(6_000)
    expect(w.compactions.length).toBe(1)
    expect(w.submitted.map(s => s.text)).toEqual(['hi'])
    expect(JSON.parse(w.files.get(AUTOTEST)!)).toEqual({ until: 0 })
    await w.clock.advance(11 * MIN)
    await $.prompt.submit(typed('hi again'))
    await w.clock.advance(6_000)
    expect(w.compactions.length).toBe(1)
  })

  test(`[${surface}] a broken live-test file changes nothing`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', tokens: 30_000, files: { [AUTOTEST]: '{not json' } })
    await reply($, w)
    await $.prompt.submit(typed('hi'))
    await w.clock.advance(6_000)
    expect(w.compactions).toEqual([])
    expect(w.files.get(AUTOTEST)).toBe('{not json')
  })

  test(`[${surface}] CACHE_CLOCK_SELFTEST=compact compacts a small warm chat ahead of the prompt`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', tokens: 30_000, env: { CACHE_CLOCK_SELFTEST: 'compact' } })
    await reply($, w)
    await $.prompt.submit(typed('hi'))
    await w.clock.advance(6_000)
    expect(w.compactions.length).toBe(1)
    expect(w.asks).toEqual([])
    expect(w.submitted.map(s => s.text)).toEqual(['hi'])
  })

  test(`[${surface}] already compacted: a compaction seen, then a typed message, compacts nothing more`, LONG, async ($, on) => {
    const w = await coldChat($, on, surface, 210_000)
    w.tokensAfterCompact = 210_000 // keep the size big, so only the check can stop it
    await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never)
    await w.clock.advance(11 * MIN)
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(6_000)
    expect(w.compactions).toEqual(['manual'])
    expect(w.submitted.length).toBe(1)
    expect(logOf(w)).toMatch(/skipped compaction: already compacted with no reply since/)
  })

  test(`[${surface}] already compacted: a compaction only in the transcript compacts nothing more; the offer is suppressed too`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface, 210_000)
    w.lastAssistantTs = iso(T0)
    w.lastBoundaryTs = iso(T0 + MIN)
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(6_000)
    expect(w.compactions).toEqual([])
    expect(w.submitted.length).toBe(1)
    w.tokens = 120_000
    await $.prompt.submit(typed(MSG))
    expect(w.classified).toEqual([])
    expect(w.asks).toEqual([])
    expect(w.submitted.length).toBe(2)
  })

  test(`[${surface}] the live size decides: 28.6k now (saved 231k) compacts nothing`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface, 231_000)
    w.tokens = 28_600 // a /clear or rewind with no reply since
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(6_000)
    expect(w.compactions).toEqual([])
    expect(w.asks).toEqual([])
    expect(w.classified).toEqual([])
  })

  test(`[${surface}] control: compacted long ago, replied since, 231k and cold still compacts`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 231_000 })
    w.tokensAfterCompact = 231_000
    await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never) // T0
    await w.clock.advance(11 * MIN)
    await reply($, w) // T0 + 11 min
    w.lastBoundaryTs = iso(T0)
    w.lastAssistantTs = iso(T0 + 11 * MIN)
    await w.clock.advance(6 * MIN)
    await $.prompt.submit(typed(MSG))
    await w.clock.advance(6_000)
    expect(w.compactions).toEqual(['manual', expect.anything()])
    expect(w.submitted.map(s => s.text)).toEqual([MSG])
  })

  test(`[${surface}] a compaction stops keep warm; a precompute or a helper's compaction does not`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    await cmd($, 'keepwarm')
    await $.session.compact({ trigger: 'precompute', messages: SUMMARY } as never)
    await $.session.compact({ trigger: 'auto', agentId: 'helper', messages: SUMMARY } as never)
    expect(w.toasts.some(t => /stopped/.test(t))).toBe(false)
    await $.session.compact({ trigger: 'auto', messages: SUMMARY } as never)
    expect(w.toasts.some(t => /Keep warm stopped: the chat was compacted/.test(t))).toBe(true)
    await w.clock.advance(10 * MIN)
    expect(w.forks).toEqual([])
  })

  test(`[${surface}] an attachment that cannot be read: sent as is with its attachments, no compaction`, MEDIUM, async ($, on) => {
    const w = await coldChat($, on, surface, 210_000)
    await $.prompt.submit(typed(MSG, { attachments: [{ type: 'image', mediaType: 'image/png', id: 'img-1' }] }))
    await w.clock.advance(6_000)
    expect(w.compactions).toEqual([])
    expect(w.submitted).toEqual([{ text: MSG, origin: 'composer', attachments: 1 }])
    expect(logOf(w)).toMatch(/attachments could not be saved, message sent as is with its attachments, no compaction/)
  })
}

function logOf(w: { files: Map<string, string> }): string {
  return w.files.get(LOG) ?? ''
}
