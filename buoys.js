// NOAA NDBC wave buoys near a position and what they reported.
//
// The station list (activestations.xml, ~40 KB gzipped) is cached for a day.
// Reports come from the station's standard meteorological file: the last 5
// days (data/5day2/<id>_5day.txt, ~9 KB gzipped) or 45 days
// (data/realtime2/<id>.txt, ~75 KB), cached per station for 30 minutes.
// NDBC stamps a wave report at the end of its record and posts it up to an
// hour or two later; the 5-day file lags the 45-day one by up to an hour.
//
// NDBC covers US waters and some partner networks (e.g. CDIP, IOOS).

const NDBC = 'https://www.ndbc.noaa.gov'
const DAY = 24 * 3600 * 1000
const REPORTS_TTL = 30 * 60 * 1000
const TIMEOUT = 30 * 1000
const EARTH_NM = 3440.065

// Great-circle distance in NM and initial bearing in ° true from a to b
function distance(a, b) {
  const r = Math.PI / 180
  const lat1 = a.latitude * r
  const lat2 = b.latitude * r
  const dlon = (b.longitude - a.longitude) * r
  const h = Math.sin((lat2 - lat1) / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dlon / 2) ** 2
  const y = Math.sin(dlon) * Math.cos(lat2)
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dlon)
  return { nm: 2 * EARTH_NM * Math.asin(Math.sqrt(h)), bearing: (Math.atan2(y, x) / r + 360) % 360 }
}

const unescape = (s) =>
  s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e])

// activestations.xml → [{ id, name, type, met, latitude, longitude }]
function parseStations(xml) {
  return [...xml.matchAll(/<station ([^>]*?)\/?>/g)]
    .map((m) => Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], unescape(a[2])])))
    .map(({ id, name, type, met, lat, lon }) => ({
      id,
      name,
      type,
      met,
      latitude: Number(lat),
      longitude: Number(lon)
    }))
    .filter((s) => s.id && Number.isFinite(s.latitude) && Number.isFinite(s.longitude))
}

// Standard meteorological file rows with wave data → [{ time, WVHT, DPD, APD, MWD }],
// time in seconds
function parseReports(txt) {
  const lines = txt.split('\n')
  if (!lines[0].startsWith('#')) return []
  const cols = lines[0].replace(/^#/, '').trim().split(/\s+/)
  const num = (v) => (v === 'MM' || v === undefined ? undefined : Number(v))
  return lines
    .slice(2)
    .map((l) => l.trim().split(/\s+/))
    .filter((r) => r.length === cols.length)
    .map((r) => {
      const c = Object.fromEntries(cols.map((k, i) => [k, r[i]]))
      return {
        time: Date.UTC(c.YY, c.MM - 1, c.DD, c.hh, c.mm) / 1000,
        WVHT: num(c.WVHT),
        DPD: num(c.DPD),
        APD: num(c.APD),
        MWD: num(c.MWD)
      }
    })
    .filter((r) => r.WVHT !== undefined)
}

// The report closest in time to t (seconds)
function closestReport(rows, t) {
  let best
  for (const r of rows) if (!best || Math.abs(r.time - t) < Math.abs(best.time - t)) best = r
  return best
}

// Fetches through a cache. fetch and now can be replaced for tests.
function createBuoys({ fetch = globalThis.fetch, now = Date.now } = {}) {
  const cache = new Map()
  // Stations whose reports have no wave data; forgotten with the station list
  let noWaves = new Set()

  // A listed station without a data file has nothing to report: 404 → undefined
  async function get(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) })
    if (res.status === 404) return undefined
    if (!res.ok) throw new Error(`${url}: ${res.status}`)
    return res.text()
  }

  // Repeated and concurrent calls share one request; failures aren't kept
  function cached(key, ttl, load) {
    const t = now()
    for (const [k, e] of cache) if (e.expires <= t) cache.delete(k)
    let e = cache.get(key)
    if (!e) {
      e = { expires: t + ttl, value: load() }
      cache.set(key, e)
      e.value.catch(() => cache.get(key) === e && cache.delete(key))
    }
    return e.value
  }

  const stations = () =>
    cached('stations', DAY, async () => {
      const xml = await get(`${NDBC}/activestations.xml`)
      if (!xml) throw new Error('NDBC station list not found')
      noWaves = new Set()
      return parseStations(xml)
    })

  // Stations with meteorological data within radiusNm, nearest first, with
  // nm and bearing from position
  async function stationsNear(position, radiusNm) {
    return (await stations())
      .filter((s) => s.met === 'y' && !noWaves.has(s.id))
      .map((s) => ({ ...s, ...distance(position, s) }))
      .filter((s) => s.nm <= radiusNm)
      .sort((a, b) => a.nm - b.nm)
  }

  // { days: 45 } reads the 45-day file, anything up to 5 the smaller one
  function reports(id, { days = 5 } = {}) {
    const url = days > 5 ? `${NDBC}/data/realtime2/${id}.txt` : `${NDBC}/data/5day2/${id}_5day.txt`
    return cached(url, REPORTS_TTL, async () => {
      const rows = parseReports((await get(url)) || '')
      if (!rows.length) noWaves.add(id)
      return rows
    })
  }

  // [{ station, rows }] for stations near position that report waves
  async function waveBuoysNear(position, radiusNm, opts) {
    const out = []
    for (const station of await stationsNear(position, radiusNm)) {
      const rows = await reports(station.id, opts)
      if (rows.length) out.push({ station, rows })
    }
    return out
  }

  return { stations, stationsNear, reports, waveBuoysNear }
}

module.exports = { distance, parseStations, parseReports, closestReport, createBuoys }
