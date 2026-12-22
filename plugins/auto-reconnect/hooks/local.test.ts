import { expect, mock, test } from 'claude-code/testing'

import { delayFor, isTransient, pickHome, retryNote } from './register'

const usage = { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
const okReply = { value: { isAnswered: true as const, text: 'OK', model: 'haiku', usage } }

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

// The texts are the app's own, from 61 failed turns between 2026-12-07 and 2026-12-22.
const BLOCKED =
  "API Error: Request blocked before it reached Anthropic's API (HTTP 403) \u00b7 the network this request came from isn't allowed: usually an unsupported region, or a VPN, proxy or hosting network"

test('a network that is not allowed is retried whatever error word it comes with', async () => {
  expect(isTransient('invalid_request', undefined, BLOCKED)).toBe(true)
  expect(isTransient('authentication_failed', undefined, 'Failed to authenticate. API Error: 403 Forbidden')).toBe(true)
  expect(isTransient('unknown', undefined, 'API Error: Connection dropped (ECONNRESET)')).toBe(true)
  expect(isTransient('invalid_request', undefined, 'API Error: 400 prompt is too long')).toBe(false)
  expect(isTransient('authentication_failed', undefined, 'Invalid API key. Please run /login')).toBe(false)
  expect(isTransient('unknown', undefined, 'Prompt is too long')).toBe(false)
  expect(isTransient('rate_limit', undefined, "You've hit your session limit")).toBe(false)
})

test('probes back off to every 30 seconds and stay there', async () => {
  expect(delayFor(0)).toBe(5_000)
  expect(delayFor(1)).toBe(10_000)
  expect(delayFor(3)).toBe(30_000)
  expect(delayFor(50)).toBe(30_000)
  expect(delayFor(60, 31 * 60_000)).toBe(5 * 60_000) // after half an hour, every 5 minutes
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
    return okReply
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
    return okReply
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
    return okReply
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
    return okReply
  })
  await $.turn.complete({ reason: 'error', answer: '' } as never)
  await $.classic.StopFailure({ error: 'authentication_failed' })
  await clock.advance(120_000)
  expect(probes).toBe(0)
})
