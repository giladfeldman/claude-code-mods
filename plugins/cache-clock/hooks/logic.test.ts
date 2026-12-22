import { expect, test } from 'claude-code/testing'

import type { CacheClockClock, CacheClockWarm } from '../types'
import * as L from './logic'

// The pure parts: tick decisions, ping folding, compact decisions, attachments, formats.

const T = 1_765_620_000_000
const clockAt = (over: Partial<CacheClockClock> = {}): CacheClockClock => ({ ...L.emptyClock(), lastReplyEnd: T, realReplyEnd: T, ttlMs: L.TTL_1H, ttlSource: 'detected', detectedTtlMs: L.TTL_1H, tokens: 50_000, now: T, ...over })
const tickAt = (now: number, warm: CacheClockWarm, over: Partial<L.TickInput> = {}): L.TickInput => ({ now, lastTickAt: now - 1_000, off: false, hidden: false, autowarm: true, warm, clock: clockAt(), working: false, inTool: false, inFlight: false, ...over })

test('sleep: a tick gap over 2 minutes stops; the first tick after a load and normal ticks do not', () => {
  const w = L.newWarm('auto', T, 0, T)
  const now = T + 10 * L.MIN
  expect(L.decideTick(tickAt(now, w, { lastTickAt: now - 2 * L.MIN - 1 }))).toMatchObject({ kind: 'stop', reason: { why: 'the computer slept or hibernated' } })
  expect(L.decideTick(tickAt(now, w, { lastTickAt: now - 2 * L.MIN })).kind).toBe('wait')
  expect(L.decideTick(tickAt(now, w, { lastTickAt: 0 })).kind).toBe('wait')
  expect(L.decideTick(tickAt(now, w)).kind).toBe('wait')
})

test('stop rules come before the busy guards: a stuck working or in-flight flag never keeps it alive', () => {
  const w = L.newWarm('auto', T, 0, T)
  const late = T + 3 * L.HOUR
  for (const busy of [{ working: true }, { inFlight: true }]) {
    expect(L.decideTick(tickAt(late, w, busy))).toMatchObject({ kind: 'stop', reason: { why: '3 hours passed since your last message' } })
    expect(L.decideTick(tickAt(T + L.MIN, w, { ...busy, off: true })).kind).toBe('stop')
    expect(L.decideTick(tickAt(T + L.MIN, w, { ...busy, clock: clockAt({ tokens: 300_000 }) })).kind).toBe('stop')
  }
  expect(L.decideTick(tickAt(T + 50 * L.MIN, w, { working: true })).kind).toBe('wait')
  expect(L.decideTick(tickAt(T + 50 * L.MIN, w)).kind).toBe('ping')
})

test('due times: manual 45 s before expiry, auto at 50 min, a retry when set; cold at due time stops', () => {
  const c = clockAt({ ttlMs: L.TTL_5M })
  const m = L.newWarm('manual', T, 0, T)
  expect(L.nextDue(m, c)).toBe(T + 255_000)
  expect(L.nextDue(L.newWarm('auto', T, 0, T), clockAt())).toBe(T + 50 * L.MIN)
  expect(L.nextDue({ ...m, retryAt: T + 7 }, c)).toBe(T + 7)
  expect(L.decideTick(tickAt(T + 254_999, m, { clock: c })).kind).toBe('wait')
  expect(L.decideTick(tickAt(T + 255_000, m, { clock: c })).kind).toBe('ping')
  expect(L.decideTick(tickAt(T + 300_000, { ...m, retryAt: T + 290_000 }, { clock: c }))).toMatchObject({ kind: 'stop', reason: { why: 'the cache was already cold when a ping was due' } })
  // d-0ec85f: a failed ping whose retry lands after expiry says so, not "already cold"
  expect(L.decideTick(tickAt(T + 300_000, { ...m, failures: 1, retryAt: T + 290_000 }, { clock: c }))).toMatchObject({ kind: 'stop', reason: { why: 'a ping failed and the cache ran out before the retry' } })
})

