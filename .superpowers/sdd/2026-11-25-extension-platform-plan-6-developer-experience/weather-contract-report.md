# Weather contract report

Status: NEEDS_CONTEXT (implementation in progress)

## Commits

1. `15f13b4e5 docs(weather): inventory measurement contracts and consumers`
2. `2f15e5ac7 feat(weather)!: allow unpublished forecast readings to be absent`
3. `814b34fbc fix(weather): preserve missing provider measurements`
4. Consumer commit: pending readback.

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

Current fields already optional: feelsLike (absent in Bright Sky/MET), humidity/pressure/windSpeed/windDirection/windGusts/precipitation/cloudCover (nullable Bright Sky records, optional MET gust and hourly period). `isDay` will become optional: Bright Sky null icon and MET suffixless symbol contain no day/night evidence. Required temperature, weatherCode and time remain required; a provider must decline when it cannot supply them rather than make up a reading.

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

Pending production build and fixture capture. No mobile device run expected or planned.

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
- First whole-repository `pnpm check-types` failed as expected on six web day/night call sites (37 successful tasks, 39 total); shared helpers/components now accept absence. Final rerun pending.

## Deviations

None yet.

## Concerns and observations

The requested schemas and generated API SDK do not currently model weather payloads. Do not introduce a new adopted API family merely to change optionality; verify existing generic JSON serialization instead.
