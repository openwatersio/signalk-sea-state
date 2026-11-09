// Minimal readers for the candump -L logs written by record.sh. Only the
// single-frame PGNs the recorder keeps are decoded.

const fs = require('node:fs')
const zlib = require('node:zlib')

const PGN = {
  heading: 127250,
  heave: 127252,
  attitude: 127257,
  position: 129025,
  cogSog: 129026
}

// "(1794185639.963907) can0 0DF11412#0038..." → { t, pgn, src, data }
function parseLine(line) {
  const m = /^\((\d+\.\d+)\) \S+ ([0-9A-F]{8})#([0-9A-F]*)/.exec(line)
  if (!m) return undefined
  const id = parseInt(m[2], 16)
  const pf = (id >> 16) & 0xff
  const pgn = ((id >> 8) & 0x3ff00) | (pf >= 240 ? (id >> 8) & 0xff : 0)
  return { t: parseFloat(m[1]), pgn, src: id & 0xff, data: Buffer.from(m[3], 'hex') }
}

// The current hour's log is still being written, so accept a truncated last
// gzip member and drop the partial line it ends on.
function gunzipPartial(buf) {
  return zlib.gunzipSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
}

function readLines(file) {
  let buf = fs.readFileSync(file)
  if (file.endsWith('.gz')) buf = gunzipPartial(buf)
  return buf.toString('utf8').split('\n')
}

function readLog(file) {
  return readLines(file).map(parseLine).filter(Boolean)
}

const NA16 = 0x7fff
const NAU16 = 0xffff

function decode(f) {
  const d = f.data
  if (d.length < 8) return undefined // partial last line of a live log
  switch (f.pgn) {
    case PGN.heave: {
      const v = d.readInt16LE(1)
      return v === NA16 ? undefined : { heave: v * 0.01 }
    }
    case PGN.attitude: {
      const pitch = d.readInt16LE(3)
      const roll = d.readInt16LE(5)
      return {
        pitch: pitch === NA16 ? undefined : pitch * 1e-4,
        roll: roll === NA16 ? undefined : roll * 1e-4
      }
    }
    case PGN.heading: {
      const v = d.readUInt16LE(1)
      return v === NAU16 ? undefined : { heading: v * 1e-4, reference: d[7] & 3 }
    }
    case PGN.position: {
      const lat = d.readInt32LE(0)
      const lon = d.readInt32LE(4)
      return lat === 0x7fffffff ? undefined : { latitude: lat * 1e-7, longitude: lon * 1e-7 }
    }
    case PGN.cogSog: {
      const cog = d.readUInt16LE(2)
      const sog = d.readUInt16LE(4)
      return {
        cog: cog === NAU16 ? undefined : cog * 1e-4,
        sog: sog === NAU16 ? undefined : sog * 0.01
      }
    }
  }
}

// Heave samples ready for analyze(): [{ t, h }]
function heaveSamples(frames, src) {
  return frames
    .filter((f) => f.pgn === PGN.heave && (src === undefined || f.src === src))
    .map((f) => ({ t: f.t, h: decode(f)?.heave }))
    .filter((s) => typeof s.h === 'number')
}

// Attitude samples for correctLeverArm(): [{ t, pitch, roll }]
function attitudeSamples(frames, src) {
  return frames
    .filter((f) => f.pgn === PGN.attitude && (src === undefined || f.src === src))
    .map((f) => ({ t: f.t, ...decode(f) }))
    .filter((s) => typeof s.pitch === 'number' && typeof s.roll === 'number')
}

module.exports = { PGN, parseLine, readLines, readLog, decode, heaveSamples, attitudeSamples }