test('the pilot: no idle stop, an 8-hour stop from its last reply, hiding does not stop it, its switch does', () => {
  const p = { ...L.newWarm('pilot', T, 0, T), pilotSince: T + HOUR_(1) }
  const near = (at: number) => ({ clock: clockAt({ lastReplyEnd: at - 10 * L.MIN }) }) // warm, not yet due
  expect(L.decideTick(tickAt(T + 4 * L.HOUR, p, { hidden: true, ...near(T + 4 * L.HOUR) }))).toEqual({ kind: 'wait' })
  expect(L.decideTick(tickAt(T + HOUR_(9) - 1, p, near(T + HOUR_(9) - 1)))).toEqual({ kind: 'wait' })
  expect(L.decideTick(tickAt(T + HOUR_(9), p, near(T + HOUR_(9))))).toMatchObject({ kind: 'stop', reason: { why: '8 hours passed since the last reply' } })
  expect(L.decideTick(tickAt(T + L.MIN, p, { autowarm: false }))).toMatchObject({ kind: 'stop', reason: { why: 'the pilot switch is off' } })
  expect(L.decideTick(tickAt(T + L.MIN, L.newWarm('manual', T, 0, T), { hidden: true }))).toMatchObject({ kind: 'stop', reason: { why: 'the clock was hidden' } })
})

test('applyPing: success moves the clock forward only; failures retry and stop at 3; nothing to fork stops', () => {
  const c = clockAt()
  const w = L.newWarm('manual', T, 0, T)
  const ok = L.applyPing(w, c, { kind: 'ok', usage: { read: 50_000, write: 0, input: 3, out: 1 } }, T + 50 * L.MIN)
  expect(ok.lastReplyEnd).toBe(T + 50 * L.MIN)
  expect(L.applyPing(w, clockAt({ lastReplyEnd: T + HOUR_(2) }), { kind: 'ok', usage: { read: 1, write: 0, input: 0, out: 0 } }, T).lastReplyEnd).toBe(T + HOUR_(2))
  let f = w
  for (let i = 1; i <= 3; i++) {
    const r = L.applyPing(f, c, { kind: 'failed', error: 'api error 400' }, T + i)
    expect(r.warm.retryAt).toBe(T + i + 20_000)
    expect(r.lastReplyEnd).toBe(T)
    expect(r.stop === null).toBe(i < 3)
    f = r.warm
  }
  // A failure the network explains keeps trying, once a minute, for as long as the cache is still warm.
  for (const error of ['api error 529', 'api error 403 invalid_request', 'api error 0', 'no answer within 2 minutes']) {
    const early = L.applyPing({ ...w, failures: 2 }, c, { kind: 'failed', error }, T + 50 * L.MIN)
    expect([error, early.stop, early.warm.retryAt]).toEqual([error, null, T + 51 * L.MIN])
    expect(L.applyPing({ ...w, failures: 9 }, c, { kind: 'failed', error }, T + 59 * L.MIN + 1).stop?.why).toMatch(/pings in a row failed/)
  }
  expect(L.applyPing(w, c, { kind: 'nothing-to-fork' }, T).stop?.why).toBe('no reply to keep warm yet')
})

test('applyPing: auto stops on two same-size pings with no message between; a message resets it', () => {
  const c = clockAt()
  const u = { read: 50_000, write: 0, input: 3, out: 1 }
  const a1 = L.applyPing(L.newWarm('auto', T, 0, T), c, { kind: 'ok', usage: u }, T)
  expect(a1.stop).toBeNull()
  expect(L.applyPing(a1.warm, c, { kind: 'ok', usage: u }, T)?.stop?.why).toMatch(/abandoned/)
  expect(L.applyPing({ ...a1.warm, msgSincePing: true }, c, { kind: 'ok', usage: u }, T).stop).toBeNull()
  expect(L.applyPing(a1.warm, c, { kind: 'ok', usage: { ...u, read: 50_001 } }, T).stop).toBeNull()
  const p1 = L.applyPing(L.newWarm('pilot', T, 0, T), c, { kind: 'ok', usage: u }, T)
  expect(L.applyPing(p1.warm, c, { kind: 'ok', usage: u }, T).stop).toBeNull() // no abandoned stop for the pilot
})

