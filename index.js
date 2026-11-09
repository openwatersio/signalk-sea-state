// Publishes wave height and period computed from the vessel's heave.
//
// Heave is read from NMEA 2000 PGN 127252 on the server's raw N2K stream
// (N2KAnalyzerOut), because @signalk/n2k-signalk does not map that PGN to
// environment.heave yet. Samples are kept for a rolling window and analysed
// every update interval; see sea-state.js for the method. Attitude (PGN
// 127257) from the same sensor gives the short-period pitch and roll
// ("chop"), and, if the sensor is off the boat's centre, is used to take out
// the motion its position adds to heave.

const { analyze, chop, correctLeverArm } = require('./sea-state')

// Display categories: without one the server falls back to the SI unit's
// default, which shows heights in nautical miles and periods in hours.
// 'base' keeps periods in plain seconds.
const PATHS = {
  significantHeight: {
    path: 'environment.water.waveSignificantHeight',
    units: 'm',
    category: 'length',
    description: 'Significant wave height (Hm0) from vessel heave'
  },
  peakPeriod: {
    path: 'environment.water.wavePeriod',
    units: 's',
    category: 'base',
    description: 'Peak wave period from vessel heave (encounter period while underway)'
  },
  meanPeriod: {
    path: 'environment.water.waveZeroCrossingPeriod',
    units: 's',
    category: 'base',
    description: 'Mean zero-crossing wave period (Tm02) from vessel heave (encounter period while underway)'
  },
  maxHeight: {
    path: 'environment.water.waveMaxHeight',
    units: 'm',
    category: 'length',
    description: 'Largest individual wave, crest to trough, in the analysis window'
  },
  chopPitch: {
    path: 'environment.water.chop.pitch',
    units: 'rad',
    category: 'angle',
    description: 'RMS pitch at 2–4 s periods: short, steep chop as the boat feels it'
  },
  chopRoll: {
    path: 'environment.water.chop.roll',
    units: 'rad',
    category: 'angle',
    description: 'RMS roll at 2–4 s periods: short, steep chop as the boat feels it'
  }
}

const deg = (rad) => ((rad * 180) / Math.PI).toFixed(2)

