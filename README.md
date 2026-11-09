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

Names follow the Signal K Weather API's `water.waveSignificantHeight` /
`water.wavePeriod`.

Periods are encounter periods: underway they're Doppler shifted by the boat's
speed relative to the waves. Heights are not affected.

Heave is read from the raw N2K stream because `@signalk/n2k-signalk` doesn't
map PGN 127252 to `environment.heave` yet.
