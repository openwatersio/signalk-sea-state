// Buoy comparisons against canned NDBC data; no network.

const test = require('node:test')
const assert = require('node:assert')
const { distance, parseStations, parseReports, createBuoys } = require('../buoys')
const { remember, compare, pair, summarize, toCSV, parseJSONL } = require('../comparisons')

const STATIONS = `<?xml version="1.0" encoding="utf-8"?><stations created="2026-11-10T13:50:09UTC" count="4">
  <station id="41009" lat="28.508" lon="-80.185" elev="0" name="CANAVERAL 20 NM East of Cape Canaveral, FL" owner="NDBC" pgm="NDBC Meteorological/Ocean" type="buoy" met="y" currents="n" waterquality="n" dart="n"/>
  <station id="41114" lat="27.564" lon="-80.215" elev="0" name="Fort Pierce, FL (134)" owner="SCRIPPS" pgm="IOOS Partners" type="buoy" met="y" currents="n" waterquality="n" dart="n"/>
  <station id="TRDF1" lat="27.9" lon="-80.4" elev="2" name="Trident Pier &amp; Port, FL" owner="NOS" pgm="NOS/CO-OPS" type="fixed" met="y" currents="n" waterquality="n" dart="n"/>
  <station id="13001" lat="12" lon="-23" elev="0" name="NE Extension" owner="PIRATA" pgm="International Partners" type="buoy" met="n" currents="n" waterquality="n" dart="n"/>
</stations>
`

const HEADER = `#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP  DEWP  VIS PTDY  TIDE
#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC  degC  nmi  hPa    ft
`
const B41009 =
  HEADER +
  `2026 11 09 02 00 340  2.0  3.0    MM    MM    MM  MM 1020.5  24.6    MM  17.3   MM +1.1    MM
2026 11 09 01 50 350  2.0  3.0   1.5    11   8.1  62 1020.4  24.6    MM  17.4   MM   MM    MM
2026 11 09 01 20  10  3.0  4.0   1.4    11   8.0  60 1020.6  24.6    MM  17.4   MM   MM    MM
2026 11 09 00 50  10  3.0  4.0   1.3    10   7.9  61 1020.6  24.6    MM  17.4   MM   MM    MM
`
const B41114 =
  HEADER +
  `2026 11 09 01 26  MM   MM   MM   0.9    11   6.8  69     MM    MM  27.5    MM   MM   MM    MM
2026 11 09 00 56  MM   MM   MM   1.0    12   7.0  70     MM    MM  27.5    MM   MM   MM    MM
`
const TRDF1 =
  HEADER +
  `2026 11 09 01 30 100  5.0  6.0    MM    MM    MM  MM 1019.0  24.0  26.0    MM   MM   MM    MM
`

const T = Date.parse('2026-11-09T01:26:00Z') / 1000
const BOAT = { latitude: 27.955251, longitude: -80.298452 }
const station = (id, latitude, longitude, name = id) => ({ id, name, latitude, longitude })
const result = (time, extra) => ({
  time,
  Hs: 1.234,
  Tp: 10.04,
  Tz: 7.66,
  Hmax: 2.1,
  chopPitch: 0.01,
  chopRoll: 0.02,
  position: BOAT,
  sog: 1.6,
  cog: -0.2,
  ...extra
})

test('distance and bearing', () => {
  // One degree of latitude is 60 NM
  const d = distance({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 })
  assert.ok(Math.abs(d.nm - 60) < 0.1, `${d.nm} NM`)
  assert.ok(Math.abs(d.bearing) < 1e-9)
  const e = distance(BOAT, { latitude: 27.564, longitude: -80.215 })
  assert.ok(Math.abs(e.nm - 23.9) < 0.2, `${e.nm} NM`)
  assert.ok(Math.abs(e.bearing - 169) < 1, `${e.bearing}°`)
})

test('parses the station list', () => {
  const s = parseStations(STATIONS)
  assert.strictEqual(s.length, 4)
  assert.deepStrictEqual(s[1], {
    id: '41114',
    name: 'Fort Pierce, FL (134)',
    type: 'buoy',
    met: 'y',
    latitude: 27.564,
    longitude: -80.215
  })
  assert.strictEqual(s[2].name, 'Trident Pier & Port, FL')
})