module.exports = function (app) {
  const plugin = {
    id: 'signalk-sea-state',
    name: 'Sea state from heave',
    description: 'Wave height and period from a motion sensor’s heave (NMEA 2000 PGN 127252)'
  }

  let onN2K
  let timer
  let samples = []
  let attitude = []

  plugin.schema = {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        title: 'Heave source',
        description:
          'N2K bus address or CAN name of the heave sensor. Leave blank to lock onto the first sensor heard.',
        default: ''
      },
      windowMinutes: {
        type: 'number',
        title: 'Analysis window (minutes)',
        description: '20 minutes is the usual wave-buoy record length',
        default: 20
      },
      minMinutes: {
        type: 'number',
        title: 'Minimum data before publishing (minutes)',
        default: 10
      },
      updateSeconds: {
        type: 'number',
        title: 'Update interval (seconds)',
        default: 60
      },
      minPeriod: {
        type: 'number',
        title: 'Shortest wave period counted (seconds)',
        default: 2
      },
      maxPeriod: {
        type: 'number',
        title: 'Longest wave period counted (seconds)',
        description: 'Heave drift sits at 30 s and longer; keep this below that',
        default: 20
      },
      sensorForward: {
        type: 'number',
        title: 'Sensor position forward of the centre of motion (m)',
        description:
          'Negative if aft. With the offsets set, roll and pitch from the same sensor are used to remove the motion its position adds. Leave both at 0 to use heave as reported.',
        default: 0
      },
      sensorStarboard: {
        type: 'number',
        title: 'Sensor position to starboard of the centreline (m)',
        description: 'Negative if to port',
        default: 0
      }
    }
  }

  plugin.start = function (options) {
    const windowSec = (options.windowMinutes || 20) * 60
    const minSec = (options.minMinutes || 10) * 60
    const updateMs = (options.updateSeconds || 60) * 1000
    let source = options.source ? String(options.source) : undefined
    const lever = { forward: options.sensorForward || 0, starboard: options.sensorStarboard || 0 }
    const centre = Boolean(lever.forward || lever.starboard)
    samples = []
    attitude = []

    const canNameOf = (src) => {
      for (const provider of Object.values(app.signalk.sources || {})) {
        const name = provider?.[src]?.n2k?.canName
        if (name) return name
      }
    }

    onN2K = (n2k) => {
      if (n2k.pgn === 127257 && source) {
        if (String(n2k.src) !== source && canNameOf(n2k.src) !== source) return
        const pitch = n2k.fields?.pitch ?? n2k.fields?.Pitch
        const roll = n2k.fields?.roll ?? n2k.fields?.Roll
        if (typeof pitch !== 'number' || typeof roll !== 'number') return
        const t = (n2k.timestamp ? Date.parse(n2k.timestamp) : Date.now()) / 1000
        if (attitude.length && t <= attitude[attitude.length - 1].t) return
        attitude.push({ t, pitch, roll })
        return
      }
      if (n2k.pgn !== 127252) return
      const heave = n2k.fields?.heave ?? n2k.fields?.Heave
      if (typeof heave !== 'number') return
      if (!source) {
        source = canNameOf(n2k.src) || String(n2k.src)
        app.debug(`locked onto heave source ${source}`)
      }
      if (String(n2k.src) !== source && canNameOf(n2k.src) !== source) return
      const t = (n2k.timestamp ? Date.parse(n2k.timestamp) : Date.now()) / 1000
      if (samples.length && t <= samples[samples.length - 1].t) return
      samples.push({ t, h: heave })
    }
    app.on('N2KAnalyzerOut', onN2K)

    app.handleMessage(plugin.id, {
      updates: [
        {
          meta: Object.values(PATHS).map(({ path, units, category, description }) => ({
            path,
            value: { units, description, displayUnits: { category } }
          }))
        }
      ]
    })

    const update = () => {
      const now = Date.now() / 1000
      const last = samples[samples.length - 1]
      if (!last || now - last.t > 10) {
        samples = []
        attitude = []
        app.setPluginStatus('Waiting for heave (PGN 127252)')
        return
      }
      const cut = samples.findIndex((s) => s.t >= last.t - windowSec)
      if (cut > 0) samples = samples.slice(cut)
      const span = last.t - samples[0].t
      if (span < minSec) {
        app.setPluginStatus(`Collecting heave from ${source}: ${Math.floor(span / 60)} of ${minSec / 60} min`)
        return
      }
      const acut = attitude.findIndex((a) => a.t >= samples[0].t - 1)
      attitude = acut >= 0 ? attitude.slice(acut) : []
      let heave = samples
      if (centre) {
        heave = correctLeverArm(samples, attitude, lever)
        if (heave.length < samples.length / 2) {
          app.setPluginStatus(`Waiting for attitude (PGN 127257) from ${source} to correct for sensor position`)
          return
        }
      }
      const r = analyze(heave, { minPeriod: options.minPeriod, maxPeriod: options.maxPeriod })
      if (!r) return
      const c = chop(attitude)
      if (c) {
        r.chopPitch = c.pitch
        r.chopRoll = c.roll
      }
      app.handleMessage(plugin.id, {
        updates: [
          {
            values: Object.entries(PATHS)
              .filter(([key]) => Number.isFinite(r[key]))
              .map(([key, { path }]) => ({ path, value: r[key] }))
          }
        ]
      })
      app.setPluginStatus(
        `Hs ${r.significantHeight.toFixed(2)} m, Tp ${r.peakPeriod.toFixed(1)} s, ` +
          `Tz ${r.meanPeriod.toFixed(1)} s, Hmax ${r.maxHeight?.toFixed(2)} m ` +
          `(${Math.round(r.duration / 60)} min, ${r.waveCount} waves` +
          `${centre ? ', corrected for sensor position' : ''})` +
          (c ? `, chop pitch ${deg(c.pitch)}° roll ${deg(c.roll)}°` : '')
      )
    }
    timer = setInterval(update, updateMs)
    app.setPluginStatus('Waiting for heave (PGN 127252)')
  }

  plugin.stop = function () {
    if (onN2K) app.removeListener('N2KAnalyzerOut', onN2K)
    clearInterval(timer)
    onN2K = undefined
    timer = undefined
    samples = []
    attitude = []
  }

  return plugin
}
