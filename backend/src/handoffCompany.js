// A matching display name is not a customer identity. In particular, never
// adopt a remote company already linked to another local customer.
const text = value => String(value ?? '').trim()
const words = value => text(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const phone = value => text(value).replace(/\D/g, '').replace(/^64/, '0')
const conflict = message => Object.assign(new Error(message), { status: 409, publicMessage: message })

export function companyIdentityMatches(company, contacts, customer, address) {
  const records = [company, ...contacts]
  const email = text(customer.email).toLowerCase()
  const numbers = [phone(customer.phone), phone(customer.mobile)].filter(Boolean)
  const emails = records.map(r => text(r.email).toLowerCase()).filter(Boolean)
  const phones = records.flatMap(r => [phone(r.phone), phone(r.mobile)]).filter(Boolean)
  if ((email && emails.includes(email)) || numbers.some(n => phones.includes(n))) return true
  // Address evidence is insufficient when known contact details disagree.
  if ((email && emails.length) || (numbers.length && phones.length)) return false
  return !!words(address) && words(company.address) === words(address)
}

export async function resolveHandoffCompany({ name, address, customer, findByName, mappedCustomer, contactsFor }) {
  const base = text(name).slice(0, 100)
  const suffix = ` (${text(address) || 'TurnKey ' + customer.id.slice(-8)})`
  const distinct = base.slice(0, Math.max(1, 100 - suffix.length)) + suffix.slice(0, 99)
  for (const candidateName of [...new Set([base, distinct])]) {
    const rows = await findByName(candidateName)
    if (!rows.length) return { name: candidateName, uuid: null }
    const matches = []
    for (const row of rows) {
      const owner = await mappedCustomer(row.uuid)
      if (owner && owner !== customer.id) continue
      if (owner === customer.id || companyIdentityMatches(row, await contactsFor(row.uuid), customer, address)) matches.push(row)
    }
    if (matches.length > 1) throw conflict(`ServiceM8 has ${matches.length} matching clients named "${candidateName}". Review their contact details before retrying.`)
    if (matches.length === 1) return { name: matches[0].name, uuid: matches[0].uuid }
  }
  throw conflict('The ServiceM8 client name and property label belong to other customers. Review the client identity before retrying.')
}
