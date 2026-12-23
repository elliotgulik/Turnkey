import test from 'node:test'
import assert from 'node:assert/strict'
import { createAiProvider } from './aiProvider.js'

test('at the daily limit the paid AI reads as off, so callers take their fixed path; it comes back the next day', async () => {
  let t = Date.parse('2026-12-24T01:00:00Z')
  const ai = createAiProvider({ resolved: { mode: 'anthropic', compose: 'llm', reason: 'test' }, assistant: { compose: async () => ({ bodyText: 'x' }) }, maxCallsPerDay: 1, now: () => t })
  assert.equal(ai.enabled('compose'), true)
  await ai.compose({ kind: 'answer' })
  assert.equal(ai.enabled('compose'), false)
  assert.equal(ai.enabled('triage'), false)
  await assert.rejects(ai.compose({ kind: 'answer' }), (e) => e.code === 'AI_LIMIT')
  t += 36 * 3600000
  assert.equal(ai.enabled('compose'), true)
})
