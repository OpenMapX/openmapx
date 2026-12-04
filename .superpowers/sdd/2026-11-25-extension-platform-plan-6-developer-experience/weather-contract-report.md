# Weather contract report

Status: DONE_WITH_CONCERNS

## Commits

1. `15f13b4e5 docs(weather): inventory measurement contracts and consumers`
2. `2f15e5ac7 feat(weather)!: allow unpublished forecast readings to be absent`
3. `814b34fbc fix(weather): preserve missing provider measurements`
4. `00affd930 fix(weather): omit icons when day or night is unknown`
5. `4e6587ca8 fix(weather): omit daily totals without counted measurements`
6. `195bbd698 docs(weather): document optional readings and breaking contract`

All six read back with Git signature status `G`. This report's final evidence update is committed separately.

## Inventory recorded before implementation

Searches: `rg -l 'precipitationProbability|precipitationSum|windSpeedMax|HourlyForecastPoint|DailyForecastPoint|CurrentWeather' packages apps integrations docs scripts`; `rg -n 'weather|Weather|precipitation|pressure|cloudCover|windSpeed|windDirection|isDay' apps/mobile/src`; broader field and endpoint searches across `apps`, `packages`, `integrations`.

### Definitions and wire surfaces

- `packages/core/src/types/weather.ts:10,26,38,53,59`: sole current/hourly/daily/forecast-envelope/response definitions. Current ancillary numeric readings are already optional. `isDay` is required despite unknown icon variants.
- `packages/core/src/types/index.ts:331`, `packages/integration-framework/src/contracts/weather-provider.ts:10`, `packages/integration-framework/src/index.ts:92`, `packages/provider-kit/src/weather.ts:1`, `packages/integration-sdk/src/weather.ts:2`: re-exports, no independent mirrored definitions.
- `packages/integration-sdk/scripts/surface-types.json`: API-report selection; `packages/integration-sdk/api-report.json:10108,10154,10205,10353`: current/daily/hourly/response reports. Other package reports contain no weather measurement definitions.
- `integrations/weather/index.ts:12,47`: current and forecast routes with generic JSON replies, no Fastify response schema or Zod weather schema. `apps/api/openapi.json:207498,207515`: inventory-only operations (empty response schemas); weather is not an adopted generated SDK family (`scripts/api-sdk/config.mjs`). Regenerate all requested artifacts and inspect, even when unchanged.
- `apps/api/src/integration-routes.ts`: wildcard dispatch preserves generic JSON; route serialization verified by injection tests. No separate mobile weather types (`apps/mobile/src` has no weather contract consumers; the native shell hosts the web app).
- `packages/extension-cli/templates/provider/src/backend/provider.ts.template:10,36`: scaffold current-response example, optional wind omitted by spread; no forecast implementation.

### Producers, transformations and persistence

- Bright Sky `integrations/weather-bright-sky/index.ts:88,102,129,167,199`: nullable upstream fields; hourly zero-fills even required temperature; daily sum/max zero-fill and null temperature substitution. Current creates own properties with undefined; null icon defaults to daytime and missing cloud/condition becomes cloudy.
- MET Norway `integrations/weather-met-norway/index.ts:75,85,113,132,152,177,208,241`: instant/period upstream models; symbol/cloud classification; precipitation overlap exclusion; absent probability becomes zero; daily accumulators can manufacture totals; current missing periods/gust assign undefined; suffixless symbols default daytime.
- Open-Meteo `integrations/weather-open-meteo/index.ts:14,81,106,115,131`: scalar/column mapping; forecast optional columns currently fail when short; null values unchecked. Unit conversion is requested upstream.
- OpenWeatherMap `integrations/weather-openweathermap/index.ts:50,68,114,155,186`: current/3-hourly and daily aggregation; absent rain/snow totals become zero; missing wind can become NaN; gust truthiness discards measured zero. Unit conversion within adapter.
- `integrations/weather/orchestrator.ts:56,84,105,125`: first-success fallback and contributor projection, no measurement merger or conversion. `integrations/weather/index.ts:33,68`: current/forecast cache, no normalization. `apps/web/src/lib/swCaches.ts:145,184`: service-worker API cache classification; no measurement transformation. `packages/core/src/hooks/useCurrentWeather.ts:5`: typed React Query cache/pass-through.

