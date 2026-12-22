import { expect, test } from 'claude-code/testing'

import {
  buildInstructions,
  CORE_INSTRUCTIONS,
  expandPath,
  knownTokens,
  looksLikePath,
  modelSettingsWindow,
  MAX_CHARS,
  newestCheckpoint,
  noticeAt,
  readSettings,
  resolveWindow,
  switchedOff,
  trimState,
} from './logic'

// The pure parts.

test('core instructions name all seven parts, in the spec order, and both rules', () => {
  const parts = [
    'Goal as first asked',
    'Constraints and decisions',
    'Done and verified',
    'Started, not finished',
    'Waiting on the user',
    'Next steps',
    'Files to re-read',
  ]
  let at = -1
  for (const p of parts) {
    const i = CORE_INSTRUCTIONS.indexOf(p)
    expect(i).toBeGreaterThan(at)
    at = i
  }
  expect(CORE_INSTRUCTIONS).toMatch(/verbatim where it is short/)
  expect(CORE_INSTRUCTIONS).toMatch(/with the file paths and how each item was checked/)
  expect(CORE_INSTRUCTIONS).toMatch(/plan, handoff or state file/)
  expect(CORE_INSTRUCTIONS).toMatch(/quote the user's instructions rather than paraphrase them where they are short/)
  expect(CORE_INSTRUCTIONS).toMatch(/Never mark\s+anything done or verified that the conversation does not show was verified/)
})

test('trimState keeps the head and the newest checkpoint section whole', () => {
  const body = `# Ledger\nGoal: G\n\n## Checkpoint A\nold\n${'y'.repeat(5_000)}\n\n## Checkpoint B\nnewest\n\n## Notes\n${'z'.repeat(5_000)}`
  const out = trimState(body, 2_000)
  expect(out.length).toBeLessThanOrEqual(2_000)
  expect(out.startsWith('# Ledger\nGoal: G')).toBe(true)
  expect(out).toContain('## Checkpoint B\nnewest')
  expect(out).not.toContain('## Notes')
  const cp = newestCheckpoint(body)!
  expect(body.slice(cp.start, cp.end).trim()).toBe('## Checkpoint B\nnewest')
})

test('trimState with no checkpoint keeps head and tail; short text is untouched', () => {
  expect(trimState('short', 100)).toBe('short')
  const body = `HEAD${'m'.repeat(10_000)}TAIL`
  const out = trimState(body, 1_000)
  expect(out.length).toBeLessThanOrEqual(1_000)
  expect(out.startsWith('HEAD')).toBe(true)
  expect(out.endsWith('TAIL')).toBe(true)
})

test('buildInstructions: the state file is trimmed before the core, the total stays under the cap', () => {
  const r = buildInstructions({ statePath: 'C:/p.md', state: 'S'.repeat(50_000), extra: 'E'.repeat(50_000) })
  expect(r.text.length).toBeLessThanOrEqual(MAX_CHARS)
  expect(r.text.startsWith(CORE_INSTRUCTIONS)).toBe(true)
  const s = buildInstructions({ statePath: 'C:/p.md', state: 'S'.repeat(50_000) })
  expect(s.stateTrimmed).toBe(true)
  expect(s.text.length).toBeLessThanOrEqual(MAX_CHARS)
  expect(buildInstructions({ statePath: 'C:/p.md', state: null }).text).toBe(CORE_INSTRUCTIONS)
})

test('resolveWindow precedence and defaults', () => {
  expect(resolveWindow({ setting: 250_000, env: '300000', settings: 500_000, modelWindow: 1_000_000 })).toEqual({ window: 250_000, source: 'setting', point: 215_000 })
  expect(resolveWindow({ env: '300000', settings: 500_000, modelWindow: 1_000_000 })!.source).toBe('env')
  expect(resolveWindow({ env: 'junk', settings: 500_000, modelWindow: 1_000_000 })!.source).toBe('settings')
  expect(resolveWindow({ modelWindow: 1_000_000 })).toEqual({ window: 400_000, source: 'model-default', point: 365_000 })
  expect(resolveWindow({ modelWindow: 200_000 })).toEqual({ window: 200_000, source: 'model-limit', point: 165_000 })
  expect(resolveWindow({ setting: 900_000, modelWindow: 200_000 })!.window).toBe(200_000)
  expect(resolveWindow({})).toBeNull()
  expect(noticeAt(resolveWindow({ settings: 300_000, modelWindow: 1_000_000 })!, 50_000)).toBe(215_000)
})

test('resolveWindow: modelSettings for the session model outranks autoCompactWindow, "auto" included', () => {
  const ms = { 'claude-opus-5-5': { autoCompactWindow: 400_000 }, 'claude-haiku-5-5': { autoCompactWindow: 'auto' } }
  expect(resolveWindow({ settings: 300_000, modelSettings: ms, model: 'claude-opus-5-5', modelWindow: 1_000_000 })).toEqual({ window: 400_000, source: 'model-settings', point: 365_000 })
  expect(resolveWindow({ settings: 300_000, modelSettings: ms, model: 'claude-haiku-5-5', modelWindow: 1_000_000 })).toEqual({ window: 400_000, source: 'model-settings-auto', point: 365_000 })
  expect(resolveWindow({ settings: 300_000, modelSettings: ms, model: 'claude-haiku-5-5', modelWindow: 200_000 })!.window).toBe(200_000)
  expect(resolveWindow({ settings: 300_000, modelSettings: ms, model: 'claude-opus-5-5[1m]', modelWindow: 1_000_000 })!.source).toBe('model-settings')
  expect(resolveWindow({ settings: 300_000, modelSettings: ms, model: 'claude-sonnet-5-5', modelWindow: 1_000_000 })!.source).toBe('settings')
  expect(resolveWindow({ settings: 300_000, modelSettings: { opus: { effortLevel: 'medium' } }, model: 'claude-opus-5-5', modelWindow: 1_000_000 })!.window).toBe(300_000)
  expect(modelSettingsWindow({ m: { autoCompactWindow: 'junk' } }, 'm')).toBeNull()
})

test('resolveWindow: env and the plugin window setting still beat modelSettings', () => {
  const ms = { 'claude-opus-5-5': { autoCompactWindow: 500_000 } }
  expect(resolveWindow({ env: '200000', modelSettings: ms, model: 'claude-opus-5-5', modelWindow: 1_000_000 })!.source).toBe('env')
  expect(resolveWindow({ setting: 250_000, env: '200000', modelSettings: ms, model: 'claude-opus-5-5', modelWindow: 1_000_000 })!.source).toBe('setting')
})

test('settings, paths and the switch', () => {
  for (const v of [undefined, null, 0, -1, NaN, '300000']) expect(knownTokens(v)).toBeNull()
  expect(knownTokens(1)).toBe(1)
  expect(readSettings(undefined)).toEqual({ stateFile: '', extraInstructions: '', notice: false, noticeLead: 50_000, noticeText: '', window: 0 })
  expect(readSettings({ notice: true, noticeLead: -5, window: '300000' }).noticeLead).toBe(50_000)
  expect(readSettings({ window: '300000' }).window).toBe(300_000)
  expect(expandPath('{cwd}/a.md', 'C:\\w\\p\\', 'C:/h')).toBe('C:/w/p/a.md')
  expect(expandPath('~/a.md', '', 'C:\\h')).toBe('C:/h/a.md')
  expect(expandPath('{cwd}/a.md', '', 'C:/h')).toBe('')
  expect(looksLikePath('~/notes/keep.md')).toBe(true)
  expect(looksLikePath('Keep every DOI.')).toBe(false)
  expect(switchedOff('{"compaction-keeper": false}')).toBe(true)
  expect(switchedOff('{"compaction-keeper": true, "x": false}')).toBe(false)
})

test('the instructions given before this block count towards the 10,000 characters; the core is never cut', () => {
  const state = 'x'.repeat(20_000)
  const with3k = buildInstructions({ statePath: 'C:/p.md', state, reserved: 3_000 })
  expect(with3k.text.length).toBeLessThanOrEqual(MAX_CHARS - 3_000)
  expect(with3k.text.length).toBeGreaterThan(MAX_CHARS - 3_500)
  expect(with3k.stateTrimmed).toBe(true)
  expect(buildInstructions({ statePath: 'C:/p.md', state, reserved: 50_000 }).text).toBe(CORE_INSTRUCTIONS)
})
