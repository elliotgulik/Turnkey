import test from 'node:test'
import assert from 'node:assert/strict'
import { companyIdentityMatches, resolveHandoffCompany } from './handoffCompany.js'

const customer = { id: 'customer-new', name: 'Andy', email: 'new@example.test', phone: '+64211234567' }
const address = '84 Benson Road'
const resolve = (extra = {}) => resolveHandoffCompany({ name: customer.name, address, customer,
  findByName: async () => [], mappedCustomer: async () => null, contactsFor: async () => [], ...extra })

test('a same-name client mapped to someone else is never adopted or modified', async () => {
  const result = await resolve({ findByName: async name => name === 'Andy' ? [{uuid:'remote-old',name:'Andy',address}] : [],
    mappedCustomer: async () => 'customer-other', contactsFor: async () => { throw Error('do not inspect another mapped client') } })
  assert.deepEqual(result, { name: 'Andy (84 Benson Road)', uuid: null })
})
test('an unclaimed existing client needs corroborating contact or address evidence', async () => {
  const result = await resolve({ findByName: async name => name === 'Andy' ? [{uuid:'existing',name:'Andy',address}] : [] })
  assert.equal(result.uuid,'existing')
  const unknown = await resolve({ findByName: async name => name === 'Andy' ? [{uuid:'unknown',name:'Andy'}] : [] })
  assert.equal(unknown.uuid,null)
  assert.equal(unknown.name,'Andy (84 Benson Road)')
})
test('known conflicting contacts prevent address-only matching; NZ phone variants match', () => {
  assert.equal(companyIdentityMatches({address},[{email:'other@example.test',phone:'021999999'}],customer,address),false)
  assert.equal(companyIdentityMatches({},[{phone:'0211234567'}],customer,address),true)
  assert.equal(companyIdentityMatches({},[{email:'NEW@example.test'}],customer,address),true)
})
test('ambiguous identity matches require review instead of choosing a random client', async () => {
  await assert.rejects(resolve({findByName:async()=>[{uuid:'a',name:'Andy',address},{uuid:'b',name:'Andy',address}]}),/2 matching clients/)
})
test('a distinct display label remains stable across retries and is bounded', async () => {
  const first = await resolve({findByName:async name=>name==='Andy'?[{uuid:'other',name:'Andy'}]:[]})
  const second = await resolve({findByName:async name=>name==='Andy'?[{uuid:'other',name:'Andy'}]:[{uuid:'ours',name:first.name,address}],mappedCustomer:async uuid=>uuid==='ours'?customer.id:'different'})
  assert.equal(second.uuid,'ours')
  assert.equal(second.name,first.name)
  const long = await resolve({name:'A'.repeat(150),address:'B'.repeat(200),findByName:async name=>name==='A'.repeat(100)?[{uuid:'other'}]:[]})
  assert.ok(long.name.length<=100)
})
