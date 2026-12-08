# Route and hike calculations

Store horizontal distance and elevation in metres and duration in seconds. Round for display. A planned route follows a mapped line. A recorded hike follows timestamped fixes and explicit pause events.

## Recorded distance and time

The browser and server use `WalkedTrack` in `public/geo.js`. The iPhone and Watch use the matching implementation in `ios/Shared/TrackMetrics.swift`. Both sum consecutive accepted great-circle legs on a sphere of radius 6,371,000 m. Each recorder retains the speed and horizontal accuracy observations alongside its fixes so recovery, upload and Health import can replay the same decisions.

- **Reported movement.** Count each leg when the receiver reports at least 0.2 m/s. Count the incoming leg at the first zero-speed fix after movement. Subsequent zero-speed fixes add no distance.
- **Uncertain movement.** For absent speed or speed between zero and 0.2 m/s, examine up to 12 legs. Compare net displacement with horizontal accuracy (5 m when unavailable) and with the length of the observed path. Sparse, widely spaced fixes count directly. A coherent departure can register after five legs and 1 m of net travel when at least 92% of the path is in the direction of travel. Once moving, two legs with at least 85% directional efficiency can sustain motion. For noisy historical fixes, four successive 40-fix mean positions can also confirm steady travel over at least 32 m and seven accuracy radii. Credit the coherent approach from the buffer when departure is confirmed. These thresholds are application choices.
- **Pause boundaries.** Include the fix at Pause in the preceding segment and the fix at Resume in the following segment. Omit fixes strictly inside the pause. Reset motion and height references at Resume. A zero-duration pause leaves the path continuous. An open pause freezes the clock.
- **Clocks and pace.** Active time is elapsed time less explicit pauses and includes an unpaused rest. Average pace divides active time by measured distance. Watch moving pace divides time on distance-producing legs by the same measured distance. Intervals over 15 s (90 s in battery saver) do not contribute to its moving clock. The live ETA uses that pace after 200 measured metres.
- **Splits.** Interpolate active time at each full 1,000 m or 1,609.344 m. Assign an unpaused rest to the lap in progress at the stop. Interpolate the crossing from the final stationary fix, then carry the rest of the moving leg into the next lap.
- **Replay.** Parse RFC 3339 timestamps with or without fractional seconds and retain milliseconds on upload. The iPhone recalculates legacy distances off the main thread and saves the upgraded library atomically. Detail caches the replay and chart samples. A version change forces the browser to refresh its cached hikes on the next online sync. The server logs unreadable rows while migrating the others. [RFC 3339 §5.6](https://www.rfc-editor.org/rfc/rfc3339#section-5.6)

### Distance measurements

The reproducible fixtures in `tests/calc2.test.mjs` walk at 1.2 m/s for 900 seconds with 1.5 m correlated position noise. Each filtered column keeps a fix when it lies at least the indicated distance from the previous retained fix. The paused winding trail excludes seconds 97–150 and 513–560. The stationary fixture runs for 30 minutes with 3 m correlated position noise.

| Measured distance | Every fix at 1 Hz | 8 m filter | 10 m filter |
| --- | ---: | ---: | ---: |
| 40 m switchback legs with 2 m turns | 1,136.06 m | 816.51 m | 805.72 m |
| Winding trail | 1,181.85 m | 1,130.53 m | 1,129.17 m |
| Same winding trail with two pauses | 1,051.51 m | 992.60 m | 989.40 m |
| Stationary, reported speed zero | 0.00 m | 0.00 m | 0.00 m |

All moving rows match the sum of the observed legs within each walked segment. The OS distance filter can skip the apex of a turn. In a separate 8 km fixture with 173 hairpins, 1.5 m wander and 0.15 m jitter, observed distance averaged 1.6% long at 1 Hz, 14.6% short at 8 m and 16.0% short at 10 m. That corresponds to an apparent gain of 0.7 m per hairpin at 1 Hz and losses of about 6.8 m and 7.4 m per hairpin at the two phone spacings.

The 1 Hz stationary fixture also measured 0.00 m with speed removed. Across 20 repetitions of a separate stationary simulation with no speed or accuracy, mean false distances were 0, 9, 1 and 4 m for 1.5, 3, 5 and 8 m wander respectively. Coherent 0.15 and 0.35 m/s scrambles retained their full measured lengths. For historical tracks with no speed, noisy slow movement can resemble standing drift. A noisy 0.35 m/s winding track without speed lost about 7% at 3 m wander and about 19% at 5 m wander. While moving, GPS measurement noise can also inflate the summed length. [GPS.gov accuracy](https://www.gps.gov/gps-accuracy) · [Ranacher et al., GPS distance measurement error](https://doi.org/10.1080/13658816.2015.1086924)

## Recorded elevation and Apple Health

Each hike has one elevation source for ascent, descent, high point and profile. At the first valid accepted height, establish a reference. When a later accepted height differs by at least 3 m, add the full rise or fall and advance the reference. Pauses start a new reference. High point is the maximum valid accepted height. Profile distances use the walked-distance accumulator and keep separate lines for paused segments.

- **Barometer.** Native recorders use fresh Core Motion absolute altitude when available. On hardware with only relative readings, a valid location altitude establishes the initial height datum. Subsequent changes come from the altimeter. The recorder gives a sensor eight seconds to start and accepts readings within ten seconds of the fix. Core Location vertical accuracy describes uncertainty, ellipsoidal altitude describes a datum, and source information identifies simulated or accessory fixes. These fields cannot establish barometric provenance by themselves. [Apple absolute altitude](https://developer.apple.com/documentation/coremotion/cmabsolutealtitudedata) · [Apple relative altitude](https://developer.apple.com/documentation/coremotion/cmaltitudedata) · [Apple location](https://developer.apple.com/documentation/corelocation/cllocation)
- **Terrain.** Browser recordings, GPX imports, GPS-only tracks and older recordings without known provenance use ground heights along the walked track. The recorder can use downloaded server terrain. The server fills missing walked heights from its terrain model. Storing each terrain sample separately from the original altitude preserves the values used live. Offline recordings can acquire missing heights when the server becomes reachable. A Watch without either an altimeter reading or terrain coverage can save its route to Health with ascent unavailable. The phone can subsequently resolve the library profile. A terrain profile measures the ground surface, including beneath an elevated trail.
- **Health.** Save the chosen source on the workout and use its heights for the route and cumulative ascent. Record walking distance in samples confined to individual active segments. HealthKit can prorate a sample that spans a pause. Watch distance-write failure still permits saving the workout and route. On import, replay the route with its pause events. A Health ascent quantity alone gives no provenance for individual route heights. Untagged routes therefore use terrain. Recovery can reuse the workout ID. Assumed gap fills are excluded from Health writes. [Workout routes](https://developer.apple.com/documentation/healthkit/hkworkoutroute) · [Workout events](https://developer.apple.com/documentation/healthkit/hkworkoutevent) · [HealthKit elevation ascended](https://developer.apple.com/documentation/healthkit/hkmetadatakeyelevationascended)


## Planned routes and ETA

The planner measures the full polyline and samples its DEM at 20 m spacing, including endpoints. The high, low, and cumulative 3 m dead-band totals use the full profile. The following runs used the same GPX coordinates and the same local server's Mapzen/AWS terrain tiles for both sampling algorithms. These differences measure the effect of changing sample spacing.

| Published track | Length | Main ascent | 20 m ascent | Change |
| --- | ---: | ---: | ---: | ---: |
| [Vivian Creek to San Gorgonio](https://hikingguy.com/hikes/san-gorgonio/) | 14.12 km | 1,659.51 m | 1,654.15 m | −5.35 m |
| [Cottonwood Lakes](https://hikingguy.com/hikes/cottonwood-lakes-trail-inyo/) | 19.74 km | 463.54 m | 475.72 m | +12.18 m |
| [Dry Lake](https://hikingguy.com/hikes/dry-lake-san-gorgonio/) | 17.71 km | 688.70 m | 696.90 m | +8.20 m |

The Watch samples the full route on its downloaded terrain grid at up to 20 m spacing. The phone simplifies the transmitted navigation line, rounds coordinates to six decimal places, and verifies length error at or below 0.5%. It tightens the simplification tolerance where needed. Remaining distance is line length less progress. Out-and-back routes use their transmitted turnaround coordinate, with a midpoint fallback for older bundles. While walking, the Watch follows the trail tangent near the current location. At rest the compass can turn the beam.

The planner integrates a calibrated Tobler curve over the profile. Default km/h is `4.8 × exp(−3.5 × |grade + 0.05|)`, with grade smoothed over 50 m. Each 1,000 m above 3,000 m adds 8% to moving time at that altitude. The default trail-time multiplier for breaks is 1.17. The Watch pre-start estimate budgets one hour per 4 km plus six seconds per metre climbed. [Tobler, 1993](https://escholarship.org/uc/item/05r820mz)

## Display precision

Use 1,609.344 m per mile and 0.3048 m per foot. Round half away from zero. Use two decimals below ten distance units and one once rounding to hundredths reaches ten. Both web and Swift display 9,995 m as **10.0 km** and 9.996 mi as **10.0 mi**. Normalize rounded zero. Pace and stopped clocks use whole seconds. Round total minutes before splitting hours and minutes. Web detail shows positive durations under one minute as **<1 min**.

