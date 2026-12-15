// Server-side weather check for booking suggestions. Reuses TurnKey's existing
// post-office-weather.js (Open-Meteo daily forecast, rain/wind/thunderstorm
// thresholds) instead of adding a second provider. Forecasts are planning
// guidance, never official warnings.
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const WX = require('../../../post-office-weather.js')

const FORECAST_DAYS = 16
const CACHE_MS = 3 * 3600000

/**
 * @param {{settings?:{rainThreshold?:number, windThreshold?:number}, fetchImpl?:typeof fetch, now?:()=>number}} [opts]
 * @returns {{forecast:(lat:number,lng:number)=>Promise<Array>, forDate:(lat:number,lng:number,date:string)=>Promise<{suitable:boolean, unknown?:boolean, reason?:string, risks:string[]}>}}
 */
export function createWeatherProvider({ settings = {}, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const cache = new Map()

  async function forecast(lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw Error('Valid coordinates are needed for a forecast.')
    // About 1 km precision: enough for a daily forecast, and avoids storing exact addresses as cache keys.
    const key = `${lat.toFixed(2)},${lng.toFixed(2)}`
    const hit = cache.get(key)
    if (hit && now() - hit.at < CACHE_MS) return hit.days
    const url = new URL('https://api.open-meteo.com/v1/forecast')
    url.search = new URLSearchParams({ latitude: lat.toFixed(2), longitude: lng.toFixed(2), daily: 'weather_code,temperature_2m_max,precipitation_probability_max,wind_speed_10m_max', timezone: 'Pacific/Auckland', forecast_days: String(FORECAST_DAYS) })
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(9000) })
    if (!res.ok) throw Error('Weather provider is unavailable.')
    const days = WX.decode(await res.json())
    cache.set(key, { at: now(), days })
    return days
  }

  async function forDate(lat, lng, date) {
    let days
    try { days = await forecast(lat, lng) } catch (e) {
      return { suitable: true, unknown: true, reason: `Weather not checked: ${e.message}`, risks: [] }
    }
    const day = days.find((d) => d.date === date)
    if (!day) return { suitable: true, unknown: true, reason: 'Beyond the 16-day forecast', risks: [] }
    const risks = WX.risks(day, settings)
    return risks.length ? { suitable: false, reason: risks.join(', '), risks, day } : { suitable: true, risks: [], day }
  }

  return { forecast, forDate }
}

/** Thresholds saved in the Post Office workspace's Weather planning settings, if any. */
export async function weatherSettingsFor(db, businessId) {
  try {
    const { data } = await db.from('post_office_workspaces').select('state').eq('business_id', businessId).maybeSingle()
    const w = data?.state?.weather || {}
    const out = {}
    if (Number.isFinite(Number(w.rainThreshold))) out.rainThreshold = Number(w.rainThreshold)
    if (Number.isFinite(Number(w.windThreshold))) out.windThreshold = Number(w.windThreshold)
    return out
  } catch { return {} }
}
