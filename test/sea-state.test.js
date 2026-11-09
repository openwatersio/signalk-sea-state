const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { analyze, chop, correctLeverArm } = require('../sea-state')

test('chop measures 2–4 s pitch and roll and ignores swell', () => {
  // pitch: 1° at 3 s (chop) plus 4° at 10 s (swell); roll: 2° at 10 s only
  const d = Math.PI / 180
  const attitude = []
  for (let i = 0; i < 6000; i++) {
    const t = i / 10
    attitude.push({
      t,
      pitch: d * (Math.sin((2 * Math.PI * t) / 3) + 4 * Math.sin((2 * Math.PI * t) / 10)),
      roll: 2 * d * Math.sin((2 * Math.PI * t) / 10)
    })
  }
  const c = chop(attitude)
  // RMS of a 1° sine is 0.707°
  assert.ok(Math.abs(c.pitch / d - 0.707) < 0.05, `pitch ${c.pitch / d}°`)
  assert.ok(c.roll / d < 0.05, `roll ${c.roll / d}°`)
})

test('lever-arm correction removes motion from an off-centre sensor', () => {
  // 1 m amplitude 8 s wave at the centre; sensor 3 m forward, 3 m to
  // starboard; the boat rolls 10° at 5 s and pitches 5° at 7 s
  const heave = []
  const attitude = []
  for (let i = 0; i < 6000; i++) {
    const t = i / 10
    const roll = (10 * Math.PI) / 180 * Math.sin((2 * Math.PI * t) / 5)
    const pitch = (5 * Math.PI) / 180 * Math.sin((2 * Math.PI * t) / 7)
    attitude.push({ t: t + 0.03, pitch, roll })
    heave.push({ t, h: Math.sin((2 * Math.PI * t) / 8) + 3 * Math.sin(pitch) - 3 * Math.sin(roll) })
  }
  const raw = analyze(heave)
  const fixed = analyze(correctLeverArm(heave, attitude, { forward: 3, starboard: 3 }))
  assert.ok(raw.significantHeight > 3.1, `raw Hm0 ${raw.significantHeight}`)
  assert.ok(Math.abs(fixed.significantHeight - 2.83) < 0.1, `corrected Hm0 ${fixed.significantHeight}`)
  assert.ok(Math.abs(fixed.peakPeriod - 8) < 0.3, `Tp ${fixed.peakPeriod}`)
})

test('lever-arm correction is a no-op without offsets', () => {
  const heave = [{ t: 0, h: 1 }]
  assert.strictEqual(correctLeverArm(heave, []), heave)
})

test('sine wave with drift and jitter', () => {
  // 1 m amplitude (2 m crest-to-trough), 8 s period, plus a slow 90 s drift
  const samples = []
  for (let i = 0; i < 6000; i++) {
    const t = i / 10 + (Math.random() - 0.5) * 0.02
    samples.push({ t, h: Math.sin((2 * Math.PI * t) / 8) + 3 * Math.sin((2 * Math.PI * t) / 90) })
  }
  const r = analyze(samples)
  // Hm0 of a pure sine is 4·σ = 4/√2 ≈ 2.83
  assert.ok(Math.abs(r.significantHeight - 2.83) < 0.1, `Hm0 ${r.significantHeight}`)
  assert.ok(Math.abs(r.peakPeriod - 8) < 0.3, `Tp ${r.peakPeriod}`)
  assert.ok(Math.abs(r.meanPeriod - 8) < 0.3, `Tz ${r.meanPeriod}`)
  assert.ok(Math.abs(r.maxHeight - 2) < 0.1, `Hmax ${r.maxHeight}`)
})

test('uses only the newest stretch after a gap', () => {
  const samples = []
  for (let i = 0; i < 3000; i++) samples.push({ t: i / 10, h: 5 * Math.sin(i / 10) })
  for (let i = 0; i < 3000; i++) samples.push({ t: 1000 + i / 10, h: Math.sin((2 * Math.PI * i) / 100) })
  const r = analyze(samples)
  assert.ok(Math.abs(r.significantHeight - 2.83) < 0.1)
})

test('too little data returns undefined', () => {
  assert.equal(analyze([{ t: 0, h: 0 }, { t: 1, h: 1 }]), undefined)
})

test('recorded Precision-9 heave, 2026-11-08 off Sebastian FL', () => {
  // candump -t a lines for PGN 127252; heave is int16 × 0.01 m in bytes 1–2
  const samples = fs
    .readFileSync(path.join(__dirname, 'heave-2026-11-08.candump'), 'utf8')
    .split('\n')
    .filter((l) => l.includes('DF11412'))
    .map((l) => {
      const p = l.trim().split(/\s+/)
      const b = p.slice(4).map((x) => parseInt(x, 16))
      return { t: parseFloat(p[0].slice(1)), h: ((b[2] << 24) >> 16 | b[1]) * 0.01 }
    })
  const r = analyze(samples)
  console.log(r)
  // Python analysis of the same record: Hm0 1.10–1.18 m, Tp 10 s, Tz ~8 s;
  // Open-Meteo at the time: 1.12 m, 10.5 s
  assert.ok(r.significantHeight > 0.95 && r.significantHeight < 1.3)
  assert.ok(r.peakPeriod > 8.5 && r.peakPeriod < 11.5)
})
