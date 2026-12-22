import { expect, test } from 'claude-code/testing'

import { CORE_INSTRUCTIONS, MAX_CHARS } from './logic'
import { cmd, compact, CWD, HOME, LOG, logText, MODEL, setup, SID, SURFACES, SWITCHES, toolStep, turnEnd } from './testkit'

/** Passed in 1.3 to 5.0 s on a busy machine (2026-12-22); the default 5 s cut three of them off. */
const MEDIUM = { timeoutMs: 30_000 }

// Hook-level tests: the engine beneath is the test's own hooks (testkit.ts).

const STATE = `${CWD}/PLAN.md`
const isNotice = (t: string) => t.startsWith('Context size note')
const isPost = (t: string) => t.startsWith('This conversation was just compacted')
const ON = { notice: true }

for (const surface of SURFACES) {
  // ------------------------------------------------------------ before compaction

  test(`[${surface}] every compaction gets the core instructions, manual and auto`, MEDIUM, async ($, on) => {
    const { w } = await setup($, on, { surface, tokens: 300_000 })
    await compact($, 'manual')
    await compact($, 'auto')
    expect(w.compactions.map(c => c.trigger)).toEqual(['manual', 'auto'])
    for (const c of w.compactions) expect(c.instructions).toBe(CORE_INSTRUCTIONS)
  })

  test(`[${surface}] the person's own /compact text is kept, ahead of the mod's`, MEDIUM, async ($, on) => {
    const { w } = await setup($, on, { surface, tokens: 300_000 })
    await compact($, 'manual', 'focus on the parser bug')
    expect(w.compactions[0]!.instructions).toBe(`focus on the parser bug\n\n${CORE_INSTRUCTIONS}`)
  })

  test(`[${surface}] state file ({cwd} filled in) is included and labelled as the authoritative plan`, { ...MEDIUM, options: { stateFile: '{cwd}/PLAN.md' } } as never, async ($, on) => {
    const { w } = await setup($, on, { surface, tokens: 300_000, files: { [STATE]: '# Plan\nGoal: ship v2\n' } })
    await compact($, 'auto')
    const text = w.compactions[0]!.instructions!
    expect(text.startsWith(CORE_INSTRUCTIONS)).toBe(true)
    expect(text).toContain(`Authoritative plan: the state file ${STATE}`)
    expect(text).toContain('Goal: ship v2')
  })

  test(`[${surface}] a huge state file is trimmed under the cap and its newest checkpoint is kept`, { ...MEDIUM, options: { stateFile: STATE } } as never, async ($, on) => {
    const filler = Array.from({ length: 400 }, (_, i) => `- old note ${i} ${'x'.repeat(40)}`).join('\n')
    const big = `# Plan\nGoal: ship v2\n\n## Checkpoint 1\nOLD-CHECKPOINT\n${filler}\n\n## Checkpoint 2\nNEWEST-CHECKPOINT next: run the tests\n`
    const { w } = await setup($, on, { surface, tokens: 300_000, files: { [STATE]: big } })
    await compact($, 'auto')
    const text = w.compactions[0]!.instructions!
    expect(text.length).toBeLessThanOrEqual(MAX_CHARS)
    expect(text.startsWith(CORE_INSTRUCTIONS)).toBe(true)
    expect(text).toContain('Goal: ship v2')
    expect(text).toContain('NEWEST-CHECKPOINT next: run the tests')
    expect(text).toContain('trimmed by compaction-keeper')
    expect(logText(w)).toMatch(/state file trimmed/)
  })

  test(`[${surface}] a missing state file falls back to the core instructions and the compaction runs`, { ...MEDIUM, options: { stateFile: STATE } } as never, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 300_000 })
    await compact($, 'auto')
    expect(w.compactions[0]!.instructions).toBe(CORE_INSTRUCTIONS)
    expect(logText(w)).toMatch(/state file not found/)
    expect(rows().filter(isPost)[0]).not.toContain(STATE) // a missing file is not named as one to re-read
  })

  test(`[${surface}] an unreadable state file falls back cleanly`, { ...MEDIUM, options: { stateFile: STATE } } as never, async ($, on) => {
    const { w } = await setup($, on, { surface, tokens: 300_000, files: { [STATE]: 'secret plan' } })
    w.unreadable.add(STATE)
    await compact($, 'auto')
    expect(w.compactions.length).toBe(1)
    expect(w.compactions[0]!.instructions).toBe(CORE_INSTRUCTIONS)
  })

  test(`[${surface}] extra instructions are appended, as text`, { ...MEDIUM, options: { extraInstructions: 'Keep every DOI mentioned.' } } as never, async ($, on) => {
    const { w } = await setup($, on, { surface, tokens: 300_000 })
    await compact($, 'auto')
    const text = w.compactions[0]!.instructions!
    expect(text.startsWith(CORE_INSTRUCTIONS)).toBe(true)
    expect(text.endsWith('Keep every DOI mentioned.')).toBe(true)
  })

  test(`[${surface}] extra instructions are appended, from a file`, { ...MEDIUM, options: { extraInstructions: '~/keep.md' } } as never, async ($, on) => {
    const { w } = await setup($, on, { surface, tokens: 300_000, files: { [`${HOME}/keep.md`]: 'Keep the reviewer IDs.' } })
    await compact($, 'auto')
    expect(w.compactions[0]!.instructions!.endsWith('Keep the reviewer IDs.')).toBe(true)
  })

  test(`[${surface}] state file plus huge extra instructions never exceed 10,000 characters`, { ...MEDIUM, options: { stateFile: STATE, extraInstructions: 'E'.repeat(20_000) } } as never, async ($, on) => {
    const { w } = await setup($, on, { surface, tokens: 300_000, files: { [STATE]: 'S'.repeat(30_000) } })
    await compact($, 'auto')
    const text = w.compactions[0]!.instructions!
    expect(text.length).toBeLessThanOrEqual(MAX_CHARS)
    expect(text.startsWith(CORE_INSTRUCTIONS)).toBe(true)
  })

  test(`[${surface}] instructions given with the compaction count towards the 10,000 characters`, { ...MEDIUM, options: { stateFile: STATE } } as never, async ($, on) => {
    const { w } = await setup($, on, { surface, tokens: 300_000, files: { [STATE]: 'S'.repeat(30_000) } })
    const given = 'G'.repeat(3_000)
    await compact($, 'manual', given)
    const text = w.compactions[0]!.instructions!
    expect(text.startsWith(`${given}\n\n${CORE_INSTRUCTIONS}`)).toBe(true)
    expect(text.length).toBeLessThanOrEqual(MAX_CHARS)
  })

  test(`[${surface}] a compaction the connection cuts off fails once, is logged, and the next one works`, MEDIUM, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 300_000 })
    w.cut = true
    let said = ''
    await compact($, 'manual').catch(err => (said = String(err)))
    expect(said).not.toBe('')
    expect(w.compactions.length).toBe(1)
    expect(rows().length).toBe(0) // no "this chat was compacted" for one that was not
    expect(logText(w)).toMatch(/compaction failed: /)
    w.cut = false
    await compact($, 'manual')
    expect(w.compactions.length).toBe(2)
    expect(rows().length).toBe(1)
  })

  test(`[${surface}] errors never block: a broken disk and a broken usage reading still compact`, { ...MEDIUM, options: { stateFile: STATE, extraInstructions: '~/keep.md' } } as never, async ($, on) => {
    const { w } = await setup($, on, { surface, tokens: 300_000 })
    w.fsBroken = true
    w.usageBroken = true
    const r = await compact($, 'auto')
    expect(w.compactions.length).toBe(1)
    expect(w.compactions[0]!.instructions).toBe(CORE_INSTRUCTIONS)
    expect((r as { skip?: string }).skip).toBeUndefined()
  })

  test(`[${surface}] another hook holding the compaction back is respected: no note, no reset`, MEDIUM, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 300_000 })
    w.holdBack = true
    const r = await compact($, 'auto')
    expect((r as { skip?: string }).skip).toMatch(/held back/)
    expect(rows().filter(isPost)).toEqual([])
    expect(logText(w)).toMatch(/event=skip/)
  })

  // ------------------------------------------------------------ after compaction

  test(`[${surface}] after a compaction: a note naming the state file to re-read, and a log line`, { ...MEDIUM, options: { stateFile: STATE } } as never, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 300_000, files: { [STATE]: '# Plan' } })
    await compact($, 'auto')
    const posts = rows().filter(isPost)
    expect(posts.length).toBe(1)
    expect(posts[0]).toContain(`re-read the state file ${STATE}`)
    expect(logText(w)).toMatch(/event=post tokens=300000 trigger=auto sent=\d+ summary=\d+/)
  })

  test(`[${surface}] after a compaction with no state file: the short note alone`, MEDIUM, async ($, on) => {
    const { rows } = await setup($, on, { surface, tokens: 300_000 })
    await compact($, 'manual')
    const posts = rows().filter(isPost)
    expect(posts.length).toBe(1)
    expect(posts[0]).not.toMatch(/state file/)
  })

  test(`[${surface}] a precomputed compaction gets the instructions but no note`, MEDIUM, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 300_000 })
    await compact($, 'precompute')
    expect(w.compactions[0]!.instructions).toBe(CORE_INSTRUCTIONS)
    expect(rows().filter(isPost)).toEqual([])
  })

  // ------------------------------------------------------------ size notice

  test(`[${surface}] the notice is off by default`, MEDIUM, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 390_000 })
    await toolStep($)
    await turnEnd($, w)
    expect(rows().filter(isNotice)).toEqual([])
  })

  const cases: { name: string; tokens: [number, number]; o: Partial<Parameters<typeof setup>[2]>; options?: Record<string, unknown> }[] = [
    { name: '200K model limit', tokens: [114_999, 115_000], o: { modelWindow: 200_000 } },
    { name: '300K autoCompactWindow setting', tokens: [214_999, 215_000], o: { settings: { autoCompactWindow: 300_000 } } },
    { name: '400K default on a 1M model', tokens: [314_999, 315_000], o: {} },
    { name: '1M window setting', tokens: [914_999, 915_000], o: {}, options: { window: 1_000_000 } },
    { name: 'env beats autoCompactWindow', tokens: [214_999, 215_000], o: { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' }, settings: { autoCompactWindow: 500_000 } } },
    { name: 'window setting beats env', tokens: [164_999, 165_000], o: { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' } }, options: { window: 250_000 } },
    { name: 'modelSettings for this model beats autoCompactWindow', tokens: [214_999, 215_000], o: { settings: { autoCompactWindow: 500_000, modelSettings: { [MODEL]: { autoCompactWindow: 300_000 } } } } },
    { name: 'modelSettings "auto" beats autoCompactWindow (model default 400K)', tokens: [314_999, 315_000], o: { settings: { autoCompactWindow: 300_000, modelSettings: { [MODEL]: { autoCompactWindow: 'auto' } } } } },
    { name: 'env beats modelSettings', tokens: [114_999, 115_000], o: { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' }, settings: { modelSettings: { [MODEL]: { autoCompactWindow: 500_000 } } } } },
  ]
  for (const c of cases) {
    test(`[${surface}] notice point: ${c.name} -> fires at ${c.tokens[1]}, once`, { ...MEDIUM, options: { ...ON, ...(c.options ?? {}) } } as never, async ($, on) => {
      const { w, rows } = await setup($, on, { surface, ...c.o, tokens: c.tokens[0] })
      await turnEnd($, w)
      expect(rows().filter(isNotice)).toEqual([])
      w.tokens = c.tokens[1]
      await turnEnd($, w)
      w.tokens = c.tokens[1] + 5_000
      await turnEnd($, w)
      await toolStep($)
      const notices = rows().filter(isNotice)
      expect(notices.length).toBe(1)
      expect(notices[0]).toContain(`about ${c.tokens[1].toLocaleString('en-US')} tokens`)
      expect(logText(w)).toMatch(/event=notice/)
    })
  }

  test(`[${surface}] window fixed per chat: another chat saving a new size later does not move this chat's notice`, { ...MEDIUM, options: ON } as never, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 200_000, settings: { autoCompactWindow: 300_000 } })
    await toolStep($) // first check: this chat's window is 300K, notice at 215K
    w.settings = { autoCompactWindow: 500_000, modelSettings: { [MODEL]: { autoCompactWindow: 400_000 } } } // other chats saved new sizes
    w.tokens = 220_000
    await toolStep($)
    const notices = rows().filter(isNotice)
    expect(notices.length).toBe(1)
    expect(notices[0]).toContain('about 265,000 tokens')
  })

  test(`[${surface}] /autocompact <size> in this chat re-resolves the window`, { ...MEDIUM, options: ON } as never, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 200_000, settings: { autoCompactWindow: 300_000 } })
    await toolStep($) // cached: 300K
    await $.command.run({ command: 'autocompact', args: '400k' } as never)
    w.tokens = 220_000
    await toolStep($)
    expect(rows().filter(isNotice)).toEqual([]) // 400K now: notice at 315K
    w.tokens = 316_000
    await toolStep($)
    expect(rows().filter(isNotice)[0]).toContain('about 365,000 tokens')
  })

  test(`[${surface}] the notice fires after a tool step inside a long turn (no turn end)`, { ...MEDIUM, options: ON } as never, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 200_000 })
    await toolStep($)
    expect(rows().filter(isNotice)).toEqual([])
    w.tokens = 320_000
    await toolStep($)
    expect(w.toolCalls).toBe(2)
    const notices = rows().filter(isNotice)
    expect(notices.length).toBe(1)
    expect(notices[0]).toMatch(/summarise progress in your reply/)
  })

  test(`[${surface}] the notice resets after a compaction and fires again next cycle`, { ...MEDIUM, options: { ...ON, stateFile: STATE } } as never, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 320_000, files: { [STATE]: '# Plan' } })
    await toolStep($)
    expect(rows().filter(isNotice).length).toBe(1)
    expect(rows().filter(isNotice)[0]).toContain(`progress note to the state file ${STATE}`)
    await compact($, 'auto') // tokens drop to 20k
    await toolStep($)
    expect(rows().filter(isNotice).length).toBe(1)
    w.tokens = 330_000
    await toolStep($)
    expect(rows().filter(isNotice).length).toBe(2)
  })

  test(`[${surface}] a held-back compaction does not reset the notice`, { ...MEDIUM, options: ON } as never, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: 320_000 })
    await toolStep($)
    w.holdBack = true
    await compact($, 'auto')
    await toolStep($)
    expect(rows().filter(isNotice).length).toBe(1)
  })

  test(`[${surface}] unknown context size: silent (never read as 0)`, { ...MEDIUM, options: { ...ON, noticeLead: 400_000 } } as never, async ($, on) => {
    const { w, rows } = await setup($, on, { surface, tokens: undefined })
    await toolStep($)
    await turnEnd($, w)
    w.tokens = 0
    await toolStep($)
    w.usageBroken = true
    await toolStep($)
    expect(rows().filter(isNotice)).toEqual([])
    w.usageBroken = false
    w.tokens = undefined
    expect(await cmd($)).toMatch(/Context now: unknown/)
    await compact($, 'auto')
    expect(logText(w)).toMatch(/event=pre tokens=- trigger=auto/)
  }) // lead > point: fires at 1 token, if size were read as 0

  test(`[${surface}] custom notice text with placeholders`, { ...MEDIUM, options: { ...ON, noticeText: 'Checkpoint now at {tokens} of {point} (window {window}).' } } as never, async ($, on) => {
    const { rows } = await setup($, on, { surface, tokens: 320_000 })
    await toolStep($)
    expect(rows().filter(isNotice)[0]).toMatch(/Checkpoint now at 320,000 of 365,000 \(window 400,000\)\.$/)
  })

  // ------------------------------------------------------------ switch, command, log

  test(`[${surface}] switched off in switches.json: nothing at all`, { ...MEDIUM, options: { ...ON, stateFile: STATE } } as never, async ($, on) => {
    const { w, rows } = await setup($, on, {
      surface,
      tokens: 320_000,
      files: { [SWITCHES]: JSON.stringify({ 'compaction-keeper': false }), [STATE]: '# Plan' },
    })
    await toolStep($)
    await turnEnd($, w)
    await compact($, 'auto')
    expect(w.compactions[0]!.instructions).toBeUndefined()
    expect(rows()).toEqual([])
    expect(w.files.has(LOG)).toBe(false)
  })

  test(`[${surface}] /compaction-keeper shows the settings in force`, { ...MEDIUM, options: { ...ON, stateFile: '{cwd}/PLAN.md' } } as never, async ($, on) => {
    await setup($, on, { surface, tokens: 120_000, settings: { autoCompactWindow: 300_000 }, files: { [STATE]: 'x' } })
    const text = await cmd($)
    expect(text).toMatch(/compaction-keeper: on/)
    expect(text).toContain(`State file: {cwd}/PLAN.md -> ${STATE} (exists)`)
    expect(text).toMatch(/Size notice: ON, lead 50,000 tokens/)
    expect(text).toMatch(/Compaction window: 300,000 \(from settings/)
    expect(text).toMatch(/Notice fires at: 215,000 tokens/)
    expect(text).toMatch(/Context now: 120,000 tokens/)
  })

  test(`[${surface}] the log keeps the newest 500 lines, each with time and session prefix`, MEDIUM, async ($, on) => {
    const old = Array.from({ length: 600 }, (_, i) => `old line ${i}`).join('\n') + '\n'
    const { w } = await setup($, on, { surface, tokens: 300_000, files: { [LOG]: old } })
    await compact($, 'auto')
    const lines = logText(w).trimEnd().split('\n')
    expect(lines.length).toBe(500)
    expect(lines.at(-1)).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\S+Z session=${SID.slice(0, 8)} event=post tokens=300000 trigger=auto `))
    expect(lines.at(-2)).toMatch(/event=pre tokens=300000 trigger=auto sent=\d+ summary=-/)
  })
}