test('parses wave rows from a report file', () => {
  const rows = parseReports(B41009)
  assert.strictEqual(rows.length, 3)
  assert.deepStrictEqual(rows[0], {
    time: Date.parse('2026-11-09T01:50Z') / 1000,
    WVHT: 1.5,
    DPD: 11,
    APD: 8.1,
    MWD: 62
  })
  assert.deepStrictEqual(parseReports(TRDF1), [])
  assert.deepStrictEqual(parseReports(''), [])
})

test('keeps the latest result per half hour', () => {
  let results = []
  for (const t of [T - 1800, T - 60, T, T + 240]) results = remember(results, result(t))
  // T − 60 and T + 240 straddle 01:30
  assert.deepStrictEqual(
    results.map((r) => r.time),
    [T - 1800, T, T + 240]
  )
  results = remember(results, result(T + 60))
  assert.deepStrictEqual(
    results.map((r) => r.time),
    [T - 1800, T + 240, T + 60]
  )
})

test('pairs a result with each buoy report within 20 minutes', () => {
  const buoys = [
    { station: station('41114', 27.564, -80.215, 'Fort Pierce, FL (134)'), rows: parseReports(B41114) },
    { station: station('41009', 28.508, -80.185), rows: parseReports(B41009) },
    // last report an hour before: too far off in time, and nothing newer yet
    { station: station('41113', 28.4, -80.533), rows: [{ time: T - 3600, WVHT: 0.7, DPD: 11 }] }
  ]
  const { comparison: c, waiting } = compare(result(T), buoys, { forward: 2.7, starboard: 2.5 })
  assert.strictEqual(waiting, 1)
  assert.deepStrictEqual(c.plugin, { Hs: 1.23, Tp: 10, Tz: 7.7, Hmax: 2.1, chopPitch: 0.57, chopRoll: 1.15 })
  assert.deepStrictEqual(c.boat, { latitude: 27.96, longitude: -80.3, sogKnots: 3.1, cogTrue: 349 })
  assert.deepStrictEqual(c.sensor, { forward: 2.7, starboard: 2.5 })
  assert.deepStrictEqual(
    c.buoys.map((b) => [b.id, b.time, b.WVHT, b.DPD]),
    [
      ['41114', '2026-11-09T01:26:00.000Z', 0.9, 11],
      ['41009', '2026-11-09T01:20:00.000Z', 1.4, 11]
    ]
  )
  assert.strictEqual(c.buoys[0].name, 'Fort Pierce, FL (134)')
  assert.strictEqual(c.buoys[0].distanceNm, 23.9)
  assert.strictEqual(c.time, '2026-11-09T01:26:00.000Z')

  assert.deepStrictEqual(compare(result(T + 7200), buoys), { waiting: 3 })
})

test('pair waits for buoys, settles at 2 h and gives up at 3 h', async () => {
  const near = [
    { station: station('41114', 27.564, -80.215), rows: parseReports(B41114) },
    { station: station('41113', 28.4, -80.533), rows: [{ time: T - 600, WVHT: 0.7, DPD: 11 }] }
  ]
  const lookup = async (p) => (p.latitude > 0 ? near : [])
  const fresh = result(T)
  const nowhere = result(T - 1800, { position: { latitude: -30, longitude: 0 } })
  const stale = result(T - 3 * 3600)

  // 30 min: too early to look
  let r = await pair([fresh], T + 1800, lookup)
  assert.deepStrictEqual(r, { keep: [fresh], comparisons: [] })
  // 1 h: 41113 may still post a closer report, so wait; no buoys near
  // `nowhere`, and `stale` is past 3 h
  r = await pair([stale, nowhere, fresh], T + 3600, lookup)
  assert.deepStrictEqual(r, { keep: [fresh], comparisons: [] })
  // 2 h: store what has come in
  r = await pair([fresh], T + 7200, lookup)
  assert.strictEqual(r.keep.length, 0)
  assert.deepStrictEqual(
    r.comparisons[0].buoys.map((b) => b.id),
    ['41114', '41113']
  )
})

test('lookup errors reach the caller', async () => {
  await assert.rejects(
    pair([result(T)], T + 3600, async () => {
      throw new Error('offline')
    }),
    /offline/
  )
})

