import { expect, test } from 'claude-code/testing'

import { band, cmd, failFork, HOUR, LOG, LONG, MIN, okFork, reply, setup, SKEW_FILE, skewPlugin, SURFACES, SWITCHES, T0, typed, MEDIUM } from './testkit'

// Keep warm: manual, auto, the stop rules, and one ping at a time.

const statusRe = /^(Keep warm|Auto keep warm) · /

export function cases(surface: (typeof SURFACES)[number]): void {
  // ------------------------------------------------------------ manual

  test(`[${surface}] the Keep warm button turns manual on; the ping goes 45 s before expiry`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    let ui = await $.ui.mount(band(surface))
    await ui.press({ key: 'warm' })
    await w.clock.settle()
    expect(w.toasts).toContain('Keep warm is on.')
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Button', key: 'stop' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: statusRe }))?.text).toMatch(/first ping in 4:15/)
    await w.clock.advance(254_000)
    expect(w.forks).toEqual([])
    await w.clock.advance(1_000)
    expect(w.forks).toEqual([T0 + 255_000])
    // the ping restarted the cache's timer: a full 5:00 again
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /^5:00$/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: statusRe }))?.text).toMatch(/ping 1 · next in 4:15 · last ping read 50k cached tokens/)
    expect(w.files.get(LOG)).toMatch(/ping 1 \(manual\): read 50k, write 0k/)
    // a press while running stops it, quietly
    await ui.press({ key: 'stop' })
    await w.clock.settle()
    expect(w.toasts.filter(t => /stopped/.test(t))).toEqual([])
    await w.clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test(`[${surface}] a typed or phone prompt stops manual keep warm; other origins and its own commands do not`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    expect(await cmd($, 'keepwarm')).toMatch(/45 s before the cache would go cold/)
    for (const kind of ['peer', 'task-notification', 'sdk', 'channel']) await $.prompt.submit(typed('a note from somewhere else', { origin: { kind } }))
    await $.prompt.submit(typed('a hidden meta prompt', { isMeta: true }))
    await $.prompt.submit(typed('/keepwarm', { command: { name: 'keepwarm', args: '' } }))
    await $.prompt.submit(typed('/cacheclock show', { command: { name: 'cacheclock', args: 'show' } }))
    let ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Button', key: 'stop' })).toBeDefined()
    await $.prompt.submit(typed('thanks, now the tests', { origin: { kind: 'bridge' } }))
    expect(w.toasts.some(t => /Keep warm stopped: you sent a message/.test(t))).toBe(true)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Button', key: 'stop' })).toBeUndefined()
    // and from the composer
    expect(await cmd($, 'keepwarm')).toMatch(/Keep warm is on/)
    await $.prompt.submit(typed('one more thing'))
    expect(w.toasts.filter(t => /you sent a message/.test(t)).length).toBe(2)
    expect(w.submitted.length).toBe(9) // every prompt still went through
  })

  test(`[${surface}] manual stops after 2 hours`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    await cmd($, 'keepwarm')
    await w.clock.advance(2 * HOUR - 1_000)
    expect(w.toasts.some(t => /stopped/.test(t))).toBe(false)
    const pings = w.forks.length
    expect(pings).toBe(Math.floor((2 * HOUR - 1_000) / 255_000))
    await w.clock.advance(1_000)
    expect(w.toasts.some(t => /Keep warm stopped: it ran for its 2-hour limit/.test(t))).toBe(true)
    await w.clock.advance(10 * MIN)
    expect(w.forks.length).toBe(pings)
  })

  test(`[${surface}] manual stops after 30 pings (60 s demo cache)`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    await cmd($, 'cacheclock', 'demo')
    await cmd($, 'keepwarm')
    await w.clock.advance(15 * MIN)
    expect(w.forks.length).toBe(30)
    expect(w.forks[1]! - w.forks[0]!).toBe(15_000)
    expect(w.toasts.some(t => /stopped: it sent its 30-ping limit/.test(t))).toBe(true)
  })

  test(`[${surface}] a ping that wrote the cache again is reported in red`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    w.forkImpl = () => okFork(1_000, 48_000)
    await cmd($, 'keepwarm')
    await w.clock.advance(255_000)
    const ui = await $.ui.mount(band(surface))
    const line = await ui.find({ type: 'Text', text: statusRe })
    expect(line?.text).toMatch(/the cache had gone cold; ping 1 wrote 48k tokens again/)
    expect(line?.props.color).toBe('error')
  })

  test(`[${surface}] a failed ping retries after 20 s; 3 failures in a row stop it`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    w.forkImpl = () => failFork
    await cmd($, 'keepwarm')
    await w.clock.advance(255_000)
    let ui = await $.ui.mount(band(surface))
    const line = await ui.find({ type: 'Text', text: statusRe })
    expect(line?.text).toMatch(/last ping failed \(api error 529\), trying again/)
    expect(line?.props.color).toBe('error')
    await w.clock.advance(60_000)
    expect(w.forks.map(t => t - T0)).toEqual([255_000, 275_000, 295_000])
    expect(w.toasts.some(t => /Keep warm stopped: 3 pings in a row failed/.test(t))).toBe(true)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Button', key: 'warm' })).toBeDefined()
  })

  test(`[${surface}] a ping not back within 2 minutes counts as failed`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    w.forkImpl = async n => {
      if (n === 1) await w.clock.sleep(10 * MIN)
      return okFork(w.tokens)
    }
    await cmd($, 'keepwarm', 'auto') // replaces the silent pilot
    await w.clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await w.clock.advance(2 * MIN - 1_000)
    expect(w.files.get(LOG) ?? '').not.toMatch(/no answer within 2 minutes/)
    await w.clock.advance(1_000)
    expect(w.files.get(LOG)).toMatch(/ping 1 \(auto\): read 0k, write 0k, error: no answer within 2 minutes/)
    expect(w.forks.length).toBe(1) // a late answer still has 20 seconds
    await w.clock.advance(21_000)
    expect(w.forks.length).toBe(2)
    expect(w.files.get(LOG)).toMatch(/ping 2 \(auto\): read 50k/)
    // The first answer comes after the second ping did: nothing is counted twice.
    await w.clock.advance(9 * MIN)
    expect(w.files.get(LOG)).not.toMatch(/answered after the 2-minute limit/)
    expect(w.files.get(LOG)).toMatch(/answered late; a newer one had gone out/)
  })

  test(`[${surface}] a ping that answers just after the limit counts, and is not sent again`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    w.forkImpl = async () => {
      await w.clock.sleep(2 * MIN + 5_000)
      return okFork(w.tokens)
    }
    await cmd($, 'keepwarm', 'auto')
    await w.clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await w.clock.advance(2 * MIN + 6_000)
    expect(w.files.get(LOG)).toMatch(/ping 1 \(auto\) answered after the 2-minute limit: read 50k/)
    await w.clock.advance(5 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test(`[${surface}] a question left open: the cache is kept warm, counted from the question; once answered, no ping goes out`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w) // the silent keep warm starts
    await w.clock.advance(20 * MIN)
    await $.turn.start({ text: 'go', turnId: 'q1' } as never)
    await w.clock.advance(MIN)
    // Short on purpose: the engine gives this simulated question 40 s of real time. In the real program the mod held
    // a tool open for 78 s with nothing cut (2026-12-23).
    w.askDelayMs = 55 * MIN
    w.answers = ['A']
    const open = $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] } as never)
    await w.clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0) // 70 minutes after the reply, 49 after the question
    await w.clock.advance(MIN + 5_000)
    expect(w.forks.length).toBe(1)
    await w.clock.advance(5 * MIN)
    await open
    // Answered: the model is at work again, and nothing pings over it.
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.jsonl.some(l => l.ev === 'stop')).toBe(false)
  })

  test(`[${surface}] a second tool of the same answer after a ping does not turn the clock back`, LONG, async ($, on) => {
    on('session.append', (_, e, next) => next(e))
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w) // the silent keep warm starts
    await $.turn.start({ text: 'go', turnId: 'q1' } as never)
    await $.session.append({ door: 'response', message: { role: 'assistant', content: [] } } as never)
    const ask = () => $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] } as never)
    w.answers = ['A', 'A']
    w.askDelayMs = 55 * MIN
    const one = ask()
    await w.clock.advance(55 * MIN + 5_000)
    await one
    expect(w.forks.length).toBe(1)
    const two = ask()
    await w.clock.advance(51 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.jsonl.some(l => l.ev === 'stop')).toBe(false)
    await w.clock.advance(5 * MIN)
    await two
  })

  test(`[${surface}] a turn nobody typed (a background task ends) during a ping is a real turn`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    w.forkImpl = async () => {
      await w.clock.sleep(30_000)
      return okFork(w.tokens)
    }
    await cmd($, 'keepwarm', 'auto')
    await w.clock.advance(50 * MIN) // the ping is out
    await w.clock.advance(10_000)
    w.tokens = 61_000
    await reply($, w) // no prompt of the person before it
    const ui = await $.ui.mount(band(surface))
    expect(JSON.stringify(await ui.findAll({ type: 'Text' }))).toContain('61k')
  })

  test(`[${surface}] "nothing to fork" stops keep warm`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    w.forkImpl = () => ({ isAnswered: false, reason: 'nothing-to-fork' })
    await cmd($, 'keepwarm')
    await w.clock.advance(256_000)
    expect(w.toasts.some(t => /stopped: no reply to keep warm yet/.test(t))).toBe(true)
    await w.clock.advance(MIN)
    expect(w.forks.length).toBe(1)
  })

  test(`[${surface}] never starts with no reply, on a cold cache, at 300k+, or auto on a 5-minute cache`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    expect(await cmd($, 'keepwarm')).toMatch(/no reply in this chat yet/)
    await reply($, w)
    expect(await cmd($, 'keepwarm', 'auto')).toMatch(/needs a 1-hour cache.*\/keepwarm/)
    await w.clock.advance(5 * MIN)
    expect(await cmd($, 'keepwarm')).toMatch(/already cold.*full price/)
    const ui = await $.ui.mount(band(surface))
    await ui.press({ key: 'warm' })
    await w.clock.settle()
    expect(w.toasts.some(t => /already cold/.test(t))).toBe(true)
    w.tokens = 300_000
    await reply($, w)
    expect(await cmd($, 'keepwarm')).toMatch(/300k tokens and about to compact.*\/compact/)
    await w.clock.advance(10 * MIN)
    expect(w.forks).toEqual([])
  })

  test(`[${surface}] stops when the chat grows to 300k`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    expect(await cmd($, 'keepwarm', 'auto')).toMatch(/50 minutes old/)
    w.tokens = 301_000
    await reply($, w)
    await w.clock.advance(1_000)
    expect(w.toasts.some(t => /Auto keep warm stopped: the chat reached 301k tokens/.test(t))).toBe(true)
  })

  test(`[${surface}] stops when switched off, and when hidden`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    await cmd($, 'keepwarm')
    w.files.set(SWITCHES, '{"cache-clock": false}')
    await w.clock.advance(4_000)
    expect(w.toasts.some(t => /Keep warm stopped: the mod was turned off/.test(t))).toBe(true)
    w.files.set(SWITCHES, '{}')
    await w.clock.advance(4_000)
    await reply($, w)
    await cmd($, 'keepwarm')
    w.files.set(SWITCHES, '{"cache-clock:hidden": true}')
    await w.clock.advance(4_000)
    expect(w.toasts.some(t => /Keep warm stopped: the clock was hidden/.test(t))).toBe(true)
    await w.clock.advance(5 * MIN)
    expect(w.forks).toEqual([])
  })

  test(`[${surface}] /keepwarm: off, toggle, switching modes, already on`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    expect(await cmd($, 'keepwarm', 'off')).toMatch(/Silent keep warm is off/) // the pilot was running
    expect(await cmd($, 'keepwarm', 'off')).toBe('Keep warm is not running.')
    expect(await cmd($, 'keepwarm')).toMatch(/^Keep warm is on/)
    expect(await cmd($, 'keepwarm', 'auto')).toMatch(/^Auto keep warm is on/)
    expect(await cmd($, 'keepwarm', 'auto')).toMatch(/already on/)
    expect(await cmd($, 'keepwarm')).toBe('Auto keep warm is off.')
    const ui = await $.ui.mount(band(surface))
    await ui.press({ key: 'auto' })
    await w.clock.settle()
    expect(w.toasts).toContain('Auto keep warm is on.')
    expect(w.toasts.some(t => /stopped/.test(t))).toBe(false) // every stop here was the person's own
  })

  // ------------------------------------------------------------ auto

  test(`[${surface}] auto pings at 50 minutes and survives the person's messages`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    let n = 0
    w.forkImpl = () => okFork(w.tokens + ++n)
    await cmd($, 'keepwarm', 'auto')
    await w.clock.advance(10 * MIN)
    await $.prompt.submit(typed('a short note'))
    await w.clock.advance(40 * MIN)
    expect(w.forks).toEqual([T0 + 50 * MIN])
    await w.clock.advance(50 * MIN)
    expect(w.forks).toEqual([T0 + 50 * MIN, T0 + 100 * MIN])
    const ui = await $.ui.mount(band(surface))
    expect((await ui.find({ type: 'Text', text: statusRe }))?.text).toMatch(/^Auto keep warm · ping 2/)
  })

  test(`[${surface}] auto stops 3 hours after the person's last message, not 3 hours after it started`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    let n = 0
    w.forkImpl = () => okFork(w.tokens + ++n)
    await cmd($, 'keepwarm', 'auto')
    await w.clock.advance(110 * MIN)
    await $.prompt.submit(typed('still here'))
    await w.clock.advance(3 * HOUR - 1_000)
    expect(w.toasts.some(t => /stopped/.test(t))).toBe(false)
    await w.clock.advance(1_000)
    expect(w.toasts.some(t => /Auto keep warm stopped: 3 hours passed since your last message/.test(t))).toBe(true)
  })

  test(`[${surface}] two unchanged pings with no message stop auto; a message between keeps it going`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    await cmd($, 'keepwarm', 'auto')
    await w.clock.advance(60 * MIN)
    await $.prompt.submit(typed('a note between the pings'))
    await w.clock.advance(41 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.toasts.some(t => /stopped/.test(t))).toBe(false)
    await w.clock.advance(50 * MIN)
    expect(w.forks.length).toBe(3)
    expect(w.toasts.some(t => /Auto keep warm stopped: two pings in a row found the chat unchanged .*abandoned/.test(t))).toBe(true)
  })

  test(`[${surface}] a tick stalled over 2 minutes (sleep) stops it; the first tick after a load does not`, { ...LONG, plugins: [skewPlugin] }, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    await cmd($, 'keepwarm', 'auto')
    // a reload while the clock jumped: the first tick after it has no previous tick
    w.files.set(SKEW_FILE, String(5 * MIN))
    await $.session.start({ cwd: '/', surface, isInteractive: true } as never)
    await w.clock.advance(3_000)
    expect(w.toasts.some(t => /stopped/.test(t))).toBe(false)
    let ui = await $.ui.mount(band(surface))
    expect((await ui.find({ type: 'Text', text: statusRe }))?.text).toMatch(/^Auto keep warm/)
    // a stall between two ticks of the same load
    w.files.set(SKEW_FILE, String(7 * MIN + 1_000))
    await w.clock.advance(1_000)
    expect(w.toasts.some(t => /Auto keep warm stopped: the computer slept or hibernated/.test(t))).toBe(true)
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: statusRe })).toBeUndefined()
  })

  // ------------------------------------------------------------ concurrency

  test(`[${surface}] no second ping while the first is still being recorded`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w) // the silent pilot starts; it records each ping in the JSONL file
    w.forkImpl = () => failFork // a failure is due again 20 s later
    w.jsonlDelayMs = 30_000
    await w.clock.advance(50 * MIN + 25_000)
    expect(w.forks.length).toBe(1)
    await w.clock.advance(10_000)
    expect(w.forks.length).toBe(2)
    expect(w.forks[1]! - w.forks[0]!).toBeGreaterThanOrEqual(30_000)
  })

  test(`[${surface}] a slow ping is never doubled by later ticks`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    w.forkImpl = async () => {
      await w.clock.sleep(40_000)
      return okFork(w.tokens)
    }
    await cmd($, 'keepwarm')
    await w.clock.advance(255_000 + 39_000)
    expect(w.forks.length).toBe(1)
    await w.clock.advance(2_000)
    expect(w.forks.length).toBe(1)
    expect(w.files.get(LOG)).toMatch(/ping 1 \(manual\)/)
  })

  test(`[${surface}] a helper agent's turn does not stall keep warm; the idle stop fires while a turn looks stuck`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    await cmd($, 'keepwarm')
    await $.turn.start({ text: 'helper', turnId: 'h1', agentId: 'agent-1' } as never)
    await w.clock.advance(255_000)
    expect(w.forks.length).toBe(1)

    const w2 = w
    w2.ttl = '1h'
    await reply($, w2)
    await cmd($, 'keepwarm', 'auto')
    const before = w2.forks.length
    await $.turn.start({ text: 'stuck', turnId: 'stuck' } as never) // never completes
    await w2.clock.advance(3 * HOUR)
    expect(w2.forks.length).toBe(before) // never pinged while working
    expect(w2.toasts.some(t => /Auto keep warm stopped: 3 hours passed/.test(t))).toBe(true)
  })
}