### Consumers

- `apps/web/src/components/weather/WeatherWidget.tsx:36`: required temperature/code/day, guarded humidity/wind/direction; desktop only. `useMapCenterWeather.ts:16`: shared map-centre acquisition, no field arithmetic.
- `apps/web/src/components/panels/place/PlaceWeather.tsx:32`: guarded feels-like, wind, humidity, pressure rows. `PlaceHeaderWeather.tsx:43`: temperature/code/day and local clock.
- `integrations/overlay-weather/map-layer.tsx`: current hook to overlay store; `store.ts:15`: nullable CurrentWeather; `legend.tsx:44`: guarded wind/cloud/pressure/temperature readout. Raster legends consume independent tiles, no forecast numbers.
- `apps/web/src/integration-api/map/sceneLight.ts:292`: overcast from measured cloud or condition classification; no cloud reading invented or displayed. `WeatherIcon.tsx:11` and `packages/core/src/utils/weatherCodes.ts:240,253`: day/night icon selection.
- `apps/web/src/components/map/DeepLinkManager.tsx:131`: weather raster layer names only. `apps/web/src/extension-runtime/webSdkHooks.ts:202`: unit preferences only. No forecast charts, summaries, rain predictions, alerts, notifications, navigation/routing decisions or weather exports use these point types/fields. Road-weather, marine and air-quality have independent contracts, outside this change.

### Existing tests and fixtures

- Provider fixture builders and mapping assertions: `integrations/weather-bright-sky/index.test.ts:29,180,208,303`; `weather-met-norway/index.test.ts`; `weather-open-meteo/index.test.ts:27,115,184`; `weather-openweathermap/index.test.ts`.
- Orchestration/cache/attribution: `integrations/weather/index.test.ts`, `orchestrator.test.ts`, `contributors.test.ts`; API `apps/api/src/routes/__tests__/weather-forecast-policy-inject.test.ts:17`; registration fixtures `apps/api/src/__tests__/integration-registrars.test.ts`, `integration-scope.test.ts`, `integration-host.test.ts`, `routes/__tests__/admin-provider-order.test.ts`; framework `contracts/__tests__/provider-shapes.test.ts`, `testing/index.test.ts`.
- Web: `weather-absent-readings.test.tsx`, `weather-view-contributors.test.tsx`, `useMapCenterWeather.test.tsx`, `PlaceHeaderWeather.test.tsx`, `WeatherIcon.test.ts`, `integrations/overlay-weather/legend.test.tsx`, scene-light tests; shared `packages/core/src/hooks/__tests__/useCurrentWeather.test.tsx`, `utils/weatherCodes.test.ts`.
- `apps/web/e2e/fixture-server.mts:300`: sparse current fixture. `apps/web/e2e/playwright.config.mts:3`: fixture port 3001, production standalone port 4311 (same-origin setup also uses 4312/4313).

## Source evidence and current-condition decisions