test('startRefusal: no reply, auto on 5 min, cold, 300k+', () => {
  expect(L.startRefusal('manual', L.emptyClock(), T)).toMatch(/no reply/)
  expect(L.startRefusal('auto', clockAt({ ttlMs: L.TTL_5M }), T)).toMatch(/1-hour cache/)
  expect(L.startRefusal('manual', clockAt(), T + L.HOUR)).toMatch(/already cold/)
  expect(L.startRefusal('manual', clockAt({ tokens: 300_000 }), T)).toMatch(/300k/)
  expect(L.startRefusal('manual', clockAt({ tokens: 299_999 }), T)).toBeNull()
  expect(L.startRefusal('auto', clockAt(), T)).toBeNull()
})

test('compactPlan: the thresholds', () => {
  const s = (cold: boolean, tokens: number) => ({ cold, ageMs: 0, tokens })
  expect(L.compactPlan(s(true, 200_000), 1)).toBe('auto')
  expect(L.compactPlan(s(true, 199_999), 6)).toBe('offer')
  expect(L.compactPlan(s(true, 199_999), 5)).toBe('send')
  expect(L.compactPlan(s(true, 99_999), 6)).toBe('send')
  expect(L.compactPlan(s(false, 400_000), 6)).toBe('offer')
  expect(L.compactPlan(s(false, 400_000), 5)).toBe('send')
  expect(L.compactPlan(s(false, 249_999), 6)).toBe('send')
})

test('alreadyCompacted: a seen compaction, or a boundary at or after the last assistant line', () => {
  const scan = (a: number, b: number) => ({ ttlMs: null, lastAssistantMs: a, lastBoundaryMs: b })
  expect(L.alreadyCompacted({ seenCompactionAt: T + 1, realReplyEnd: T, scan: null })).toBe(true)
  expect(L.alreadyCompacted({ seenCompactionAt: T - 1, realReplyEnd: T, scan: null })).toBe(false)
  expect(L.alreadyCompacted({ seenCompactionAt: 0, realReplyEnd: T, scan: scan(T, T) })).toBe(true)
  expect(L.alreadyCompacted({ seenCompactionAt: 0, realReplyEnd: T, scan: scan(T, T - 1) })).toBe(false)
  expect(L.alreadyCompacted({ seenCompactionAt: 0, realReplyEnd: T, scan: scan(0, 0) })).toBe(false)
})

test('compact instructions carry the first 1,500 chars of the message, whitespace collapsed', () => {
  const msg = `start\n\n  ${'x'.repeat(2_000)}`
  const ins = L.compactInstructions(msg)
  expect(ins).toContain(`start ${'x'.repeat(1_494)}"""`)
  expect(ins).not.toContain('x'.repeat(1_495))
})

test('attachments: every item saved whole (slices joined in order), named by session, time and number', async () => {
  const media: Record<string, { base64: string; mediaType: string; next?: number }[]> = {
    a: [{ base64: 'AAA', mediaType: 'image/png', next: 3 }, { base64: 'BBB', mediaType: 'image/png', next: 6 }, { base64: 'CC', mediaType: 'image/png' }],
    b: [{ base64: 'PDF', mediaType: 'application/pdf' }],
  }
  const reads: string[] = []
  const written = new Map<string, string>()
  const deps: L.SaveDeps = {
    read: async (id, offset) => {
      reads.push(`${id}@${offset ?? 0}`)
      const parts = media[id]!
      const i = offset === undefined ? 0 : parts.findIndex((_, k) => k > 0 && parts[k - 1]!.next === offset)
      const p = parts[i]!
      return { type: 'image', mediaType: p.mediaType, base64: p.base64, size: p.base64.length, ...(p.next !== undefined ? { next: p.next } : {}) } as never
    },
    write: async (path, b64) => {
      written.set(path, b64)
    },
  }
  const paths = await L.saveAttachments(deps, [{ id: 'a' }, { id: 'b', filename: 'r.pdf' }], 'H/held', 'abcdef12-xyz', T)
  expect(reads).toEqual(['a@0', 'a@3', 'a@6', 'b@0'])
  expect(paths).toEqual([`H/held/abcdef12-${L.stamp(T)}-1.png`, `H/held/abcdef12-${L.stamp(T)}-2.pdf`])
  expect([...written.values()]).toEqual(['AAABBBCC', 'PDF'])
  const note = L.heldNote(paths)
  expect(note.startsWith('\n\n[2 attachments were saved as files while the chat compacted; open each with the Read tool:\n')).toBe(true)
  for (const p of paths) expect(note).toContain(`- ${p}`)
  expect(L.heldNote([])).toBe('')
})

