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

## Usual snow (Hike Season)

Hike Season answers one question: around this date, where does snow usually lie? Your server works that out from satellite measurements. Your browser then paints it onto the map you have chosen: on the aerial photos, or on Topo, Terrain and Street. The code is in `lib/snow.mjs`, `lib/snow-worker.mjs` and `public/snow.js`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/snow-dark.svg">
  <img src="diagrams/snow-light.svg" alt="For each of three past years, several satellite passes are measured, cloud and shadow are left out, and the snow is averaged over the days. Your server takes the middle of the clear years at every pixel. Your browser combines that snow map with the aerial photo and the elevation and paints the snow onto the photo, leaving trees and cliffs showing." width="880">
</picture>

### How snow is determined

1. **Dates.** The hike date moves to the nearest 1st or 16th, so nearby dates share one cached map. The window runs 15 days either side, in the three most recent years for which it has fully passed. A route without a start date uses today.
2. **Passes.** Sentinel-2 passes over the same ground every few days. The server lists the passes in Microsoft Planetary Computer's archive, cuts each year's window into five parts, and in each part takes every orbit's least cloudy pass, leaving out passes with more than 85% cloud. The choice is made for a whole region of about 250 km, so that neighbouring areas look at the same days. Each pass is fetched on its own. One stitched image of a year's clearest scenes would put different weeks side by side, and new snow would then end in a straight line.
3. **What cannot be judged.** Pixels that the satellite product classes as cloud, cloud shadow, thin cirrus, saturated or missing are left out. So is deep mountain shade with a snow-like signal, where snow and rock are both dark. Left out means unknown, never bare. Dark water counts as no snow.
4. **Snow index.** Snow is bright in green light and dark in short-wave infrared: `NDSI = (B03 − B11) / (B03 + B11)`. On open ground, cover rises smoothly from none at 0.08 to full at 0.50.
5. **Trees.** A canopy hides part of the snow and weakens the signal. The plant index `NDVI = (B08 − B04) / (B08 + B04)` moves the thresholds as it rises from 0.2 to 0.5, down to −0.02 and 0.32 in dense forest. The idea follows Klein et al. (1998); the numbers are this app's own.
6. **One year.** Each pixel is averaged over the window's days, not over its passes. Snow is taken to change evenly between two clear looks, and to stay as it was before the first and after the last. Ground that more passes saw then comes out like its neighbour.
7. **Usual.** Each pixel takes the middle of its clear years. With three, one freak storm or one dry year does not decide it. With two it is their average, and with one it is that year. Snow on fewer than a fifth of the days then counts as none, and on more than four fifths as full, with a smooth rise between.

The infrared band sees 20 m patches, so the finest snow map is zoom 13. A tile where no year was ever clear is reported as unknown. A failed download is an error that the map retries, never "no snow".

### How it is painted

On aerial photos (Satellite and Hybrid), the browser draws each tile from three images: the snow map, the aerial photo and the elevation tile.

1. **Smooth.** The snow map is smoothed between its pixels, so 20 m squares do not show.
2. **Trees.** Spots in the photo that are dark, greenish and darker than their surroundings are treated as trees and stay mostly uncovered. The ground between them gets a little more snow, because the satellite averaged the treetops in.
3. **Cliffs.** Snow thins on slopes from 45° and is mostly gone by 64°.
4. **Patchy edges.** Where cover is partial, south-facing ground goes bare first (right for the northern hemisphere, the wrong way round for the southern), together with a natural-looking scatter. The scatter is invented detail: the amount of snow is measured, the exact edge of each patch is not.
5. **Light.** The snow is tinted for a midday sun from the south, blue-white on shaded faces. With the sun slider on, that tint is left out and the slider lights the snow and casts the shadows.
6. **Unknown ground.** Areas never seen clearly get faint stripes instead of snow or bare ground.

Topo, Terrain and Street have no photo to show trees, so the same snow map is drawn more simply:

1. **One calm layer.** Ground counts as snowy from about a third of full cover, with a slightly ragged edge, and steep cliffs get less. Trees are not picked out.
2. **Ice colours.** The snow is white in the light and pale blue in the shade, so it shows on pale paper. Dark mode uses a dimmer blue-grey.
3. **Under the map's lines.** On the vector Topo and Terrain maps it lies over the ground colours and under water, contours, trails and names. Street, and the USGS maps used without the basemap service, are pictures with their lines printed in, so there the snow is see-through.

### Limits

It shows typical cover, not depth, current conditions or a forecast. It has not been compared with ground reports. Passes are chosen region by region, so a faint edge can still show where two regions meet. It underestimates snow under dense forest. Early and late in the season, thin or patchy snow can mean that it lay there on only part of the days. Check current conditions with the land manager before you go.

## Display precision

Use 1,609.344 m per mile and 0.3048 m per foot. Round half away from zero. Use two decimals below ten distance units and one once rounding to hundredths reaches ten. Both web and Swift display 9,995 m as **10.0 km** and 9.996 mi as **10.0 mi**. Normalize rounded zero. Pace and stopped clocks use whole seconds. Round total minutes before splitting hours and minutes. Web detail shows positive durations under one minute as **<1 min**.

