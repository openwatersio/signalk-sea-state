// Compares the analysis of each recorded fixture with the NOAA buoys that
// reported for the same window (see scripts/make-fixture.js).
//
// A buoy is miles away in different water, so agreement is loose: these
// tests catch a broken analysis, and the printed table is the real output
// for judging accuracy over many fixtures.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { analyze, chop, correctLeverArm } = require('../sea-state')
const { readLog, heaveSamples, attitudeSamples } = require('../scripts/n2k')

const DIR = path.join(__dirname, 'fixtures')
const HS_RATIO = [0.5, 2] // plugin Hs / buoy WVHT
const TP_DIFF = 4 // |plugin Tp − buoy DPD|, seconds
// Cerulean's Precision-9: forward starboard bilge, about 4 m aft of the bow
// and 2.5 m off the centreline (Brandon's estimate, not yet measured); the
// centre of motion is taken as mid-length, about 7.2 m aft of the bow.
const SENSOR = { forward: 3.2, starboard: 2.5 }

const fixtures = fs.existsSync(DIR)
  ? fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort()
  : []

for (const file of fixtures) {
  const name = file.replace(/\.json$/, '')
  test(`buoy comparison ${name}`, () => {
    const fixture = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'))
    const frames = readLog(path.join(DIR, `${name}.log.gz`))
    const heave = heaveSamples(frames)
    const r = analyze(heave)
    assert.ok(r, 'analysis produced a result')
    const attitude = attitudeSamples(frames)
    const c = analyze(correctLeverArm(heave, attitude, SENSOR))
    const ch = chop(attitude)

    const { boat } = fixture
    console.log(`${name}  boat ${boat.sogKnots} kt COG ${boat.cogTrue}°`)
    console.log(
      `  plugin  Hs ${r.significantHeight.toFixed(2)} m  Tp ${r.peakPeriod.toFixed(1)} s  ` +
        `Tz ${r.meanPeriod.toFixed(1)} s  Hmax ${r.maxHeight.toFixed(2)} m`
    )
    if (c)
      console.log(
        `  centred Hs ${c.significantHeight.toFixed(2)} m  Tp ${c.peakPeriod.toFixed(1)} s  ` +
          `Tz ${c.meanPeriod.toFixed(1)} s  Hmax ${c.maxHeight.toFixed(2)} m`
      )
    if (ch)
      console.log(
        `  chop    pitch ${((ch.pitch * 180) / Math.PI).toFixed(2)}°  roll ${((ch.roll * 180) / Math.PI).toFixed(2)}°`
      )
    for (const b of fixture.buoys)
      console.log(
        `  ${b.id} ${String(b.distanceNm).padStart(5)} NM  Hs ${b.WVHT} m  DPD ${b.DPD} s  APD ${b.APD} s  MWD ${b.MWD}°`
      )

    const nearest = fixture.buoys[0]
    if (!nearest) return
    const ratio = r.significantHeight / nearest.WVHT
    assert.ok(ratio >= HS_RATIO[0] && ratio <= HS_RATIO[1], `Hs ${r.significantHeight} vs buoy ${nearest.WVHT}`)
    if (nearest.DPD !== undefined)
      assert.ok(Math.abs(r.peakPeriod - nearest.DPD) <= TP_DIFF, `Tp ${r.peakPeriod} vs buoy DPD ${nearest.DPD}`)
  })
}
