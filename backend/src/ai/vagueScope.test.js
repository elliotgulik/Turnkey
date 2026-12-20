import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isVagueRequest, vagueScopeFromLead } from './leadIntake.js'
import { withScopeNote, scopeNoteText } from './sm8Messaging.js'

test('"full exterior clean" and the like are vague; named services are not', () => {
  for (const t of ['Full exterior clean please', 'Looking to get the whole exterior done', 'exterior cleaning', 'can you clean the whole property', 'general clean of the outside']) assert.equal(isVagueRequest(t), true, t)
  for (const t of ['House wash and gutters', 'roof treatment', 'exterior windows only', 'exterior clean of the windows']) assert.equal(isVagueRequest(t), false, t)
  assert.equal(vagueScopeFromLead({ services: [{ id: 'house', name: 'Full exterior clean' }] }), true)
  assert.equal(vagueScopeFromLead({ services: [{ id: 'house', name: 'House wash' }], notes: 'two storey' }), false)
})

test('the quote email says what the house wash alone is and lists what else we saw', () => {
  const body = 'Hi Sam,\n\nThank you for getting in touch. Please find your quote attached.\n\nCheers'
  const out = withScopeNote(body, { houseWash: 480, extras: ['roof treatment', 'gutter clean', 'driveway and paths'] })
  assert.match(out, /Just the house wash on its own is \$480, but as I wasn't 100% sure exactly what you're after, I've also included the roof treatment, gutter clean and driveway and paths I could see on your property\./)
  assert.equal(out.split('\n\n')[1].startsWith('Just the house wash'), true, 'right after the greeting')
  assert.equal(withScopeNote(body, null), body)
  assert.equal(scopeNoteText({ houseWash: 480, extras: [] }), null)
})
