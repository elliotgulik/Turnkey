import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// ai_activity_log.outcome has a check constraint (migration 20261213090000):
// a journey that writes any other value fails with 23514 and stalls the lead.
const ALLOWED = new Set(['info', 'success', 'skipped', 'escalated', 'failed'])
const dir = path.dirname(fileURLToPath(import.meta.url))

test('every literal activity-log outcome in the backend is one the database accepts', () => {
  const files = [...readdirSync(dir).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js')).map((f) => path.join(dir, f)), path.join(dir, '..', 'aiRoutes.js'), path.join(dir, '..', 'aiJourneyRoutes.js')]
  const bad = []
  for (const f of files) {
    const src = readFileSync(f, 'utf8')
    for (const m of src.matchAll(/outcome: *'([a-z_]+)'/g)) if (!ALLOWED.has(m[1])) bad.push(`${path.basename(f)}: ${m[1]}`)
    for (const m of src.matchAll(/activity\(j, [^,]+, '([a-z_]+)'/g)) if (!ALLOWED.has(m[1])) bad.push(`${path.basename(f)}: ${m[1]}`)
  }
  assert.deepEqual(bad, [])
})
