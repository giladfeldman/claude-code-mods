import { expect, test } from 'claude-code/testing'

import { band, cmd, HOUR, LOG, LONG, VERY_LONG, MIN, reply, setup, SID, SURFACES, SWITCHES, T0, MEDIUM } from './testkit'

// The silent 8-hour pilot and its JSONL event log.

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const START_KEYS = ['sid', 'ts', 'ev', 'tokens']
const PING_KEYS = ['sid', 'ts', 'ev', 'n', 'read', 'write', 'out', 'input', 'tokens', 'minIdle', 'error']
const WAKE_KEYS = ['sid', 'ts', 'ev', 'pings', 'minSincePing', 'minIdle', 'tokens']
const STOP_KEYS = ['sid', 'ts', 'ev', 'pings', 'why']

export function cases(surface: (typeof SURFACES)[number]): void {
  test(`[${surface}] a 1-hour chat keeps itself warm silently for 8 h after its last reply; a reply logs a wake and restarts the 8 h`, VERY_LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    expect(w.jsonl).toEqual([{ sid: SID, ts: iso(T0), ev: 'start', tokens: 50_000 }])
    expect(Object.keys(w.jsonl[0]!)).toEqual(START_KEYS)

    await w.clock.advance(51 * MIN)
    expect(w.forks).toEqual([T0 + 50 * MIN])
    expect(w.jsonl[1]).toEqual({ sid: SID, ts: iso(T0 + 50 * MIN), ev: 'ping', n: 1, read: 50_000, write: 0, out: 1, input: 3, tokens: 50_000, minIdle: 50, error: '' })
    expect(Object.keys(w.jsonl[1]!)).toEqual(PING_KEYS)

    await reply($, w) // T0 + 51 min
    expect(w.jsonl[2]).toEqual({ sid: SID, ts: iso(T0 + 51 * MIN), ev: 'wake', pings: 1, minSincePing: 1, minIdle: 51, tokens: 50_000 })
    expect(Object.keys(w.jsonl[2]!)).toEqual(WAKE_KEYS)

    // 8 h after the FIRST reply it still runs: the wake restarted the count
    await w.clock.advance(8 * HOUR - 51 * MIN)
    expect(w.jsonl.filter(l => l.ev === 'stop')).toEqual([])
    await w.clock.advance(51 * MIN - 1_000)
    expect(w.jsonl.filter(l => l.ev === 'stop')).toEqual([])
    await w.clock.advance(1_000) // 8 h after the second reply
    const stop = w.jsonl[w.jsonl.length - 1]!
    expect(stop).toEqual({ sid: SID, ts: iso(T0 + 51 * MIN + 8 * HOUR), ev: 'stop', pings: 9, why: '8 hours passed since the last reply' })
    expect(Object.keys(stop)).toEqual(STOP_KEYS)
    const pings = w.jsonl.filter(l => l.ev === 'ping')
    expect(pings.length).toBe(10)
    expect(pings.slice(1).map(p => p.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    for (const p of pings) expect(Object.keys(p)).toEqual(PING_KEYS)

    // silent: no toast, no line in the normal log, no status line in the band
    expect(w.toasts).toEqual([])
    expect(w.files.get(LOG) ?? '').not.toMatch(/ping|keep warm/)
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(10)
  })

  test(`[${surface}] the pilot is invisible in the band and survives hiding, without un-hiding the clock`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    let ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Button', key: 'warm' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'stop' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /keep warm ·/i })).toBeUndefined()
    w.files.set(SWITCHES, '{"cache-clock:hidden": true}')
    await w.clock.advance(51 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.jsonl.map(l => l.ev)).toEqual(['start', 'ping'])
    expect(JSON.parse(w.files.get(SWITCHES)!)).toEqual({ 'cache-clock:hidden': true })
    ui = await $.ui.mount(band(surface))
    expect(await ui.find({ type: 'Text', text: /cache/ })).toBeUndefined()
  })

  test(`[${surface}] a 5-minute chat never starts the pilot`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '5m' })
    await reply($, w)
    await w.clock.advance(10 * MIN)
    expect(w.jsonl).toEqual([])
    expect(w.forks).toEqual([])
  })

  test(`[${surface}] a chat at 300k+ never starts the pilot`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', tokens: 300_000 })
    await reply($, w)
    expect(w.jsonl).toEqual([])
  })

  test(`[${surface}] autowarm false keeps the pilot off and stops a running one, silently`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h', files: { [SWITCHES]: '{"cache-clock:autowarm": false}' } })
    await reply($, w)
    expect(w.jsonl).toEqual([])
    w.files.set(SWITCHES, '{}')
    await w.clock.advance(3_100)
    await reply($, w)
    expect(w.jsonl.map(l => l.ev)).toEqual(['start'])
    w.files.set(SWITCHES, '{"cache-clock:autowarm": false}')
    await w.clock.advance(4_000)
    expect(w.jsonl[1]).toMatchObject({ ev: 'stop', pings: 0, why: 'the pilot switch is off' })
    expect(w.toasts).toEqual([])
    await w.clock.advance(HOUR)
    expect(w.forks).toEqual([])
  })

  test(`[${surface}] the person's own keep warm replaces a running pilot`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    const ui = await $.ui.mount(band(surface))
    await ui.press({ key: 'warm' })
    await w.clock.settle()
    expect(w.jsonl.map(l => l.ev)).toEqual(['start', 'stop'])
    expect(w.jsonl[1]!.why).toBe('replaced by your own keep-warm choice')
    expect(w.toasts).toEqual(['Keep warm is on.'])
    expect(await cmd($, 'keepwarm', 'off')).toBe('Keep warm is off.')
  })

  test(`[${surface}] a failed pilot ping is logged with its error`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    await reply($, w)
    w.forkImpl = () => ({ isAnswered: false, reason: 'api-error', status: 400, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
    await w.clock.advance(50 * MIN)
    expect(w.jsonl[1]).toMatchObject({ ev: 'ping', n: 1, read: 0, error: 'api error 400' })
    await w.clock.advance(41_000)
    expect(w.jsonl.filter(l => l.ev === 'ping').length).toBe(3)
    expect(w.jsonl[w.jsonl.length - 1]).toMatchObject({ ev: 'stop', pings: 3 })
    expect(String(w.jsonl[w.jsonl.length - 1]!.why)).toMatch(/^3 pings in a row failed/)
    expect(w.toasts).toEqual([])
  })

  test(`[${surface}] a pilot event whose write fails once is retried and kept; two failures are logged`, LONG, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    w.jsonlFailures = 1
    await reply($, w)
    expect(w.jsonl.map(l => l.ev)).toEqual(['start'])
    expect(w.files.get(LOG) ?? '').not.toMatch(/pilot log write failed/)
    w.jsonlFailures = 2
    await w.clock.advance(51 * MIN) // the first ping's event fails twice
    expect(w.jsonl.map(l => l.ev)).toEqual(['start'])
    expect(w.files.get(LOG) ?? '').toMatch(/pilot log write failed/)
  })

  test(`[${surface}] a transcript not written yet is not logged as a failure; every other read failure is`, MEDIUM, async ($, on) => {
    const w = await setup($, on, { surface, ttl: '1h' })
    const logged = () => w.files.get(LOG) ?? ''
    // member 1: the helper reports the transcript file does not exist yet (a new chat) - quiet
    w.scanError = "FileNotFoundError: [WinError 2] The system cannot find the file specified: 'C:/x.jsonl'"
    await reply($, w)
    expect(logged()).not.toMatch(/transcript read failed|ttl detection failed/)
    // member 2: the helper cannot read an existing transcript - logged
    w.scanError = 'PermissionError: [Errno 13] Permission denied'
    await reply($, w)
    expect(logged()).toMatch(/transcript read failed: PermissionError/)
    expect(logged()).toMatch(/ttl detection failed/)
    w.scanError = ''
    // member 3: the helper script itself is missing (python cannot open it) - logged, not mistaken for a new chat
    w.scanCrash = "python: can't open file 'C:/p/bin/transcript_scan.py': [Errno 2] No such file or directory"
    await reply($, w)
    expect(logged()).toMatch(/transcript read failed: .*can't open file/)
    // member 4: python itself is missing - logged
    w.scanCrash = 'The system cannot find the file specified.'
    await reply($, w)
    expect(logged()).toMatch(/transcript read failed: .*cannot find the file specified\./)
  })
}