test('attachments: one denied, unreadable, empty or handle-less item fails the whole save before any write', async () => {
  const written: string[] = []
  const write = async (p: string) => {
    written.push(p)
  }
  const good = { type: 'image', mediaType: 'image/png', base64: 'AAA', size: 3 }
  const cases: [string, unknown][] = [
    ['denied', { deny: 'no' }],
    ['unreadable', { unreadable: 'gone' }],
    ['empty', { ...good, base64: '' }],
  ]
  for (const [what, bad] of cases) {
    const deps: L.SaveDeps = { read: async id => (id === 'bad' ? bad : good) as never, write }
    await expect(L.saveAttachments(deps, [{ id: 'ok' }, { id: 'bad' }], 'd', 's', T)).rejects.toThrow(what === 'empty' ? 'is empty' : what)
  }
  const deps: L.SaveDeps = { read: async () => good as never, write }
  await expect(L.saveAttachments(deps, [{ id: 'ok' }, {}], 'd', 's', T)).rejects.toThrow('no handle')
  await expect(L.saveAttachments({ read: async () => good as never, write: async () => Promise.reject(new Error('disk full')) }, [{ id: 'ok' }], 'd', 's', T)).rejects.toThrow('disk full')
  expect(written).toEqual([])
  expect(await L.saveAttachments(deps, [], 'd', 's', T)).toEqual([])
})

test('extensions: media type first, then the file name, then bin', () => {
  expect(L.extFor('image/png', 'x.gif')).toBe('png')
  expect(L.extFor('image/jpeg', undefined)).toBe('jpg')
  expect(L.extFor('image/gif', undefined)).toBe('gif')
  expect(L.extFor('image/webp', undefined)).toBe('webp')
  expect(L.extFor('application/pdf', undefined)).toBe('pdf')
  expect(L.extFor('text/csv', 'data.CSV')).toBe('csv')
  expect(L.extFor(undefined, 'noext')).toBe('bin')
  expect(L.extFor('application/octet-stream', undefined)).toBe('bin')
})

test('pilot events: exact fields, whole minutes, why capped at 160 chars', () => {
  const sid = 'abcdef12-3456'
  expect(L.evStart(sid, T, 5)).toEqual({ sid, ts: '2025-12-13T10:00:00Z', ev: 'start', tokens: 5 })
  const ping = { n: 2, ok: true, read: 9, write: 1, input: 3, out: 1, error: '' }
  expect(L.evPing(sid, T + 90 * 60_000 + 59_000, ping, 7, T)).toEqual({ sid, ts: '2025-12-13T11:30:59Z', ev: 'ping', n: 2, read: 9, write: 1, out: 1, input: 3, tokens: 7, minIdle: 90, error: '' })
  expect((L.evPing(sid, T, { ...ping, ok: false, error: "boom" }, 7, T) as { error?: string }).error).toBe("boom")
  expect(L.evWake(sid, T + 61 * 60_000, 4, T + 50 * 60_000, T, 8)).toEqual({ sid, ts: '2025-12-13T11:01:00Z', ev: 'wake', pings: 4, minSincePing: 11, minIdle: 61, tokens: 8 })
  const stop = L.evStop(sid, T, 3, 'y'.repeat(300))
  expect(Object.keys(stop)).toEqual(['sid', 'ts', 'ev', 'pings', 'why'])
  expect(String((stop as { why?: string }).why).length).toBe(160)
})

test('switches: missing keys are defaults; a broken file is an error the caller keeps old values on; writes touch one key', () => {
  expect(L.parseSwitches('{}')).toEqual({ off: false, hidden: false, autowarm: true })
  expect(L.parseSwitches('{"cache-clock": false, "cache-clock:hidden": true, "cache-clock:autowarm": false}')).toEqual({ off: true, hidden: true, autowarm: false })
  expect(() => L.parseSwitches('{oops')).toThrow()
  expect(L.setSwitchKey('{"a": 1}', 'cache-clock:hidden', true)).toBe('{\n  "a": 1,\n  "cache-clock:hidden": true\n}\n')
  expect(L.setSwitchKey('{"a": 1, "cache-clock:hidden": true}', 'cache-clock:hidden', undefined)).toBe('{\n  "a": 1\n}\n')
  expect(L.setSwitchKey(null, 'k', true)).toBe('{\n  "k": true\n}\n')
  expect(L.setSwitchKey('{oops', 'k', true)).toBeNull()
})

