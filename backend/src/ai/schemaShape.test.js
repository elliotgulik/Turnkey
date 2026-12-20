import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Claude's structured outputs rejected `type: ['string','null'], enum: [..., null]`
// ("Enum value 'accepted' does not match"), which silently stopped inbound email
// processing from 17 to 21 Dec 2026. Nullable enums must use anyOf.
test('no nullable enum is written as a type array', () => {
  const src = readFileSync(new URL('./emailAssistant.js', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /type: \[[^\]]*'null'\][^}]*enum:/)
  assert.doesNotMatch(src, /enum: \[[^\]]*\bnull\]/)
})
