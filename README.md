# signalk-sea-state

Signal K server plugin that estimates wave height and period from a motion
sensor's heave (NMEA 2000 PGN 127252, e.g. a Simrad/B&G Precision-9).

Every minute it analyses the last 20 minutes of heave and publishes:

| Path | Units | |
|---|---|---|
| `environment.water.waveSignificantHeight` | m | Hm0 = 4√m0 |
| `environment.water.wavePeriod` | s | peak period |
| `environment.water.waveZeroCrossingPeriod` | s | Tm02 |
| `environment.water.waveMaxHeight` | m | largest single wave in the window |
| `environment.water.chop.pitch` | rad | RMS pitch at 2–4 s periods |
| `environment.water.chop.roll` | rad | RMS roll at 2–4 s periods |

Names follow the Signal K Weather API's `water.waveSignificantHeight` /
`water.wavePeriod`.

Chop is the boat's own short-period pitching and rolling from the same
sensor's attitude (PGN 127257). Wave height misses short, steep chop: the
waves are small but make the boat hobby-horse and slam.

Periods are encounter periods: underway they're Doppler shifted by the boat's
speed relative to the waves. Heights are not affected.

Heave is read from the raw N2K stream because `@signalk/n2k-signalk` doesn't
map PGN 127252 to `environment.heave` yet.

## Sensor position

A sensor away from the boat's centre of motion also rises and falls as the
boat rolls and pitches; on a catamaran with the sensor in one hull this can
be a large share of the measured heave in short, steep seas. Set the sensor's
offsets (metres forward of the centre of motion and to starboard of the
centreline) and the plugin uses roll and pitch (PGN 127257) from the same
sensor to remove that motion before analysing. With both at 0, heave is used
as reported.

## Bad heave

A Precision-9's heave is its own running estimate and can run away for
hours or days, swinging tens to hundreds of metres over a few minutes. Past
±327.67 m the PGN's 16-bit field wraps to the other end; the plugin unwraps
it. Analysed as waves, a runaway shows up as a large swell with its peak
pinned near the longest period counted.

To catch it, the plugin compares how fast the heave actually moves (over
1 s) with the vertical speed its waves in band account for (2π·√m2). Real
motion gives about 1–1.5; on Cerulean a runaway gave 2.5 to 22. Above the
limit (default 2) the wave values are cleared instead of published and the
plugin status says why. Chop comes from attitude and is still published.

In a flat calm the heave barely moves, its 1 cm steps and noise swamp the
waves, and the ratio means nothing, so heave moving under 5 cm/s is never
flagged. A runaway that slow can't fake more than about half a metre.

## Comparing with buoys

Turn on "Compare with nearby NOAA wave buoys" to see how the plugin's
numbers compare with real wave buoys over time. The plugin keeps its latest
result for each half hour, with the boat's position, speed and course. Once
a result is an hour or more old (buoys post their reports late), it fetches
the reports of NDBC wave buoys within the search radius (default 30 NM) and
pairs the result with each buoy's report closest in time, within 20 minutes.
Results with no buoy report after 3 hours are dropped.

Only the requests to NDBC leave the boat: the station list once a day and
each nearby buoy's last 5 days of reports (about 9 KB) at most every 30
minutes. Pairs are appended to `comparisons.jsonl` in the plugin's data
directory (`~/.signalk/plugin-config-data/signalk-sea-state/`), one JSON
object per line: the plugin's Hs, Tp, Tz, Hmax and chop, the boat's position
rounded to 0.01°, SOG and COG, the sensor offsets, and each buoy's id, name,
distance, bearing, report time, WVHT, DPD, APD and MWD (metres, seconds,
degrees, knots).

The plugin status shows the number of comparisons and the median ratio of
the plugin's Hs to the median WVHT of the buoys in range. The server also
serves, under `/plugins/signalk-sea-state/`:

| Route | |
|---|---|
| `GET comparisons` | all comparisons as JSON; `?since=2026-11-01T00:00Z` for recent ones |
| `GET comparisons.csv` | the same as CSV, one row per buoy, for sharing |
| `GET summary` | count, median Hs ratio, median Tp − DPD, comparisons per buoy |

NDBC covers US waters and some partner networks; elsewhere nothing is
found. Buoys in sheltered water or harbours are not filtered out yet, so a
buoy behind a headland can make the plugin look high; check the per-buoy
counts and distances.

## Validating against NOAA buoys

`scripts/record.sh` (run by `scripts/sea-state-recorder.service`, a systemd
user unit) logs raw N2K heave, attitude, heading, position and COG/SOG to
`~/data/sea-state-raw/<day>/<hour>Z.log.gz` in `candump -L` format, kept 90
days.

When the boat is near an NDBC wave buoy, cut the matching window into a
test fixture:

    node scripts/make-fixture.js [--time 2026-11-09T01:26Z] [--minutes 30] [--radius 40]

`npm test` then compares the analysis of every fixture in `test/fixtures/`
with the buoys' reported WVHT/DPD/APD.

## Previews and releases

Every push to `main`, and every pull request from a branch of this repository, is published to [pkg.pr.new](https://pkg.pr.new) so it can be installed on a Signal K server before it's released. The install command is in a comment on the pull request and in the Preview workflow's log. Pull requests from forks get no preview.

To release, publish a GitHub release from the tip of `main` with a tag like `v1.2.3`, higher than the version on npm. The Release workflow publishes that version to npm, then commits the version number to `main`. If that commit fails after the publish, re-run the `version` job.

## License

[Apache-2.0](LICENSE)