Sources read: [Bright Sky](https://brightsky.dev/docs/), [MET Norway](https://api.met.no/weatherapi/locationforecast/2.0/documentation), [Open-Meteo](https://open-meteo.com/en/docs), [OpenWeatherMap](https://openweathermap.org/api/forecast5), plus repository fixture builders and upstream interfaces above. Detailed per-field table to follow.

Current fields already optional: feelsLike (absent in Bright Sky/MET), humidity/pressure/windSpeed/windDirection/windGusts/precipitation/cloudCover (nullable Bright Sky records, optional MET gust and hourly period). `isDay` is now optional: Bright Sky null icon and MET suffixless symbol contain no day/night evidence. Required temperature, weatherCode and time remain required; a provider must decline when it cannot supply them rather than make up a reading. No other required current member was made optional: uncertainty about malformed required values is handled by refusing the acquisition, not by weakening the contract.

### Bright Sky

Evidence: [upstream OpenAPI](https://api.brightsky.dev/openapi.json), nullable upstream interfaces in `integrations/weather-bright-sky/index.ts:88,102` and the `currentResponse`/`hourlyResponse` repository fixture builders (fixtures are synthetic mapping examples, not proof of universal availability).

| Field | Supplied by source? | Evidence / handling |
| --- | --- | --- |
| temperature, time | Yes, nullable temperature | `temperature`, `timestamp`; decline null temperature |
| weatherCode | Derived from stated condition/icon/cloud | Existing WMO mapping; decline if all condition evidence absent |
| precipitationProbability | Sometimes | `precipitation_probability`, nullable |
| precipitation | Sometimes | `precipitation` hourly / `precipitation_10` current, nullable |
| windSpeed, windDirection, windGusts | Sometimes | `wind_speed`, `wind_direction`, current `_10` fields, nullable |
| cloudCover, pressure, humidity | Sometimes | `cloud_cover`, `pressure_msl`, `relative_humidity`, nullable |
| feelsLike | No | No mapped source field; remains absent |
| isDay | Only explicit icon variant | `clear-day`, `clear-night`, partly-cloudy variants; rain/null icons give no day/night evidence |
| precipitationSum, windSpeedMax | Derived | Only when every contributing record has the measurement |

### MET Norway

Evidence: [data model](https://docs.api.met.no/doc/locationforecast/datamodel.html), which explicitly warns that variables and periods vary by model, area and horizon; `sampleResponse` in `integrations/weather-met-norway/index.test.ts` and upstream instant/period interfaces.

| Field | Supplied by source? | Evidence / handling |
| --- | --- | --- |
| temperature, time | Yes | `air_temperature`, timeseries `time`; decline null temperature |
| weatherCode | Derived | Recognized symbol or measured cloud fraction; no condition means decline |
| precipitationProbability | Not guaranteed by compact | `probability_of_precipitation` only when actually returned; omitted otherwise |
| precipitation | Period dependent | `next_1_hours.details.precipitation_amount`; no six-hour total masquerades as current amount |
| windSpeed, windDirection, windGusts | Model dependent | `wind_speed`, `wind_from_direction`, `wind_speed_of_gust` |
| cloudCover, pressure, humidity | Model dependent | `cloud_area_fraction`, `air_pressure_at_sea_level`, `relative_humidity` |
| feelsLike | No mapped field | Left absent; no estimate introduced |
| isDay | Explicit symbol variants only | Suffixless `cloudy`/`lightrain` do not identify day/night |
| precipitationSum, windSpeedMax | Derived | Retain overlap exclusion; omit aggregate if an input is missing |

### Open-Meteo

Evidence: [forecast documentation](https://open-meteo.com/en/docs) and `currentResponse` / hourly/daily array fixtures in `integrations/weather-open-meteo/index.test.ts`.

| Field | Supplied by source? | Evidence / handling |
| --- | --- | --- |
| temperature, weatherCode, time | Yes | `temperature_2m`, `weather_code`, `time`; required columns still reject missing readings |
| precipitationProbability, precipitation | Requested | `precipitation_probability`, `precipitation`; null, absent, short optional columns omit only that reading |
| windSpeed, windDirection, windGusts | Requested | `wind_speed_10m`, `wind_direction_10m`, `wind_gusts_10m`; units requested upstream |
| cloudCover, pressure, humidity, feelsLike | Requested | `cloud_cover`, `pressure_msl`, `relative_humidity_2m`, `apparent_temperature` |
| isDay | Requested | `is_day`: only 0/1 become a boolean; null/absence omitted |
| precipitationSum, windSpeedMax | Requested daily values | `precipitation_sum`, `wind_speed_10m_max`; omit missing values |

### OpenWeatherMap

Evidence: [three-hour forecast documentation](https://openweathermap.org/api/forecast5) and current/forecast fixture builders in `integrations/weather-openweathermap/index.test.ts`.

| Field | Supplied by source? | Evidence / handling |
| --- | --- | --- |
| temperature, time, weatherCode | Yes | `main.temp`, `dt`, `weather[].id`; missing/unknown required values decline instead of clear-weather defaults |
| precipitationProbability | When returned | `pop` fraction scaled to percent; no absent probability default |
| precipitation | Conditional rain/snow objects | Sum reported rain/snow amounts; absence of both omitted, not assumed dry |
| windSpeed, windDirection, windGusts | When returned | `wind.speed`, `.deg`, `.gust`; retain measured zero gust |
| cloudCover, pressure, humidity, feelsLike | When returned | `clouds.all`, `main.pressure`, `.humidity`, `.feels_like` |
| isDay | Sunrise/sunset or icon variant | No sunrise and no d/n icon suffix leaves it absent |
| precipitationSum, windSpeedMax | Derived | Missing contributing amount/speed omits the aggregate; dominant condition uses available probability, otherwise first supplied condition |

## Consumer decisions

`WeatherWidget`, `PlaceWeather`, `PlaceHeaderWeather` and `WeatherLegend` retain their existing guarded numeric rows: missing readings are omitted; measured zeros still render. The shared `WeatherIcon` accepts absent day/night and omits the icon instead of selecting the moon or sun. `weatherCodeToInfo` retains the source-derived condition description and severity without an icon. No icon-neutral artwork is invented. Tests exercise the actual icon from PlaceWeather, not a component stub.

`overcastFromWeather` is unchanged: when cloud fraction is absent it uses a known WMO condition to choose a scene-light preset, not a numeric cloud observation. Its default 0 is the absence of an aesthetic overcast effect, never a displayed 0% cloud reading. Existing tests explicitly cover absent cloud fraction and absent weather. No forecast chart, textual rain prediction, alert, notification, navigation consumer or mobile-native measurement consumer exists to update. The mobile app uses the same responsive web components; no device run was performed.

## Generated diffs

`pnpm openapi:generate` succeeded (440 operations) and `pnpm sdk:generate` succeeded: both are byte-identical to their inputs before this change because weather operations are inventory-only, without response models. `pnpm api-report:generate` succeeded (two package reports); inspected the complete diff: only the integration SDK report changes, exactly six optional hourly numeric members, two optional daily numeric members and optional current `isDay`. No other generated change.

## Screenshots

Production build passed. Captures use the repository fixture server on 3001 and standalone production server on 4311, via temporary ignored `.superpowers/weather-fixture.mjs` and `.superpowers/weather-capture.mjs`. The wrapper changes only the synthetic current-weather response; every map/API asset otherwise uses the repository fixture server. Full data includes pressure/cloud/precipitation/daytime; sparse omits these properties. No upstream weather data or private data used. Both ports were free before launch. The shared preview timed out twice, so Playwright Chrome with the repository's software-WebGL arguments was used. All eight captures reported zero page/console errors. Initial phone captures were rejected after inspection because the weather row was clipped; recaptured with the sheet expanded. All eight final images were opened and visually inspected: complete weather rows fit, light/dark themes render correctly, pressure/icon appear only with source data, and sparse views contain no zero placeholder. The map background is intentionally a synthetic water tile.

Directory: `/Users/florian/Developer/Git/openmapx/docs/plans/reports/plan-6-screenshots/`.

- `weather-full-light-desktop.png`: full light place panel, condition icon and 1012 hPa beside humidity/wind.
- `weather-full-dark-desktop.png`: same complete readings in dark theme.
- `weather-sparse-light-desktop.png`: condition text and temperature retained; pressure row and day/night icon absent.
- `weather-sparse-dark-desktop.png`: same omission in dark theme, no zero placeholder.
- `weather-full-light-phone.png`: expanded light sheet at 390 × 844 shows all weather rows, including 1012 hPa.
- `weather-full-dark-phone.png`: expanded dark sheet shows the same complete readings without clipping.
- `weather-sparse-light-phone.png`: expanded light sheet retains temperature, condition, feels-like, wind and humidity; no pressure or day/night icon.
- `weather-sparse-dark-phone.png`: the same sparse rendering in dark theme, without a zero placeholder.

There is no hourly/daily forecast UI to photograph. These images establish current-weather rendering only, not a forecast chart or cloud/precipitation rows (the place panel does not display those fields). Forecast absence is established by type, provider, cache and HTTP tests. No mobile device run expected or performed.

Cleanup completed: both owned server sessions stopped with Ctrl-C; `lsof -nP -iTCP:3001 -iTCP:4311 -sTCP:LISTEN` returns no listeners. Preview tab closed; Playwright browser/context cleanup completed. Temporary fixture/capture/description files deleted with the editing tool. `rm -rf apps/web/.next` followed by `test ! -e apps/web/.next` succeeded. Screenshots remain only in the requested report directory outside this worktree.

## Verification

- Initial `git status --short`: clean; branch `feat/extension-developer-tools`; HEAD `e21e23dd4`.
- `node --version`: v24.22.2, matches `.nvmrc`; dependencies present.
- Type contract test first: `pnpm -C packages/core check-types` failed with the expected three TS2345 errors (missing hourly measurements, daily measurements and current isDay). After the type change the same command passed; `pnpm exec vitest run packages/core/src/types/weather.test.ts` passed 1 test.
- `pnpm exec biome check packages/core/src/types/weather.ts packages/core/src/types/weather.test.ts`: passed, no fixes.
- Producer tests written before implementation: focused four-provider Vitest run failed 6 new tests, 139 passed. Failures demonstrate own absent properties/NaN/default daytime, invented Bright Sky temperature and aggregates, Open-Meteo nulls, and OWM missing-wind exception.
- Extra required-value regressions failed first (3 expected failures); missing OWM day/night failed first (1 expected failure). Final producer/orchestrator/cache/API injection run: `pnpm exec vitest run integrations/weather-bright-sky integrations/weather-met-norway integrations/weather-open-meteo integrations/weather-openweathermap integrations/weather/ apps/api/src/routes/__tests__/weather-forecast-policy-inject.test.ts`: 10 files, 195 tests passed. The API test retains full fields and sparse fields through first serialization and cache readback. Existing merger/cache logic needed no change.
- Biome check on all weather-provider index source/tests and the API injection test: 11 files passed, no fixes. Formatting was read from Biome stdout and applied using the file-editing tool; no formatter write mode used.
- A commit attempt accidentally staged producer tests too early and was refused by the formatting hook; unstaged those tests and committed only the verified type contract. No hook bypass.
- Consumer regressions first: 3 expected failures (unknown day/night chose a moon icon in utility, component and rendered place panel). After the change, focused core weather-code, web weather components/hooks, place header, overlay legend, scene-light and current-query tests: 9 files, 54 tests passed.
- First whole-repository `pnpm check-types` failed as expected on six web day/night call sites (37 successful tasks, 39 total); shared helpers/components now accept absence.
- Whole-repository `pnpm check-types` after consumer changes: passed, 39/39 tasks (16 cached), 4m23s. Final repeat after the MET regression also passed: 39/39 tasks (16 cached), 2m25s. Includes API integration/template type checks, web integration and integration-test type checks and the mobile package.
- Final expanded focused run: `pnpm exec vitest run integrations/weather integrations/overlay-weather packages/core/src/types/weather.test.ts packages/core/src/utils/weatherCodes.test.ts packages/core/src/hooks/__tests__/useCurrentWeather.test.tsx apps/api/src/routes/__tests__/weather-forecast-policy-inject.test.ts apps/web/src/components/weather/ apps/web/src/components/panels/place/PlaceHeaderWeather.test.tsx apps/web/src/integration-api/components/WeatherIcon.test.ts apps/web/src/integration-api/map/sceneLight.test.ts`: 27 files, 327 tests passed.
- `pnpm check-openapi`: passed, 440 operations; `pnpm check-api-sdk`: passed; `pnpm check-api-reports`: passed, both reports match.
- `pnpm lint`: passed, including translations (0 errors, 303 existing warnings, 356 informational notices); repository-wide Biome also reports existing informational style suggestions. No translation strings changed.
- `pnpm check-dead-code`: passed, including unused-export check.
- `pnpm --filter @openmapx/web build`: passed (production Next compilation, TypeScript, 46 static pages, service worker, standalone asset copy).
- Final MET overlap test first failed with invented `precipitationSum: 0`; after counting whether a day actually has any retained precipitation measurements, MET's 58 tests and Biome on both changed files passed. Existing cross-midnight aggregation semantics are retained; an unrepresented day's total is omitted.
- Documentation/release fragment Prettier check passed. Biome on the five changed consumer files passed after manually applying its requested line wrap. Exploratory stdin check mode reported `contents aren't fixed`; file-based check mode provided the authoritative result.
- `OPENMAPX_POLICY_BASE=$(git rev-parse origin/main) pnpm check:policy`: all 26 checks passed, exit 0.
- `pnpm check-release-information --base e21e23dd4 --head HEAD --body-file .superpowers/weather-release-description.md`: passed for this task's immutable starting commit. It conservatively identifies integration SDK and CLI as affected artifacts and asks for maintainer review of the no-release rationale. This is a local contribution check, not PR/hosted acceptance.
- `pnpm --filter @openmapx/extension-cli build`: passed (1.19 MB ESM bundle). Searching its freshly generated `dist/cli.js` and CLI source for `weatherCodeToInfo|weatherCodeToIcon|WMO_CODES|HourlyForecastPoint|DailyForecastPoint|CurrentWeather` returns no matches: changed weather types erase, and changed runtime weather helpers/providers are not delivered by the CLI. This supports the CLI-specific no-release explanation rather than assigning it a weather SDK type release.
- `git diff --check`: passed; `git status --short`: clean before this final report-only update.

Final zero-fill search (exit 1, no matches):

```sh
rg -n '(precipitation(_probability|_sum|_amount|_10)?|precipitationProbability|precipitationSum|wind(_speed|_direction|_gust_speed)?(_10m|_10)?|windSpeed(Max)?|windDirection|cloud(_cover|_area_fraction)?|cloudCover|pressure(_msl)?|temperature).*([?][?] *0|[|][|] *0)' integrations/weather-bright-sky/index.ts integrations/weather-met-norway/index.ts integrations/weather-open-meteo/index.ts integrations/weather-openweathermap/index.ts apps/web/src/components/weather/WeatherWidget.tsx apps/web/src/components/panels/place/PlaceWeather.tsx integrations/overlay-weather/legend.tsx
```

A broader `rg -n '\?\? 0|\|\| 0|Math\.(max|min)'` on those source areas finds only request horizon/count bounds (OWM/Open-Meteo) and the independent radar timeline's default frame timestamp. These are not measurement zero-fill. Reviewed daily accumulator initialization: sums publish only with supplied contributing measurements; maxima publish only with every contributing speed present.

## Deviations

- OpenAPI and generated API SDK have no weather payload models; regeneration produces no diff. No new response schema/adopted family was introduced. Present fields and absence are verified through Fastify injection.
- No forecast components/charts or native weather types exist. UI evidence therefore captures the existing current-weather panel, with cloud/precipitation supplied or omitted in input but not rendered by that panel.
- The shared browser snapshot tool timed out twice; switched to the requested throwaway Playwright capture script after those two failures.
- Final audit found the MET overlap-only day after the producer commit; added a separate small tested follow-up before the documentation commit rather than leaving a manufactured zero.

## Concerns and observations

The requested schemas and generated API SDK do not currently model weather payloads. Do not introduce a new adopted API family merely to change optionality; verify existing generic JSON serialization instead.

No package Changeset: the changed public weather surface is the integration SDK, which takes none before first publication under `.changeset/README.md`. The web SDK has no changed public report. Contracts and CLI delivered surfaces are unchanged. Product impact is breaking and is covered by `release-notes/optional-weather-readings.md`. No compatibility adapters, database migration, reference-repository edits, push, PR, rebase or merge.

The release-information gate's conservative CLI dependency classification still requires maintainer review of the specific no-release rationale. The fresh CLI build/symbol check above supports that rationale; it is not a byte-for-byte before/after package comparison. No unresolved weather implementation failure is known from the checks run.

Not run: full portable suite/verify:full, database runtime tests, native-device tests, the complete browser-journey suite, live provider qualification, hosted CI, or publication. Focused weather tests and production fixture captures are local evidence only. No product Docker stack or smoke scripts were run.
