/* Session-only read cache. No credentials or customer records are persisted. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.TK_RADAR_CACHE = factory()
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict'
  function create({ request, scope, now = Date.now, ttl = 30000, maxEntries = 80 }) {
    const entries = new Map()
    let identity, generation = 0
    function clear() {
      generation++
      for (const entry of entries.values()) entry.controller?.abort()
      entries.clear()
    }
    function sync() {
      const next = scope()
      if (next !== identity) { clear(); identity = next }
      return next
    }
    function read(path, { fresh = false } = {}) {
      const owner = sync(), stamp = generation
      const old = entries.get(path)
      if (old?.flight) return old.flight
      if (!fresh && old?.at != null && now() - old.at < ttl) return Promise.resolve(old.value)
      const controller = new AbortController()
      const entry = { ...old, controller }
      const flight = Promise.resolve().then(() => request(path, { signal: controller.signal })).then(value => {
        if (scope() !== owner || generation !== stamp) throw Error('Your account changed. Reopen Radar AI.')
        entry.value = value; entry.at = now()
        return value
      }).finally(() => {
        if (entries.get(path) === entry) {
          entry.flight = null; entry.controller = null
          if (entry.at == null) entries.delete(path)
        }
      })
      entry.flight = flight
      entries.set(path, entry)
      if (entries.size > maxEntries) {
        for (const [key, value] of entries) {
          if (key !== path && !value.flight) { entries.delete(key); break }
        }
      }
      return flight
    }
    return { read, clear, sync }
  }
  return { create }
})