const comparisons = [
  {
    time: '2026-11-09T01:26:00.000Z',
    plugin: { Hs: 1.2, Tp: 10 },
    buoys: [
      { id: 'a', WVHT: 1.0, DPD: 11 },
      { id: 'b', WVHT: 1.4, DPD: 12 }
    ]
  },
  { time: '2026-11-09T01:56:00.000Z', plugin: { Hs: 1.0, Tp: 9 }, buoys: [{ id: 'a', WVHT: 0.5, DPD: 8 }] },
  { time: '2026-11-09T02:26:00.000Z', plugin: { Hs: 0.9, Tp: 9 }, buoys: [{ id: 'b', WVHT: 1.0, DPD: 10 }] }
]

test('summary uses the median of the buoys in range', () => {
  const s = summarize(comparisons)
  // ratios 1.2/1.2, 1.0/0.5, 0.9/1.0 → 1, 2, 0.9; Tp − DPD −1.5, 1, −1
  assert.strictEqual(s.count, 3)
  assert.strictEqual(s.hsRatio, 1)
  assert.strictEqual(s.tpDiff, -1)
  assert.deepStrictEqual(s.buoys, { a: { name: undefined, count: 2 }, b: { name: undefined, count: 2 } })
  assert.deepStrictEqual(summarize([]), { count: 0, hsRatio: undefined, tpDiff: undefined, buoys: {} })
})

test('CSV has one row per comparison and buoy, quoting names', () => {
  const buoys = [{ station: station('41114', 27.564, -80.215, 'Fort Pierce, FL (134)'), rows: parseReports(B41114) }]
  const { comparison } = compare(result(T, { cog: undefined }), buoys)
  const lines = toCSV([comparison, comparison]).trim().split('\n')
  assert.strictEqual(lines.length, 3)
  assert.match(lines[0], /^time,Hs,Tp,Tz,Hmax,chopPitch,chopRoll,latitude,longitude,sogKnots,cogTrue,/)
  assert.strictEqual(
    lines[1],
    '2026-11-09T01:26:00.000Z,1.23,10,7.7,2.1,0.57,1.15,27.96,-80.3,3.1,,0,0,' +
      '41114,"Fort Pierce, FL (134)",23.9,169,2026-11-09T01:26:00.000Z,0.9,11,6.8,69'
  )
})

test('JSONL skips a half-written line', () => {
  const text = comparisons.map((c) => JSON.stringify(c)).join('\n') + '\n{"time":"2026'
  assert.strictEqual(parseJSONL(text).length, 3)
})

test('buoy lookups are cached and skip stations without waves', async () => {
  const files = {
    'https://www.ndbc.noaa.gov/activestations.xml': STATIONS,
    'https://www.ndbc.noaa.gov/data/5day2/41009_5day.txt': B41009,
    'https://www.ndbc.noaa.gov/data/5day2/41114_5day.txt': B41114,
    'https://www.ndbc.noaa.gov/data/5day2/TRDF1_5day.txt': TRDF1
  }
  const requests = []
  let clock = 0
  let fail = false
  const buoys = createBuoys({
    now: () => clock,
    fetch: async (url) => {
      requests.push(url)
      if (fail) throw new Error('offline')
      const body = files[url]
      return { ok: Boolean(body), status: body ? 200 : 404, text: async () => body }
    }
  })
  const ids = async () => (await buoys.waveBuoysNear(BOAT, 40)).map((b) => b.station.id)

  assert.deepStrictEqual(await ids(), ['41114', '41009'])
  assert.strictEqual(requests.length, 4)
  await ids()
  assert.strictEqual(requests.length, 4, 'cached')

  // 31 minutes on: reports are fetched again, but not the station list or
  // TRDF1, which had no wave data
  clock = 31 * 60 * 1000
  await ids()
  assert.deepStrictEqual(
    requests.slice(4).map((u) => u.split('/').pop()),
    ['41114_5day.txt', '41009_5day.txt']
  )

  // A failed request isn't cached
  clock = 62 * 60 * 1000
  fail = true
  await assert.rejects(ids(), /offline/)
  fail = false
  assert.deepStrictEqual(await ids(), ['41114', '41009'])

  // 45-day file, and a 404 counts as no data
  files['https://www.ndbc.noaa.gov/data/realtime2/41114.txt'] = B41114
  const old = await buoys.waveBuoysNear(BOAT, 40, { days: 45 })
  assert.deepStrictEqual(
    old.map((b) => b.station.id),
    ['41114']
  )
})
