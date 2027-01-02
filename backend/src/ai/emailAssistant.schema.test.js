import test from 'node:test'
import assert from 'node:assert/strict'
import { TRIAGE_SCHEMA } from './emailAssistant.js'

// The API rejects a schema with too many union-typed (nullable) parameters. Thirteen nullable answers did that
// for a week (26 Dec 2026 - 2 Jan 2027): no lead reply could be read. Keep the count low.
test('the reply-reading schema stays under the union-type limit', () => {
  const unions = (JSON.stringify(TRIAGE_SCHEMA).match(/"type":\[|"anyOf"/g) || []).length
  assert.ok(unions <= 12, `${unions} union-typed parameters`)
  assert.deepEqual(TRIAGE_SCHEMA.properties.reply.properties.answers.required, [])
})