test('a shared log: a line another chat wrote in between is kept; a refusing disk is given up', async () => {
  let text = 'a\n'
  let version = 5
  let rival = 'b\n'
  const file: L.SharedFile = {
    read: async () => ({ version, text }),
    write: async (t, ifVersion) => {
      if (rival) {
        text += rival
        rival = ''
        version++
      }
      if (ifVersion !== version) return false
      text = t
      version++
      return true
    },
    sleep: async () => undefined,
  }
  expect(await L.changeShared(file, old => L.appendCapped(old, 'c'))).toBe(true)
  expect(text).toBe('a\nb\nc\n')
  let reads = 0
  const broken = { ...file, read: async (): Promise<never> => { reads++; throw new Error('EACCES') } }
  expect(await L.changeShared(broken, x => x)).toBe(false)
  expect(reads).toBe(5)
})

test('the home folder comes only from an installed copy, not from any folder called .claude', () => {
  expect(L.homeFromRoot('C:\\Users\\me\\.claude\\plugins\\cache\\x\\cache-clock\\1.0.0')).toBe('C:/Users/me')
  expect(L.homeFromRoot('C:/work/repo/.claude/worktrees/w1/plugins/cache-clock')).toBe('')
})

test('sent texts leave the prompt box, a draft stays', () => {
  const sent = 'release both, but fix all issues first'
  expect(L.boxWithout(sent + sent, [sent])).toBe('')
  expect(L.boxWithout(`${sent}\n\nand my new draft`, [sent])).toBe('and my new draft')
  expect(L.boxWithout('my new draft', [sent])).toBeNull()
  expect(L.boxWithout('yes', ['yes'])).toBe('')
  expect(L.boxWithout('yes, and also this', ['yes'])).toBeNull()
})

test('log lines: ISO time, 8-char session, text; only the last 200 kept', () => {
  expect(L.logLine(T, 'abcdef12-3456', 'two\nlines')).toBe('2025-12-13T10:00:00.000Z abcdef12 two lines')
  let log = ''
  for (let i = 0; i < 205; i++) log = L.appendCapped(log, `line ${i}`)
  const lines = log.trimEnd().split('\n')
  expect(lines.length).toBe(200)
  expect(lines[0]).toBe('line 5')
})

test('formats: mm:ss, k tokens, cold ago, the bar, colours, word count', () => {
  expect(L.mmss(255_000)).toBe('4:15')
  expect(L.mmss(-5)).toBe('0:00')
  expect(L.kTokens(160_400)).toBe('160k')
  expect(L.coldAgo(30_000)).toBe('just now')
  expect(L.coldAgo(12 * L.MIN)).toBe('12 min ago')
  expect(L.coldAgo(2 * L.HOUR + 5)).toBe('2 h ago')
  expect(L.bar(0.5)).toBe('█'.repeat(10) + '░'.repeat(10))
  expect(L.warmTone(L.TTL_5M, L.TTL_5M)).toBe('success')
  expect(L.warmTone(2 * L.MIN, L.TTL_5M)).toBe('warning')
  expect(L.warmTone(59_000, L.TTL_5M)).toBe('error')
  expect(L.wordCount('  one two\nthree ')).toBe(3)
  expect(L.parseAutotest('{"until": 5}')).toBe(5)
  expect(L.parseAutotest('{bad')).toBeNull()
})

function HOUR_(n: number): number {
  return n * L.HOUR
}

