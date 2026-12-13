// Small, dependency-free numerical helpers for the Duet ML models.

export const sum = (a) => a.reduce((s, x) => s + x, 0)
export const mean = (a) => (a.length ? sum(a) / a.length : NaN)

export function quantile(values, q) {
  const a = values.filter(Number.isFinite).slice().sort((x, y) => x - y)
  if (!a.length) return NaN
  const pos = (a.length - 1) * q
  const lo = Math.floor(pos), hi = Math.ceil(pos)
  return a[lo] + (a[hi] - a[lo]) * (pos - lo)
}
export const median = (a) => quantile(a, 0.5)

export function weightedQuantile(values, weights, q) {
  const pairs = values.map((v, i) => [v, weights[i]]).filter(([v, w]) => Number.isFinite(v) && w > 0).sort((a, b) => a[0] - b[0])
  if (!pairs.length) return NaN
  const total = sum(pairs.map((p) => p[1]))
  let acc = 0
  for (const [v, w] of pairs) { acc += w; if (acc >= q * total - 1e-12) return v }
  return pairs[pairs.length - 1][0]
}

export function mad(values) {
  const m = median(values)
  return median(values.map((v) => Math.abs(v - m)))
}

/** Solve A x = b by Gaussian elimination with partial pivoting. */
export function solve(A, b) {
  const n = A.length
  const M = A.map((row, i) => [...row, b[i]])
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r
    if (Math.abs(M[p][c]) < 1e-12) throw new Error('Singular system')
    ;[M[c], M[p]] = [M[p], M[c]]
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const f = M[r][c] / M[c][c]
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]
    }
  }
  return M.map((row, i) => row[n] / row[i])
}

/**
 * Weighted ridge regression. X rows exclude the intercept; the intercept is
 * not penalised. Returns { intercept, coef }.
 */
export function ridge(X, y, { lambda = 1, weights } = {}) {
  const n = X.length, p = X[0]?.length || 0
  const w = weights || X.map(() => 1)
  const d = p + 1
  const A = Array.from({ length: d }, () => new Array(d).fill(0))
  const b = new Array(d).fill(0)
  for (let i = 0; i < n; i++) {
    const row = [1, ...X[i]]
    for (let j = 0; j < d; j++) {
      b[j] += w[i] * row[j] * y[i]
      for (let k = 0; k < d; k++) A[j][k] += w[i] * row[j] * row[k]
    }
  }
  for (let j = 1; j < d; j++) A[j][j] += lambda
  const beta = solve(A, b)
  return { intercept: beta[0], coef: beta.slice(1) }
}

export function errorMetrics(actual, predicted) {
  const errs = actual.map((a, i) => predicted[i] - a)
  const abs = errs.map(Math.abs)
  const pct = actual.map((a, i) => (a > 0 ? Math.abs(predicted[i] - a) / a : NaN)).filter(Number.isFinite)
  return {
    n: actual.length,
    mae: round(mean(abs), 2),
    medianAe: round(median(abs), 2),
    mape: round(mean(pct) * 100, 1),
    bias: round(mean(errs), 2),
    rmse: round(Math.sqrt(mean(errs.map((e) => e * e))), 2),
  }
}

export const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null)

/** Wilson score interval for a binomial proportion. */
export function wilson(successes, n, z = 1.96) {
  if (!n) return { p: null, low: null, high: null }
  const p = successes / n
  const denom = 1 + (z * z) / n
  const centre = (p + (z * z) / (2 * n)) / denom
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom
  return { p, low: Math.max(0, centre - half), high: Math.min(1, centre + half) }
}

/** Chronological split: oldest (1 - holdoutFraction) for training. */
/**
 * Chronological split that keeps every record of one group (a property or
 * customer) on the same side. Repeat visits are near-duplicates, so a random or
 * plain time split lets the model "see" the holdout property during training
 * and overstates accuracy for new properties. Groups are ordered by their first
 * visit, so the holdout is still the most recent work.
 */
export function groupedChronologicalSplit(records, keyOf, holdoutFraction = 0.2, minHoldout = 3) {
  const sorted = records.slice().sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
  const groups = new Map()
  sorted.forEach((r, i) => { const k = keyOf(r) ?? `__solo_${i}`; (groups.get(k) || groups.set(k, []).get(k)).push(r) })
  const ordered = [...groups.values()] // insertion order = first visit order
  const want = Math.max(minHoldout, Math.round(sorted.length * holdoutFraction))
  const holdout = [], train = []
  let taken = 0
  for (let g = ordered.length - 1; g >= 0; g--) {
    if (taken < want) { holdout.unshift(...ordered[g]); taken += ordered[g].length } else train.unshift(...ordered[g])
  }
  if (train.length < 3) return { train: sorted, holdout: [], groups: groups.size }
  return { train, holdout, groups: groups.size }
}

export function chronologicalSplit(records, holdoutFraction = 0.2, minHoldout = 3) {
  const sorted = records.slice().sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
  const h = Math.max(minHoldout, Math.round(sorted.length * holdoutFraction))
  if (sorted.length - h < 3) return { train: sorted, holdout: [] }
  return { train: sorted.slice(0, sorted.length - h), holdout: sorted.slice(sorted.length - h) }
}
