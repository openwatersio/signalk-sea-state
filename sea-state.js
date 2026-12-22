// Wave statistics from a vessel heave time series.
//
// Heave from a motion sensor (e.g. a Precision-9) is vertical acceleration
// integrated twice, so it carries slow drift at periods of 30 s and longer.
// Everything here is restricted to a wave band (default 2–20 s) that keeps
// real sea and swell and drops that drift.
//
// Spectral estimates follow the usual buoy conventions:
//   Hm0 = 4·√m0            significant wave height
//   Tp  = 1/fp             peak period (fp from the S⁴-weighted centroid,
//                          which is stable on short records)
//   Tm02 = √(m0/m2)        mean zero-crossing period
// The record is also band-passed and split at zero up-crossings to give the
// largest individual wave (Hmax).
//
// All periods are encounter periods: on a moving boat they are Doppler
// shifted by speed and heading relative to the waves. Heights are not.

function fft(re, im) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      ;[re[i], re[j]] = [re[j], re[i]]
      ;[im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len
    const wr = Math.cos(ang)
    const wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) {
      let cr = 1
      let ci = 0
      for (let k = 0; k < len / 2; k++) {
        const a = i + k
        const b = a + len / 2
        const tr = re[b] * cr - im[b] * ci
        const ti = re[b] * ci + im[b] * cr
        re[b] = re[a] - tr
        im[b] = im[a] - ti
        re[a] += tr
        im[a] += ti
        const nr = cr * wr - ci * wi
        ci = cr * wi + ci * wr
        cr = nr
      }
    }
  }
}

const nextPow2 = (n) => 2 ** Math.ceil(Math.log2(n))

// Linear interpolation of irregular samples onto a uniform grid. Uses only
// the newest stretch with no gap longer than maxGap seconds.
function resample(samples, fs, maxGap) {
  let start = 0
  for (let i = samples.length - 1; i > 0; i--) {
    if (samples[i].t - samples[i - 1].t > maxGap) {
      start = i
      break
    }
  }
  const s = samples.slice(start)
  if (s.length < 2) return []
  const out = []
  const dt = 1 / fs
  let j = 0
  for (let t = s[0].t; t <= s[s.length - 1].t; t += dt) {
    while (s[j + 1].t < t) j++
    const a = s[j]
    const b = s[j + 1]
    const w = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t)
    out.push(a.h + w * (b.h - a.h))
  }
  return out
}

// One-sided power spectral density (m²/Hz) by Welch's method: Hann-windowed,
// linearly detrended segments with 50% overlap.
function welch(x, fs, nseg) {
  const w = Array.from({ length: nseg }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / nseg))
  const wss = w.reduce((s, v) => s + v * v, 0)
  const psd = new Float64Array(nseg / 2 + 1)
  let count = 0
  for (let start = 0; start + nseg <= x.length; start += nseg / 2) {
    const seg = x.slice(start, start + nseg)
    // least-squares line through the segment
    const mi = (nseg - 1) / 2
    let my = 0
    for (const v of seg) my += v
    my /= nseg
    let sxy = 0
    let sxx = 0
    for (let i = 0; i < nseg; i++) {
      sxy += (i - mi) * (seg[i] - my)
      sxx += (i - mi) ** 2
    }
    const slope = sxy / sxx
    const re = seg.map((v, i) => (v - my - slope * (i - mi)) * w[i])
    const im = new Array(nseg).fill(0)
    fft(re, im)
    for (let k = 0; k <= nseg / 2; k++) psd[k] += re[k] ** 2 + im[k] ** 2
    count++
  }
  const scale = 2 / (fs * wss * count)
  for (let k = 0; k <= nseg / 2; k++) psd[k] *= scale
  return { psd, df: fs / nseg }
}

