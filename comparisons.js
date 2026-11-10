// Pairs the plugin's results with NOAA NDBC wave buoy reports for the same
// half hour, and summarises how they compare (see buoys.js for the data).
//
// A buoy is miles away in different water, so one comparison says little;
// the median over many, against the median of the buoys in range, is the
// useful number.
//
// A remembered result is { time (s), Hs, Tp, Tz, Hmax (m, s), chopPitch,
// chopRoll (rad), position, sog (m/s), cog (rad) }. Stored comparisons use
// buoy units: metres, seconds, degrees, plus knots for speed.

const { distance, closestReport } = require('./buoys')

const HALF_HOUR = 1800
const MAX_DIFF = 20 * 60 // seconds between a result and the buoy report paired with it
// Buoys publish late: look for reports once a result is an hour old, stop
// waiting for slow buoys at two hours, give up at three.
const MIN_AGE = 3600
const SETTLE_AGE = 2 * 3600
const MAX_AGE = 3 * 3600

const median = (xs) => {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b)
  if (!s.length) return undefined
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const round = (x, places) => (Number.isFinite(x) ? Math.round(x * 10 ** places) / 10 ** places : undefined)
const deg = (rad, places = 0) => round(((((rad * 180) / Math.PI) % 360) + 360) % 360, places)

// NDBC reports about every 30 minutes, so keep only the latest result per
// half hour
function remember(results, result) {
  const slot = Math.floor(result.time / HALF_HOUR)
  return [...results.filter((r) => Math.floor(r.time / HALF_HOUR) !== slot), result]
}

// Pairs a result with each buoy's report closest in time (within 20 min).
// waiting counts buoys with nothing yet at or after the result's time: a
// closer report may still be posted.
function compare(result, buoys, sensor = {}) {
  let waiting = 0
  const reports = []
  for (const { station, rows } of buoys) {
    if (!rows.some((r) => r.time >= result.time)) waiting++
    const r = closestReport(rows, result.time)
    if (!r || Math.abs(r.time - result.time) > MAX_DIFF) continue
    const d = distance(result.position, station)
    reports.push({
      id: station.id,
      name: station.name,
      distanceNm: round(d.nm, 1),
      bearing: Math.round(d.bearing),
      time: new Date(r.time * 1000).toISOString(),
      WVHT: r.WVHT,
      DPD: r.DPD,
      APD: r.APD,
      MWD: r.MWD
    })
  }
  if (!reports.length) return { waiting }
  reports.sort((a, b) => a.distanceNm - b.distanceNm)
  const comparison = {
    time: new Date(result.time * 1000).toISOString(),
    plugin: {
      Hs: round(result.Hs, 2),
      Tp: round(result.Tp, 1),
      Tz: round(result.Tz, 1),
      Hmax: round(result.Hmax, 2),
      chopPitch: deg(result.chopPitch, 2),
      chopRoll: deg(result.chopRoll, 2)
    },
    boat: {
      latitude: round(result.position.latitude, 2),
      longitude: round(result.position.longitude, 2),
      sogKnots: round(result.sog * 1.94384, 1),
      cogTrue: deg(result.cog)
    },
    sensor: { forward: sensor.forward || 0, starboard: sensor.starboard || 0 },
    buoys: reports
  }
  return { comparison, waiting }
}

// Pairs remembered results 1–3 h old with the wave buoys near where each was
// taken. waveBuoysNear(position) resolves to [{ station, rows }]. Returns the
// comparisons to store and the results to keep for a later try; results with
// no buoys in range or older than 3 h are dropped.
async function pair(results, now, waveBuoysNear, sensor) {
  const keep = []
  const comparisons = []
  for (const result of results) {
    const age = now - result.time
    if (age > MAX_AGE) continue
    if (age < MIN_AGE) {
      keep.push(result)
      continue
    }
    const buoys = await waveBuoysNear(result.position)
    if (!buoys.length) continue
    const { comparison, waiting } = compare(result, buoys, sensor)
    if (comparison && (!waiting || age >= SETTLE_AGE)) comparisons.push(comparison)
    else keep.push(result)
  }
  return { keep, comparisons }
}

// Median of plugin Hs / median buoy WVHT and of plugin Tp − median buoy DPD
function summarize(comparisons) {
  const ratios = []
  const diffs = []
  const buoys = {}
  for (const c of comparisons) {
    const hs = median(c.buoys.map((b) => b.WVHT))
    const dpd = median(c.buoys.map((b) => b.DPD))
    if (hs > 0) ratios.push(c.plugin.Hs / hs)
    if (dpd !== undefined) diffs.push(c.plugin.Tp - dpd)
    for (const b of c.buoys) buoys[b.id] = { name: b.name, count: (buoys[b.id]?.count || 0) + 1 }
  }
  return { count: comparisons.length, hsRatio: round(median(ratios), 2), tpDiff: round(median(diffs), 1), buoys }
}

const CSV_COLUMNS = [
  ['time', (c) => c.time],
  ['Hs', (c) => c.plugin.Hs],
  ['Tp', (c) => c.plugin.Tp],
  ['Tz', (c) => c.plugin.Tz],
  ['Hmax', (c) => c.plugin.Hmax],
  ['chopPitch', (c) => c.plugin.chopPitch],
  ['chopRoll', (c) => c.plugin.chopRoll],
  ['latitude', (c) => c.boat.latitude],
  ['longitude', (c) => c.boat.longitude],
  ['sogKnots', (c) => c.boat.sogKnots],
  ['cogTrue', (c) => c.boat.cogTrue],
  ['sensorForward', (c) => c.sensor.forward],
  ['sensorStarboard', (c) => c.sensor.starboard],
  ['buoy', (c, b) => b.id],
  ['buoyName', (c, b) => b.name],
  ['distanceNm', (c, b) => b.distanceNm],
  ['bearing', (c, b) => b.bearing],
  ['buoyTime', (c, b) => b.time],
  ['WVHT', (c, b) => b.WVHT],
  ['DPD', (c, b) => b.DPD],
  ['APD', (c, b) => b.APD],
  ['MWD', (c, b) => b.MWD]
]

const csvField = (v) => {
  const s = v === undefined || v === null ? '' : String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

// One row per comparison and buoy
function toCSV(comparisons) {
  const rows = comparisons.flatMap((c) => c.buoys.map((b) => CSV_COLUMNS.map(([, get]) => csvField(get(c, b)))))
  return [CSV_COLUMNS.map(([name]) => name), ...rows].map((r) => r.join(',')).join('\n') + '\n'
}

// comparisons.jsonl → array, skipping lines that don't parse (e.g. a
// half-written last line)
function parseJSONL(text) {
  return text.split('\n').flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line)] : []
    } catch {
      return []
    }
  })
}

module.exports = { remember, compare, pair, summarize, toCSV, parseJSONL }
