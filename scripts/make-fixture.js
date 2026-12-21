#!/usr/bin/env node
// Cuts a window of recorded heave/attitude out of the raw logs and saves it
// as a test fixture alongside the wave reports of nearby NOAA NDBC buoys for
// the same time.
//
//   node scripts/make-fixture.js [--time 2026-11-09T01:26Z] [--minutes 30]
//                                [--radius 40] [--dir ~/data/sea-state-raw]
//
// --time is the buoy report time to match (UTC). Without it, the most recent
// buoy report fully covered by the logs is used. NDBC/CDIP stamp a wave
// report at the end of its ~30 minute record, so the window ends at --time.
//
// Writes test/fixtures/<time>.log.gz (heave + attitude frames) and
// test/fixtures/<time>.json (window, boat position/motion, buoy reports).

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const { PGN, parseLine, readLines, decode, heaveSamples } = require('./n2k')
const { analyze } = require('../sea-state')
const { createBuoys, distance, closestReport } = require('../buoys')

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((a, i, all) => (a.startsWith('--') ? [[a.slice(2), all[i + 1]]] : []))
)
const DIR = args.dir || path.join(process.env.HOME, 'data/sea-state-raw')
const MINUTES = Number(args.minutes || 30)
const RADIUS_NM = Number(args.radius || 40)
const OUT = path.join(__dirname, '../test/fixtures')

function rawLines(start, end) {
  const lines = []
  for (let h = Math.floor(start / 3600) * 3600; h < end; h += 3600) {
    const iso = new Date(h * 1000).toISOString()
    const file = path.join(DIR, iso.slice(0, 10), `${iso.slice(0, 13).replace(/[-:]/g, '')}Z.log.gz`)
    if (!fs.existsSync(file)) continue
    for (const line of readLines(file)) {
      const f = parseLine(line)
      if (f && f.t >= start && f.t < end) lines.push({ line, f })
    }
  }
  return lines
}

const median = (xs) => {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)] : undefined
}
const circularMean = (xs) => {
  const v = xs.filter(Number.isFinite)
  if (!v.length) return undefined
  const a = Math.atan2(v.reduce((s, x) => s + Math.sin(x), 0), v.reduce((s, x) => s + Math.cos(x), 0))
  return (a + 2 * Math.PI) % (2 * Math.PI)
}
const deg = (r) => (r === undefined ? undefined : Math.round((r * 180) / Math.PI))

async function main() {
  // Boat position from the most recent minute of logs, to find buoys
  const now = Date.now() / 1000
  const recent = rawLines(args.time ? Date.parse(args.time) / 1000 - 600 : now - 600, args.time ? Date.parse(args.time) / 1000 + 60 : now)
  const pos = recent.filter(({ f }) => f.pgn === PGN.position).map(({ f }) => decode(f)).filter(Boolean)
  if (!pos.length) throw new Error('no position in logs near that time')
  const here = { latitude: median(pos.map((p) => p.latitude)), longitude: median(pos.map((p) => p.longitude)) }

  // The 45-day files, so --time can reach back past the last 5 days
  const buoys = await createBuoys().waveBuoysNear(here, RADIUS_NM, { days: 45 })
  if (!buoys.length) throw new Error(`no wave-reporting buoys within ${RADIUS_NM} NM`)

  // Pick the report time: given, or the latest one whose window the logs cover
  let end = args.time ? Date.parse(args.time) / 1000 : undefined
  if (!end) {
    const times = [...new Set(buoys.flatMap((b) => b.rows.map((r) => r.time)))].sort((a, b) => b - a)
    end = times.find((t) => {
      const h = heaveSamples(rawLines(t - MINUTES * 60, t).map(({ f }) => f))
      return h.length && h[0].t - (t - MINUTES * 60) < 30 && t - h[h.length - 1].t < 30
    })
    if (!end) throw new Error('logs do not cover a full window before any buoy report yet')
  }
  const start = end - MINUTES * 60

  const lines = rawLines(start, end)
  const frames = lines.map(({ f }) => f)
  const heave = heaveSamples(frames)
  const covered = heave.length ? heave[heave.length - 1].t - heave[0].t : 0
  if (covered < MINUTES * 60 - 60) throw new Error(`only ${Math.round(covered / 60)} min of heave in the window`)

  const decoded = (pgn) => frames.filter((f) => f.pgn === pgn).map(decode).filter(Boolean)
  const p = decoded(PGN.position)
  const m = decoded(PGN.cogSog)
  const hd = decoded(PGN.heading)
  const boat = {
    latitude: median(p.map((x) => x.latitude)),
    longitude: median(p.map((x) => x.longitude)),
    sogKnots: Math.round(median(m.map((x) => x.sog)) * 1.94384 * 10) / 10,
    cogTrue: deg(circularMean(m.map((x) => x.cog))),
    headingMagnetic: deg(circularMean(hd.map((x) => x.heading)))
  }

  const reports = buoys
    .map(({ station, rows }) => {
      const r = closestReport(rows, end)
      if (Math.abs(r.time - end) > 20 * 60) return undefined
      const d = distance(boat, station)
      return {
        id: station.id,
        name: station.name,
        distanceNm: Math.round(d.nm * 10) / 10,
        bearing: Math.round(d.bearing),
        time: new Date(r.time * 1000).toISOString(),
        WVHT: r.WVHT,
        DPD: r.DPD,
        APD: r.APD,
        MWD: r.MWD
      }
    })
    .filter(Boolean)

  const name = new Date(end * 1000).toISOString().slice(0, 16).replace(/[-:]/g, '') + 'Z'
  const keep = lines.filter(({ f }) => f.pgn === PGN.heave || f.pgn === PGN.attitude).map(({ line }) => line)
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, `${name}.log.gz`), zlib.gzipSync(keep.join('\n') + '\n'))
  const fixture = {
    window: { start: new Date(start * 1000).toISOString(), end: new Date(end * 1000).toISOString() },
    boat,
    buoys: reports
  }
  fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(fixture, null, 2) + '\n')

  const r = analyze(heave)
  console.log(`${name}: boat ${boat.latitude.toFixed(3)}, ${boat.longitude.toFixed(3)} at ${boat.sogKnots} kt`)
  console.log(`  plugin  Hs ${r.significantHeight.toFixed(2)} m  Tp ${r.peakPeriod.toFixed(1)} s  Tz ${r.meanPeriod.toFixed(1)} s`)
  for (const b of reports)
    console.log(`  ${b.id} (${b.distanceNm} NM ${b.bearing}°)  Hs ${b.WVHT} m  DPD ${b.DPD} s  APD ${b.APD} s  MWD ${b.MWD}°`)
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
