import { expect, mock, test } from 'claude-code/testing'

import { delayFor, isTransient, pickHome, retryNote } from './register'

test('logs go to the home folder, also when the plugin loads from a folder outside ~/.claude', () => {
  expect(pickHome('C:\\Users\\x\\.claude\\plugins\\cache\\m\\auto-reconnect\\1.0.1', 'C:\\Users\\x')).toBe('C:/Users/x')
  expect(pickHome('C:/Users/x/code/claude-code-mods/plugins/auto-reconnect', 'C:\\Users\\x\\')).toBe('C:/Users/x')
  expect(pickHome('/srv/mods/auto-reconnect', undefined)).toBe('')
})

test('connection and certificate failures are retried', async () => {
  expect(isTransient('unknown', 'unable to verify the first certificate')).toBe(true)
  expect(isTransient('unknown', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY')).toBe(true)
  expect(isTransient('unknown', 'Connection error.')).toBe(true)
  expect(isTransient('unknown', 'getaddrinfo ENOTFOUND api.anthropic.com')).toBe(true)
  expect(isTransient('unknown', 'read ECONNRESET')).toBe(true)
  expect(isTransient('unknown', 'Request timed out.')).toBe(true)
  expect(isTransient('unknown', undefined)).toBe(true)
  expect(isTransient('server_error', 'whatever')).toBe(true)
  expect(isTransient('overloaded', undefined)).toBe(true)
})

test('failures that a network change cannot fix are left alone', async () => {
  expect(isTransient('authentication_failed', 'Connection error.')).toBe(false)
  expect(isTransient('billing_error', undefined)).toBe(false)
  expect(isTransient('rate_limit', undefined)).toBe(false)
  expect(isTransient('invalid_request', 'prompt is too long')).toBe(false)
  expect(isTransient('max_output_tokens', undefined)).toBe(false)
  expect(isTransient('unknown', 'prompt is too long')).toBe(false)
})

test('probes back off to every 30 seconds and stay there', async () => {
  expect(delayFor(0)).toBe(5_000)
  expect(delayFor(1)).toBe(10_000)
  expect(delayFor(3)).toBe(30_000)
  expect(delayFor(50)).toBe(30_000)
})

test('a network failure probes until the API answers, then resumes once', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('classic.StopFailure', () => ({}))
  let probes = 0
  const submitted: string[] = []
  on('model.complete', () => {
    probes += 1
    return probes < 3
      ? { value: { isAnswered: false, reason: 'api-error', status: 0, error: 'unknown', usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
      : { value: { isAnswered: true, text: 'OK', model: 'haiku', usage: { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
  })
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })

  await $.classic.StopFailure({ error: 'unknown', error_details: 'unable to verify the first certificate' })
  expect(probes).toBe(0)
  await clock.advance(5_000)
  expect(probes).toBe(1)
  await clock.advance(10_000)
  expect(probes).toBe(2)
  expect(submitted.length).toBe(0)
  await clock.advance(20_000)
  expect(probes).toBe(3)
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('Continue exactly where you left off')
  await clock.advance(120_000)
  expect(probes).toBe(3)
})

test('an auth failure starts no probing', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('classic.StopFailure', () => ({}))
  let probes = 0
  on('model.complete', () => {
    probes += 1
    return { value: { isAnswered: true, text: 'OK', model: 'haiku', usage: { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
  })
  await $.classic.StopFailure({ error: 'authentication_failed' })
  await clock.advance(120_000)
  expect(probes).toBe(0)
})

test('a subagent failure starts no probing', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('classic.StopFailure', () => ({}))
  let probes = 0
  on('model.complete', () => {
    probes += 1
    return { value: { isAnswered: true, text: 'OK', model: 'haiku', usage: { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
  })
  await $.classic.StopFailure({ error: 'unknown', error_details: 'Connection error.', agent_id: 'a1' })
  await clock.advance(120_000)
  expect(probes).toBe(0)
})

test('a prompt the person sends stops the probing', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('classic.StopFailure', () => ({}))
  let probes = 0
  on('model.complete', () => {
    probes += 1
    return { value: { isAnswered: false, reason: 'api-error', status: 0, error: 'unknown', usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.classic.StopFailure({ error: 'unknown', error_details: 'Connection error.' })
  await clock.advance(5_000)
  expect(probes).toBe(1)
  await $.prompt.submit({ text: 'hello', origin: { kind: 'composer' } } as never)
  await clock.advance(300_000)
  expect(probes).toBe(1)
})

// 2026-12-07: shapes taken from the real 11:48 UTC drop (transcript system rows).
test('a built-in retry notice becomes one short log line', async () => {
  const row = JSON.stringify({ type: 'system', subtype: 'api_error', retryAttempt: 3, error: { message: 'Connection error.', formatted: "Can't reach the API server - check your internet or DNS (ENOTFOUND)", connection: { code: 'ENOTFOUND', isSSLError: false } } })
  expect(retryNote(row)).toBe("attempt 3 | ENOTFOUND | Can't reach the API server - check your internet or DNS (ENOTFOUND)")
  const ssl = JSON.stringify({ subtype: 'api_error', error: { message: 'Unable to connect to API: SSL certificate verification failed (UNABLE_TO_GET_ISSUER_CERT_LOCALLY).' } })
  expect(retryNote(ssl)).toContain('SSL certificate verification failed')
})

test('ordinary notices are not logged', async () => {
  expect(retryNote(JSON.stringify({ subtype: 'compact_boundary', content: 'Conversation compacted' }))).toBe(undefined)
})

// 2026-12-08: the shape the desktop really hands the mod (seen in the log after a PIA reconnect).
test('an empty retry notice says the engine gave no details', async () => {
  expect(retryNote('{"type":"system","name":"api_error","content":[]}')).toBe('api_error (the engine passes no details here; see the transcript)')
})

// 0.3.0 (2026-12-10): a turn that ends with an error and no StopFailure still gets probed.
test('a turn that ends in error with no StopFailure starts probing after the grace', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  let probes = 0
  on('model.complete', () => {
    probes += 1
    return { value: { isAnswered: true, text: 'OK', model: 'haiku', usage: { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.complete', async () => ({ text: '' }) as never)
  await $.turn.complete({ reason: 'error', answer: '' } as never)
  await clock.advance(2_000)
  expect(probes).toBe(0)
  // grace (3 s) then the first probe delay (5 s): the first probe lands at 8 s
  await clock.advance(6_000)
  expect(probes).toBe(1)
})

// The grace window must not start probing for an auth failure that StopFailure classifies.
test('a turn error that StopFailure classifies as permanent starts no probing', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('classic.StopFailure', () => ({}))
  on('turn.complete', async () => ({ text: '' }) as never)
  let probes = 0
  on('model.complete', () => {
    probes += 1
    return { value: { isAnswered: true, text: 'OK', model: 'haiku', usage: { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
  })
  await $.turn.complete({ reason: 'error', answer: '' } as never)
  await $.classic.StopFailure({ error: 'authentication_failed' })
  await clock.advance(120_000)
  expect(probes).toBe(0)
})

// Probing stops after 30 minutes and says so.
test('probing stops at the 30-minute cap', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('classic.StopFailure', () => ({}))
  let probes = 0
  on('model.complete', () => {
    probes += 1
    return { value: { isAnswered: false, reason: 'api-error', status: 0, error: 'unknown', usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
  })
  await $.classic.StopFailure({ error: 'server_error' })
  await clock.advance(31 * 60_000)
  const atCap = probes
  await clock.advance(10 * 60_000)
  expect(probes).toBe(atCap)
  expect(atCap).toBeLessThanOrEqual(65)
})

// 1.0.0 (2026-12-13): the two paths that had no test.
const okReply = { value: { isAnswered: true, text: 'OK', model: 'haiku', usage: { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }

test('after 3 resumes that fail again within 3 minutes it gives up and says so', async ($, on) => {
  const clock = mock.clock(on, { now: 5_000_000 })
  on('ui.status', () => ({ value: undefined }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(String((e as { text?: unknown }).text ?? e))
    return { value: undefined }
  })
  on('classic.StopFailure', () => ({}))
  let probes = 0
  on('model.complete', () => {
    probes += 1
    return okReply
  })
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  for (let i = 0; i < 3; i += 1) {
    await $.classic.StopFailure({ error: 'unknown', error_details: 'Connection error.' })
    await clock.advance(5_000)
    expect(submitted.length).toBe(i + 1)
    await clock.advance(30_000)
  }
  await $.classic.StopFailure({ error: 'unknown', error_details: 'Connection error.' })
  await clock.advance(120_000)
  expect(submitted.length).toBe(3)
  expect(probes).toBe(3)
  expect(toasts.some(t => t.includes('gave up'))).toBe(true)
})

test('a resume prompt the engine refuses is reported, not retried forever', async ($, on) => {
  const clock = mock.clock(on, { now: 9_000_000 })
  on('ui.status', () => ({ value: undefined }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(String((e as { text?: unknown }).text ?? e))
    return { value: undefined }
  })
  on('classic.StopFailure', () => ({}))
  let probes = 0
  on('model.complete', () => {
    probes += 1
    return okReply
  })
  on('prompt.submit', () => {
    throw new Error('refused')
  })
  await $.classic.StopFailure({ error: 'overloaded' })
  await clock.advance(5_000)
  await clock.advance(120_000)
  expect(probes).toBe(1)
  expect(toasts.some(t => t.includes('could not resume'))).toBe(true)
})