// Zero-phase band-pass by FFT with cosine tapers at the band edges. The
// record is mirrored at both ends first so heave drift doesn't jump at the
// boundaries and ring into the wave band.
function bandpass(x, fs, fLow, fHigh) {
  const rev = [...x].reverse()
  const ext = [...rev, ...x, ...rev]
  const n = nextPow2(ext.length)
  const mean = x.reduce((s, v) => s + v, 0) / x.length
  const re = new Array(n).fill(0)
  const im = new Array(n).fill(0)
  for (let i = 0; i < ext.length; i++) re[i] = ext[i] - mean
  fft(re, im)
  const gain = (f) => {
    if (f < fLow * 0.7 || f > fHigh * 1.3) return 0
    if (f < fLow) return 0.5 - 0.5 * Math.cos((Math.PI * (f - fLow * 0.7)) / (fLow * 0.3))
    if (f > fHigh) return 0.5 + 0.5 * Math.cos((Math.PI * (f - fHigh)) / (fHigh * 0.3))
    return 1
  }
  for (let k = 0; k < n; k++) {
    const g = gain((Math.min(k, n - k) * fs) / n)
    re[k] *= g
    im[k] *= g
  }
  // inverse FFT via conjugation
  for (let k = 0; k < n; k++) im[k] = -im[k]
  fft(re, im)
  return re.slice(x.length, 2 * x.length).map((v) => v / n)
}

function zeroCrossingWaves(y, fs) {
  const waves = []
  let last = -1
  for (let i = 1; i < y.length; i++) {
    if (y[i - 1] < 0 && y[i] >= 0) {
      if (last >= 0) {
        let lo = Infinity
        let hi = -Infinity
        for (let k = last; k <= i; k++) {
          if (y[k] < lo) lo = y[k]
          if (y[k] > hi) hi = y[k]
        }
        waves.push({ height: hi - lo, period: (i - last) / fs })
      }
      last = i
    }
  }
  return waves
}

// samples: [{ t: seconds, h: metres }] in time order.
function analyze(samples, opts = {}) {
  const fs = opts.sampleRate ?? 10
  const fLow = 1 / (opts.maxPeriod ?? 20)
  const fHigh = 1 / (opts.minPeriod ?? 2)
  const segSeconds = opts.segmentSeconds ?? 50

  const x = resample(samples, fs, opts.maxGap ?? 2)
  const nseg = nextPow2(segSeconds * fs)
  if (x.length < nseg * 2) return undefined

  const { psd, df } = welch(x, fs, nseg)
  let m0 = 0
  let m2 = 0
  let s4 = 0
  let fs4 = 0
  for (let k = 0; k < psd.length; k++) {
    const f = k * df
    if (f < fLow || f > fHigh) continue
    m0 += psd[k] * df
    m2 += psd[k] * f * f * df
    const p4 = psd[k] ** 4
    s4 += p4
    fs4 += f * p4
  }
  if (!(m0 > 0)) return undefined

  // the filter rings at the record ends; skip one longest period at each end
  const edge = Math.round(fs / fLow)
  const waves = zeroCrossingWaves(bandpass(x, fs, fLow, fHigh).slice(edge, -edge), fs)
  const heights = waves.map((w) => w.height).sort((a, b) => b - a)
  const third = heights.slice(0, Math.max(1, Math.floor(heights.length / 3)))

  // How fast the heave really moves (over 1 s, above the 10 Hz noise) against
  // the vertical speed the waves in band account for, 2π·√m2. Real motion
  // gives about 1–1.5. A sensor whose heave has run away moves far faster
  // than its waves, and its spectrum piles up at the long-period edge.
  let v2 = 0
  for (let k = fs; k < x.length; k++) v2 += (x[k] - x[k - fs]) ** 2
  const motionSpeed = Math.sqrt(v2 / (x.length - fs))
  const motionRatio = motionSpeed / (2 * Math.PI * Math.sqrt(m2))

  return {
    significantHeight: 4 * Math.sqrt(m0),
    peakPeriod: s4 > 0 ? s4 / fs4 : undefined,
    meanPeriod: Math.sqrt(m0 / m2),
    maxHeight: heights[0],
    h13: third.length ? third.reduce((s, v) => s + v, 0) / third.length : undefined,
    waveCount: waves.length,
    duration: x.length / fs,
    motionSpeed,
    motionRatio
  }
}

