import { expect, test } from 'claude-code/testing'

import { BIG_COLD_LINE } from './logic'
import { band, HOUR, LOG, LONG, MIN, reply, setup, SURFACES, SWITCHES, typed, MEDIUM } from './testkit'

// The clock and the band: countdown, colours, cold, hidden/off, working.

for (const surface of SURFACES) {
  test(`[${surface}] counts down, changes colour, goes cold, the big-chat line at 150k`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 160_000 })
    await reply($, w)
    let ui = await $.ui.mount(band(surface))
    let row = await ui.find({ type: 'Text', text: /cache warm/ })
    expect(row?.props.color).toBe('success')
    expect((await ui.find({ type: 'Text', text: /^5:00$/ }))?.props.bold).toBe(true)
    expect(await ui.find({ type: 'Text', text: /5 min cache, as Anthropic's last reply set it/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /re-reads 160k tokens at a small fraction/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /cache cold/ })).toBeUndefined()

    await w.clock.advance(3 * MIN) // 2:00 left: below half
    ui = await $.ui.mount(band(surface))
    row = await ui.find({ type: 'Text', text: /cache warm/ })
    expect(row?.props.color).toBe('warning')
    expect(await ui.find({ type: 'Text', text: /^2:00$/ })).toBeDefined()

    await w.clock.advance(61_000) // 0:59 left: red
    ui = await $.ui.mount(band(surface))
    expect((await ui.find({ type: 'Text', text: /cache warm/ }))?.props.color).toBe('error')

    await w.clock.advance(60_000) // cold
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache warm/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /cache cold since just now/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /next message re-reads 160k tokens at full cost/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: BIG_COLD_LINE }))?.text).toBe(BIG_COLD_LINE)

    await w.clock.advance(12 * MIN)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache cold since 12 min ago/ })).toBeDefined()
    await w.clock.advance(2 * HOUR)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache cold since 2 h ago/ })).toBeDefined()
  })

  test(`[${surface}] no big-chat line under 150k; buttons: Keep warm, no Auto on a 5-min cache, Hide`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', tokens: 149_000 })
    await reply($, w)
    await w.clock.advance(6 * MIN)
    const ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: BIG_COLD_LINE })).toBeUndefined()
    expect(await ui.find({ type: 'Button', key: 'warm' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'auto' })).toBeUndefined()
    expect(await ui.find({ type: 'Button', key: 'hide' })).toBeDefined()
  })

  test(`[${surface}] a 1-hour cache offers Auto keep warm`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    const ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Button', key: 'auto' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /1 hour cache, as Anthropic's last reply set it/ })).toBeDefined()
  })

  test(`[${surface}] nothing before the first reply; a 5-minute guess until a length is detected`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: null })
    let ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache/ })).toBeUndefined()
    await reply($, w)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /5 min cache, a guess until the first reply/ })).toBeDefined()
    w.ttl = '1h'
    await reply($, w)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /1 hour cache, as Anthropic/ })).toBeDefined()
  })

  test(`[${surface}] demo: 60 s for this chat only; a saved demo flag from an older version is cleared`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', store: { demo: true } })
    expect(w.store.has('demo')).toBe(false)
    expect(w.files.get(LOG) ?? '').toContain('cleared a demo flag')
    await reply($, w)
    const r = await $.command.run({ command: 'cacheclock', args: 'demo' } as never)
    expect(r.text).toContain('60 s demo cache, this chat only')
    let ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /60 s demo cache, this chat only/ })).toBeDefined()
    expect(w.store.has('demo')).toBe(false) // never persisted
    expect(w.files.get(SWITCHES) ?? '').not.toContain('demo')
    await w.clock.advance(61_000)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache cold/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: BIG_COLD_LINE })).toBeDefined() // demo shows the big-chat line
    const back = await $.command.run({ command: 'cacheclock', args: 'auto' } as never)
    expect(back.text).toContain('1 hour cache')
  })

  test(`[${surface}] the hidden flag hides the band in every chat; clearing it draws again`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    w.files.set(SWITCHES, '{\n  "other-mod": true,\n  "cache-clock:hidden": true\n}\n')
    await w.clock.advance(3_100)
    let ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache/ })).toBeUndefined()
    w.files.set(SWITCHES, '{"other-mod": true}')
    await w.clock.advance(3_100)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache warm/ })).toBeDefined()
  })

  test(`[${surface}] /cacheclock hides and shows by writing only its own key`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m', files: { [SWITCHES]: '{"other-mod": false}' } })
    await reply($, w)
    const hid = await $.command.run({ command: 'cacheclock', args: '' } as never)
    expect(hid.text).toContain('/cacheclock show')
    expect(JSON.parse(w.files.get(SWITCHES)!)).toEqual({ 'other-mod': false, 'cache-clock:hidden': true })
    expect(w.files.get(SWITCHES)).toContain('\n  "other-mod"') // pretty-printed
    let ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache/ })).toBeUndefined()
    const shown = await $.command.run({ command: 'cacheclock', args: 'show' } as never)
    expect(shown.text).toContain('shown')
    expect(JSON.parse(w.files.get(SWITCHES)!)).toEqual({ 'other-mod': false })
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache warm/ })).toBeDefined()
  })

  test(`[${surface}] the Hide button hides and says how to show it again`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    const ui = await $.ui.mount(band(surface))
    await ui.press({ key: 'hide' })
    expect(JSON.parse(w.files.get(SWITCHES)!)['cache-clock:hidden']).toBe(true)
    expect(w.toasts.some(t => /\/cacheclock show/.test(t))).toBe(true)
  })

  test(`[${surface}] switched off: nothing drawn, every hook passes through, commands say so`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', tokens: 260_000, files: { [SWITCHES]: '{"cache-clock": false}' } })
    await reply($, w)
    const ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache/ })).toBeUndefined()
    expect(w.jsonl).toEqual([]) // no pilot either
    await w.clock.advance(2 * HOUR)
    await $.prompt.submit(typed('please build the new export page for the reports team'))
    expect(w.submitted.length).toBe(1)
    expect(w.asks.length).toBe(0)
    expect(w.classified.length).toBe(0)
    const r = await $.command.run({ command: 'keepwarm', args: '' } as never)
    expect(r.text).toContain('/mods')
    const r2 = await $.command.run({ command: 'cacheclock', args: '' } as never)
    expect(r2.text).toContain('/mods')
    expect(w.forks.length).toBe(0)
  })

  test(`[${surface}] no band while Claude is working, or while a survey shows`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    let ui = await $.ui.mount(band(surface, { isWorking: true }))
    expect(await ui.find({ type: 'Text', text: /cache/ })).toBeUndefined()
    ui = await $.ui.mount(band(surface, { hasSurvey: true }))
    expect(await ui.find({ type: 'Text', text: /cache/ })).toBeUndefined()
    await $.turn.start({ text: 'next', turnId: 'tx' } as never)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache/ })).toBeUndefined()
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'tx', reason: 'answer' } as never)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache warm/ })).toBeDefined()
  })
}
