// Publishes wave height and period computed from the vessel's heave.
//
// Heave is read from NMEA 2000 PGN 127252 on the server's raw N2K stream
// (N2KAnalyzerOut), because @signalk/n2k-signalk does not map that PGN to
// environment.heave yet. Samples are kept for a rolling window and analysed
// every update interval; see sea-state.js for the method. Attitude (PGN
// 127257) from the same sensor gives the short-period pitch and roll
// ("chop"), and, if the sensor is off the boat's centre, is used to take out
// the motion its position adds to heave.
//
// With compareBuoys on, results are also paired with nearby NOAA NDBC wave
// buoys' reports and kept in comparisons.jsonl in the plugin's data
// directory; see comparisons.js.

const fs = require('node:fs/promises')
const path = require('node:path')
const { analyze, unwrap, chop, correctLeverArm } = require('./sea-state')

const MIN_MOTION_SPEED = 0.05 // m/s; see the motion ratio check below
const { createBuoys } = require('./buoys')
const { remember, pair, summarize, toCSV, parseJSONL } = require('./comparisons')

const COMPARE_MS = 15 * 60 * 1000
const FRESH_MS = 5 * 60 * 1000 // position, SOG and COG older than this are ignored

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
  let compareTimer
  let samples = []
  let lastRaw
  let heaveOffset = 0
  let attitude = []
  let results = []
  let comparisonStatus = ''

  const comparisonsFile = () => path.join(app.getDataDirPath(), 'comparisons.jsonl')

  async function readComparisons() {
    try {
      return parseJSONL(await fs.readFile(comparisonsFile(), 'utf8'))
    } catch (e) {
      if (e.code === 'ENOENT') return []
      throw e
    }
  }

  async function updateComparisonStatus() {
    const s = summarize(await readComparisons())
    comparisonStatus =
      s.hsRatio === undefined
        ? ''
        : `, ${s.count} buoy comparison${s.count === 1 ? '' : 's'}: Hs ${s.hsRatio.toFixed(2)}× buoy median`
  }

  // A self value, unless its last update is older than FRESH_MS
  const fresh = (p) => {
    const v = app.getSelfPath(p)
    if (!v || (v.timestamp && Date.now() - Date.parse(v.timestamp) > FRESH_MS)) return undefined
    return v.value
  }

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
      maxMotionRatio: {
        type: 'number',
        title: 'Largest motion ratio accepted',
        description:
          'How fast the heave moves against the vertical speed its waves account for. Real motion gives about 1–1.5; a sensor whose heave has run away gives 3 to 30. Above this, wave values are cleared instead of published.',
        default: 2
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
      },
      compareBuoys: {
        type: 'boolean',
        title: 'Compare with nearby NOAA wave buoys',
        description:
          'Pairs results with the reports of NDBC wave buoys in range (US waters and some partners) and keeps them in the plugin’s data directory. Only the requests to NDBC leave the boat.',
        default: false
      },
      buoyRadiusNm: {
        type: 'number',
        title: 'Buoy search radius (NM)',
        default: 30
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
    lastRaw = undefined
    heaveOffset = 0
    attitude = []
    results = []
    comparisonStatus = ''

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
      heaveOffset = unwrap(lastRaw, heave, heaveOffset)
      lastRaw = heave
      samples.push({ t, h: heave + heaveOffset })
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
        lastRaw = undefined
        heaveOffset = 0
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
      const maxRatio = options.maxMotionRatio || 2
      // In a flat calm the heave barely moves and its 1 cm steps and noise
      // swamp the waves, so the ratio means nothing. Below 5 cm/s a runaway
      // can't fake more than about half a metre of wave anyway.
      if (r.motionSpeed > MIN_MOTION_SPEED && !(r.motionRatio <= maxRatio)) {
        // the sensor's heave has run away: clear the wave values rather than
        // publish them, but chop comes from attitude and is still good
        app.handleMessage(plugin.id, {
          updates: [
            {
              values: Object.entries(PATHS).map(([key, { path }]) => ({
                path,
                value: key.startsWith('chop') && Number.isFinite(r[key]) ? r[key] : null
              }))
            }
          ]
        })
        app.setPluginStatus(
          `Heave from ${source} is unreliable (motion ratio ${r.motionRatio.toFixed(1)}, limit ${maxRatio}); ` +
            'wave values cleared' +
            (c ? `, chop pitch ${deg(c.pitch)}° roll ${deg(c.roll)}°` : '') +
            comparisonStatus
        )
        return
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
          (c ? `, chop pitch ${deg(c.pitch)}° roll ${deg(c.roll)}°` : '') +
          comparisonStatus
      )
      const position = options.compareBuoys && fresh('navigation.position')
      if (Number.isFinite(position?.latitude) && Number.isFinite(position?.longitude)) {
        results = remember(results, {
          time: last.t,
          Hs: r.significantHeight,
          Tp: r.peakPeriod,
          Tz: r.meanPeriod,
          Hmax: r.maxHeight,
          chopPitch: r.chopPitch,
          chopRoll: r.chopRoll,
          position: { latitude: position.latitude, longitude: position.longitude },
          sog: fresh('navigation.speedOverGround'),
          cog: fresh('navigation.courseOverGroundTrue')
        })
      }
    }
    timer = setInterval(update, updateMs)
    app.setPluginStatus('Waiting for heave (PGN 127252)')

    if (options.compareBuoys) {
      const buoys = createBuoys()
      const radius = options.buoyRadiusNm || 30
      let busy = false
      // Network or disk trouble leaves the results in place for the next run
      const compareWithBuoys = async () => {
        if (busy) return
        busy = true
        try {
          const batch = results
          const { keep, comparisons } = await pair(
            batch,
            Date.now() / 1000,
            (p) => buoys.waveBuoysNear(p, radius),
            lever
          )
          if (comparisons.length) {
            await fs.appendFile(comparisonsFile(), comparisons.map((x) => JSON.stringify(x) + '\n').join(''))
            app.debug(`stored ${comparisons.length} buoy comparison(s)`)
          }
          results = results.filter((x) => !batch.includes(x) || keep.includes(x))
          if (comparisons.length) await updateComparisonStatus()
        } catch (e) {
          app.debug(`buoy comparison: ${e.message}`)
        } finally {
          busy = false
        }
      }
      compareTimer = setInterval(compareWithBuoys, COMPARE_MS)
      updateComparisonStatus().catch((e) => app.debug(`buoy comparison: ${e.message}`))
    }
  }

  // Mounted by the server under /plugins/signalk-sea-state
  plugin.registerWithRouter = function (router) {
    const since = (req) => {
      if (!req.query.since) return -Infinity
      const t = Date.parse(req.query.since)
      if (Number.isNaN(t)) throw Object.assign(new Error('since must be an ISO 8601 time'), { status: 400 })
      return t
    }
    const handle = (send) => async (req, res) => {
      try {
        const t = since(req)
        send(
          res,
          (await readComparisons()).filter((c) => Date.parse(c.time) >= t)
        )
      } catch (e) {
        res.status(e.status || 500).json({ error: e.message })
      }
    }
    router.get(
      '/comparisons',
      handle((res, list) => res.json(list))
    )
    router.get(
      '/comparisons.csv',
      handle((res, list) =>
        res
          .type('text/csv')
          .set('Content-Disposition', 'attachment; filename="sea-state-comparisons.csv"')
          .send(toCSV(list))
      )
    )
    router.get(
      '/summary',
      handle((res, list) => res.json(summarize(list)))
    )
  }

  plugin.stop = function () {
    if (onN2K) app.removeListener('N2KAnalyzerOut', onN2K)
    clearInterval(timer)
    clearInterval(compareTimer)
    onN2K = undefined
    timer = undefined
    compareTimer = undefined
    samples = []
    lastRaw = undefined
    heaveOffset = 0
    attitude = []
    results = []
  }

  return plugin
}