// Short-period pitching and rolling: RMS angle in the 2–4 s band.
//
// Wave height misses short, steep chop. Its waves are small, but they make
// the boat hobby-horse and slam, which is what makes a passage miserable.
// The boat's own pitch and roll at 2–4 s measure that directly. In Cerulean's
// 1 Hz history this band separated a rough head-sea day (99th percentile
// pitch) from ordinary ones when wave height didn't.
//
// attitude: [{ t, pitch, roll }] in time order, radians. Returns RMS
// radians, or undefined with too little data.
function chop(attitude, opts = {}) {
  const fs = opts.sampleRate ?? 10
  const fLow = 1 / (opts.maxPeriod ?? 4)
  const fHigh = 1 / (opts.minPeriod ?? 2)
  const nseg = nextPow2((opts.segmentSeconds ?? 50) * fs)
  const rms = (key) => {
    const x = resample(attitude.map((a) => ({ t: a.t, h: a[key] })), fs, opts.maxGap ?? 2)
    if (x.length < nseg * 2) return undefined
    const { psd, df } = welch(x, fs, nseg)
    let m0 = 0
    for (let k = 0; k < psd.length; k++) {
      const f = k * df
      if (f >= fLow && f <= fHigh) m0 += psd[k] * df
    }
    return Math.sqrt(m0)
  }
  const pitch = rms('pitch')
  const roll = rms('roll')
  return pitch === undefined || roll === undefined ? undefined : { pitch, roll }
}

// Moves heave from the sensor to the boat's centre of motion.
//
// A sensor mounted away from the centre rises and falls as the boat pitches
// and rolls, on top of the wave motion. For a sensor `forward` metres ahead
// of and `starboard` metres to starboard of the centre, that extra rise is
//   forward·sin(pitch) − starboard·sin(roll)
// with heave positive up, pitch positive bow up and roll positive to
// starboard (the N2K and Signal K conventions). On swell much longer than
// the boat this is small; in short steep seas it can be a large part of the
// measured heave.
//
// attitude: [{ t, pitch, roll }] in time order. Heave samples with no
// attitude within maxGap seconds are dropped.
function correctLeverArm(heave, attitude, { forward = 0, starboard = 0, maxGap = 0.5 } = {}) {
  if (!forward && !starboard) return heave
  const out = []
  let j = 0
  for (const s of heave) {
    while (j + 1 < attitude.length && attitude[j + 1].t <= s.t) j++
    const a = attitude[j]
    const b = attitude[j + 1]
    let pitch
    let roll
    if (a && b && a.t <= s.t && b.t - a.t <= maxGap) {
      const w = b.t === a.t ? 0 : (s.t - a.t) / (b.t - a.t)
      pitch = a.pitch + w * (b.pitch - a.pitch)
      roll = a.roll + w * (b.roll - a.roll)
    } else {
      const near = [a, b].filter((x) => x && Math.abs(x.t - s.t) <= maxGap)
      if (!near.length) continue
      near.sort((x, y) => Math.abs(x.t - s.t) - Math.abs(y.t - s.t))
      ;({ pitch, roll } = near[0])
    }
    out.push({ t: s.t, h: s.h - forward * Math.sin(pitch) + starboard * Math.sin(roll) })
  }
  return out
}

// PGN 127252 carries heave as a signed 16-bit count of centimetres, so a
// heave past ±327.67 m wraps to the other end. Returns the offset to add to
// raw so the series stays continuous.
const HEAVE_SPAN = 655.36

function unwrap(prevRaw, raw, offset = 0) {
  if (prevRaw === undefined) return offset
  const d = raw - prevRaw
  if (d > HEAVE_SPAN / 2) return offset - HEAVE_SPAN
  if (d < -HEAVE_SPAN / 2) return offset + HEAVE_SPAN
  return offset
}

module.exports = { analyze, unwrap, chop, correctLeverArm, resample, welch, bandpass, fft }
