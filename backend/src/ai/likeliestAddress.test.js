import test from 'node:test'
import assert from 'node:assert/strict'
import { likeliestAddress } from './propertyAssessment.js'

test('of several matching addresses, the Auckland one nearest the centre is picked; none outside Auckland', () => {
  const c = (full, lat, lng) => ({ full, lat, lng })
  assert.equal(likeliestAddress([c('31 Rewi Street, Te Aroha', -37.5, 175.7), c('31 Rewi Street, Torbay, Auckland', -36.69, 174.75), c('31 Rewi Street, Ohakea, Bulls', -40.2, 175.4)]).full, '31 Rewi Street, Torbay, Auckland')
  assert.equal(likeliestAddress([c('7 A Street, Howick, Auckland', -36.9, 174.93), c('7 A Street, Grey Lynn, Auckland', -36.86, 174.73)]).full, '7 A Street, Grey Lynn, Auckland')
  assert.equal(likeliestAddress([c('51 McKenzie Road, Mangatāwhiri', -37.2, 175.1)]), null)
})