test('a network failure is told from one that waiting cannot fix', () => {
  for (const t of [
    'Error during compaction: API Error: Connection dropped (ECONNRESET). The response above may be incomplete.',
    'Error during compaction: API Error: Connection lost mid-response. The response above may be incomplete.',
    "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed",
    'API Error: 400 Request blocked before it reached Anthropic',
    'Error during compaction: API Error: 403 Forbidden',
    L.apiError(403, 'invalid_request'),
    L.apiError(null, 'server_error'),
    L.apiError(undefined, undefined),
    'api error 529',
    'no answer within 2 minutes',
    'unable to verify the first certificate',
    'The request was aborted: connection closed',
  ]) {
    expect([t, L.isNetworkFailure(t), L.isCancelled(t)]).toEqual([t, true, false])
  }
  for (const t of ['api error 429', 'api error 400', L.apiError(403, 'permission_error'), 'API Error: 403 {"type":"permission_error"}', 'prompt is too long', "You've hit your usage limit", 'Not enough messages to compact.', 'timeout', '']) {
    expect([t, L.isNetworkFailure(t)]).toEqual([t, false])
  }
  expect(L.isCancelled('Compaction canceled.')).toBe(true)
})

test('a /compact answer that says it failed is a failure; its success text is not', () => {
  expect(L.commandFailed('Error during compaction: API Error: x')).toBe(true)
  expect(L.commandFailed('Not enough messages to compact.')).toBe(true)
  expect(L.commandFailed('Compacted (ctrl+o to see full summary)')).toBe(false)
  expect(L.commandFailed('')).toBe(false)
})

test('a kept message is read back whole or not at all', () => {
  const h: L.Held = { savedAt: 5, phase: 'offer', items: [{ raw: 'see @a.md', files: ['x/1.png'], seen: 2 }, { raw: 'b', files: [] }], owner: 'me', beat: 7 }
  expect(L.parseHeld(L.heldJson(h))).toEqual(h)
  // an older version's file: the note about attachments is part of the text
  expect(L.parseHeld('{"savedAt":5,"phase":"sending","held":["a\\n\\n[note]"],"raw":["a"]}')).toEqual({ savedAt: 5, phase: 'sending', items: [{ raw: 'a\n\n[note]', files: [] }], owner: '', beat: 0 })
  for (const bad of ['', '{half', 'null', '{}', '{"savedAt":5,"held":[],"raw":[]}', '{"savedAt":5,"held":[1],"raw":["a"]}']) expect(L.parseHeld(bad)).toBe(null)
})

test('files named with @ are found, addresses and people are not', () => {
  expect(L.mentions('summarise @report.md and @"my notes/a b.md", then (@x.py) @src/main.ts.')).toEqual(['report.md', 'my notes/a b.md', 'src/main.ts'])
  expect(L.mentions('mail me@example.com, ask @anna or @team')).toEqual([])
  expect(L.heldText({ raw: 'see @report.md', files: [] })).toMatch(/^see @report\.md\n\n\[Not attached.*report\.md\]$/)
  expect(L.boxText({ raw: 'see @report.md', files: [] })).toBe('see @report.md')
  expect(L.heldText({ raw: 'plain', files: [] })).toBe('plain')
})

test('a message counts as said only where it is the message, not part of another one', () => {
  expect(L.timesSaid(['yes', 'yes please', ' yes\n'], 'yes')).toBe(2)
  expect(L.timesSaid(['before. please build the export page. after', 'x'], 'please build  the export page.')).toBe(1)
})

test('box: a short text is taken out where it stands on its own, and a copy of the app only once', () => {
  const long = 'please build the new export page for the reports team'
  expect(L.boxWithout(`yes\n\nand also this`, ['yes'])).toBe('and also this')
  expect(L.boxWithout(`${long} and more`, [long])).toBe('and more')
  const item = (raw: string, files: string[] = []) => ({ raw, files })
  expect(L.boxOnce(`${long}\n\nyes`, [item(long), item('yes')])).toBeNull()
  expect(L.boxOnce(`${long}\n\nyes\n\nyes\n\nmy draft`, [item(long), item('yes')])).toBe(`${long}\n\nyes\n\nmy draft`)
  expect(L.boxOnce(`${long} and more`, [item(long)])).toBeNull()
  expect(L.boxOnce(`${long}\n\n${long} now`, [item(long), item(`${long} now`)])).toBeNull() // one is part of the other
  const withFile = L.boxText(item(long, ['C:/a.png']))
  expect(L.boxOnce(`${long}\n\n${withFile}`, [item(long, ['C:/a.png'])])).toBe(withFile)
  expect(L.boxOnce(`${withFile}\n\n${long}`, [item(long, ['C:/a.png'])])).toBe(withFile)
})
