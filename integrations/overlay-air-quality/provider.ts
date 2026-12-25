import type {
  AirQualityUnit,
  Pollutant,
  PollutantSeries,
  ProviderEvidence,
} from "@openmapx/air-quality";
import { deriveCoherenceKey } from "@openmapx/air-quality";
import { observationId } from "@openmapx/air-quality/ids";
import { latLngOrNull } from "@openmapx/core/coordinates";
import type {
  AirQualityProvider,
  IntegrationContext,
  PointAirQualityQuery,
  ProviderCallContext,
  StationViewportQuery,
} from "@openmapx/integration-framework";
import {
  isSafeAttributionUrl,
  type LicenseBinding,
  licensingFromDeclaration,
  parseLicensing,
} from "@openmapx/mobility-core/licensing";
import { pMapSettled } from "p-map";
import {
  loadOpenAQCached,
  OPENAQ_METADATA_TTL,
  OPENAQ_SERIES_TTL,
  OpenAQCacheUnavailableError,
} from "./cache-policy.js";
import manifest from "./manifest.json";
import { type OpenAQClient, OpenAQClientError, type OpenAQPage } from "./openaq-client.js";
import type {
  OpenAQHour,
  OpenAQLatest,
  OpenAQLicense,
  OpenAQLocation,
  OpenAQParameter,
} from "./schemas.js";
import { rankStationDemand } from "./station-demand.js";

const PROVIDER_ID = "openaq";
const SOURCE_ID = "openaq";
const SCHEMA_REVISION = "openaq-v3-openapi-3.0.0";
const SERIES_REVISION = "openmapx-openaq-series-v2";
const POINT_RADIUS_METERS = 25_000;
const MAX_POINT_LOCATIONS = 4;
const MAX_POINT_SENSORS = 8;
const QUERY_POLLUTANTS: readonly Pollutant[] = ["pm25", "pm10", "o3", "no2", "so2", "co", "no"];

const supportedPollutants = new Set<Pollutant>([
  "pm25",
  "pm10",
  "o3",
  "no2",
  "so2",
  "co",
  "nh3",
  "no",
]);

function pollutant(parameter: OpenAQParameter): Pollutant | null {
  const value = parameter.name.toLowerCase().replaceAll(".", "");
  if (value === "pm25") return "pm25";
  return supportedPollutants.has(value as Pollutant) ? (value as Pollutant) : null;
}

function unit(value: string): AirQualityUnit | null {
  const normalized = value
    .toLowerCase()
    .replaceAll("μ", "u")
    .replaceAll("µ", "u")
    .replaceAll("³", "3")
    .replaceAll(" ", "");
  if (["ug/m3", "ugm-3", "ugm3"].includes(normalized)) return "ug/m3";
  if (["mg/m3", "mgm-3", "mgm3"].includes(normalized)) return "mg/m3";
  if (normalized === "ppb") return "ppb";
  if (normalized === "ppm") return "ppm";
  return null;
}

function stationClass(location: OpenAQLocation): ProviderEvidence["spatial"]["stationClass"] {
  if (location.isMobile) return "unknown";
  if (location.isMonitor) return "reference";
  const instruments = location.instruments.map((item) => item.name).join(" ");
  return /\b(purpleair|airgradient|clarity node)\b/i.test(instruments) ? "low-cost" : "unknown";
}

type Grant = NonNullable<OpenAQLocation["licenses"]>[number];
type Catalog = ReadonlyMap<number, OpenAQLicense>;
const sourceTerms = parseLicensing(manifest.dataSources[0]?.licensing);
const service = sourceTerms?.bindings.find((binding) => binding.scope === "service");
const originator = sourceTerms?.bindings.find((binding) => binding.scope === "data");

// OpenAQ supplies UTC instants. The upper endpoint of a measurement interval
// is exclusive, unlike the inclusive calendar dates on its location grants.
function grantsForSample(
  location: OpenAQLocation,
  catalog: Catalog,
  sample: PollutantSeries["samples"][number],
  instantaneous: boolean,
): Grant[] | null {
  const start = Date.parse(sample.startAt);
  const end = Date.parse(sample.endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end - start > 3600000)
    return null;
  // Latest has a measurement instant, not an hourly period. Its synthetic
  // one-millisecond interval is only for the pollutant-series contract.
  const dates = new Set([
    new Date(instantaneous ? end : start).toISOString().slice(0, 10),
    new Date(instantaneous ? end : end - 1).toISOString().slice(0, 10),
  ]);
  // A non-UTC offset in a UTC field gives two plausible calendar dates.
  for (const [text, instant] of [
    [sample.startAt, instantaneous ? end : start],
    [sample.endAt, instantaneous ? end : end - 1],
  ] as const) {
    const offset = /([+-])(\d\d):(\d\d)$/.exec(text);
    if (offset)
      dates.add(
        new Date(
          instant +
            (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3])) * 60000,
        )
          .toISOString()
          .slice(0, 10),
      );
  }
  const grants: Grant[] = [];
  for (const date of dates) {
    const matches = location.licenses?.filter(
      (g) => (!g.dateFrom || g.dateFrom <= date) && (!g.dateTo || g.dateTo >= date),
    );
    const grant = matches?.[0];
    if (
      !grant ||
      matches?.some(
        (other) =>
          other.id !== grant.id ||
          other.name !== grant.name ||
          other.attribution.name !== grant.attribution.name ||
          other.attribution.url !== grant.attribution.url,
      )
    )
      return null;
    const terms = catalog.get(grant.id);
    if (
      terms?.commercialUseAllowed !== true ||
      terms.redistributionAllowed !== true ||
      terms.modificationAllowed !== true ||
      typeof terms.attributionRequired !== "boolean" ||
      typeof terms.shareAlikeRequired !== "boolean" ||
      !isSafeAttributionUrl(terms.sourceUrl)
    )
      return null;
    grants.push(...(matches ?? []));
  }
  return grants;
}

function licensedSeries(location: OpenAQLocation, raw: PollutantSeries[], catalog: Catalog) {
  const applicable = new Set<Grant>();
  const series = raw.flatMap((item) => {
    const samples = item.samples.filter((sample) => {
      const grants = grantsForSample(location, catalog, sample, item.cadenceMinutes === null);
      if (!grants) return false;
      for (const grant of grants) applicable.add(grant);
      return true;
    });
    return samples.length ? [{ ...item, samples }] : [];
  });
  const grants = [...applicable].sort(
    (a, b) => (a.dateFrom ?? "").localeCompare(b.dateFrom ?? "") || a.id - b.id,
  );
  return { series, grants };
}

function knownContributor(value: string | null | undefined): string | null {
  // OpenAQ's official Del Norte example uses this sentinel for an unknown owner
  // and repeats it in the licence attribution. Do not hide arbitrary names that
  // contain "unknown", or rewrite real supplied attribution notices.
  const normalized = value?.trim().toLowerCase();
  return !normalized || normalized === "unknown governmental organization" ? null : (value ?? null);
}

function coordinateTuple(location: OpenAQLocation): [number, number] | null {
  const at = latLngOrNull(location.coordinates.latitude, location.coordinates.longitude);
  return at ? [at.lng, at.lat] : null;
}

function interval(hour: OpenAQHour): { startAt: string; endAt: string } | null {
  const startAt = hour.period?.datetimeFrom?.utc;
  const endAt = hour.period?.datetimeTo?.utc;
  if (
    !startAt ||
    !endAt ||
    !Number.isFinite(Date.parse(startAt)) ||
    !Number.isFinite(Date.parse(endAt)) ||
    Date.parse(startAt) >= Date.parse(endAt)
  )
    return null;
  return { startAt, endAt };
}

function seriesFromHours(
  location: OpenAQLocation,
  input: { sensor: OpenAQLocation["sensors"][number]; hours: readonly OpenAQHour[] },
): PollutantSeries | null {
  const mappedPollutant = pollutant(input.sensor.parameter);
  const mappedUnit = unit(input.sensor.parameter.units);
  if (!mappedPollutant || !mappedUnit) return null;
  const spatialSupportId = `openaq-location-${location.id}`;
  const coherenceKey = deriveCoherenceKey({
    basis: "ground",
    providerId: PROVIDER_ID,
    providerLocationId: String(location.id),
    spatialSupportId,
  });
  const samples = input.hours.flatMap((hour) => {
    const dates = interval(hour);
    const hourUnit = unit(hour.parameter.units);
    if (
      !dates ||
      pollutant(hour.parameter) !== mappedPollutant ||
      hourUnit !== mappedUnit ||
      hour.value === null ||
      hour.value === undefined
    )
      return [];
    return [
      {
        ...dates,
        value: hour.value,
        unit: mappedUnit,
        valid: !hour.flagInfo.hasFlags && Number.isFinite(hour.value) && hour.value >= 0,
        estimated: false,
        gapFilled: false,
      },
    ];
  });
  if (samples.length === 0) return null;
  samples.sort((left, right) => Date.parse(left.endAt) - Date.parse(right.endAt));
  return {
    seriesId: `openaq:location:${location.id}:sensor:${input.sensor.id}:${SERIES_REVISION}`,
    coherenceKey,
    pollutant: mappedPollutant,
    sensorId: String(input.sensor.id),
    spatialSupportId,
    cadenceMinutes: 60,
    originalUnit: input.sensor.parameter.units,
    samples,
  };
}

function evidenceFromSeries(
  location: OpenAQLocation,
  raw: PollutantSeries[],
  options: {
    requestedPoint?: readonly [number, number];
    catalog: Catalog;
  },
): ProviderEvidence | null {
  if (!service || !originator) return null;
  const { series, grants } = licensedSeries(location, raw, options.catalog);
  const coordinates = coordinateTuple(location);
  if (!coordinates || series.length === 0) return null;
  const allEnds = series.flatMap((item) => item.samples.map((sample) => sample.endAt));
  const observedAt = allEnds.sort((left, right) => Date.parse(right) - Date.parse(left))[0] ?? null;
  const owner = knownContributor(location.owner?.name);
  const provider = knownContributor(location.provider.name);
  const bindings: LicenseBinding[] = [service];
  const declarations: { text: string; url: string }[] = [];
  const notices = new Set<string>();
  const urls = new Set<string>();
  for (const grant of grants) {
    const terms = options.catalog.get(grant.id);
    if (!terms) return null;
    const binding = licensingFromDeclaration(grant.name, terms.sourceUrl).bindings[0];
    if (!binding) return null;
    const notice = knownContributor(grant.attribution.name) ?? owner ?? provider ?? "OpenAQ";
    const subject = `${grant.name} (${grant.dateFrom ?? "…"} – ${grant.dateTo ?? "…"})`;
    notices.add(notice);
    bindings.push({
      ...binding,
      subject,
      notice,
      attribution: originator.attribution,
      ...(terms.shareAlikeRequired ? { conditions: ["Share alike required"] } : {}),
    });
    if (isSafeAttributionUrl(grant.attribution.url)) {
      urls.add(grant.attribution.url);
      declarations.push({ text: `${subject} ${notice}`, url: grant.attribution.url });
    }
  }
  const licensing = parseLicensing({ version: 1, bindings, declarations });
  const attribution = [...notices].join(" | ");
  if (!licensing || attribution.length > 1024) return null;
  const spatialSupportId = `openaq-location-${location.id}`;
  const originRecords = series.flatMap((item) =>
    item.samples.map((sample) => ({
      sourceId: SOURCE_ID,
      recordId: `location:${location.id}:sensor:${item.sensorId}:${sample.endAt}`,
    })),
  );
  const firstRecord = originRecords[0]?.recordId ?? `location:${location.id}`;
  return {
    observationId: observationId({
      sourceId: SOURCE_ID,
      originRecordId: firstRecord,
      spatialSupportId,
      modelRunId: null,
      evaluatedAt: observedAt ?? new Date(0).toISOString(),
    }),
    providerId: PROVIDER_ID,
    sourceIds: [SOURCE_ID],
    dataAuthority: "aggregator",
    qualityStatus: stationClass(location) === "low-cost" ? "unknown" : "preliminary",
    basis: "ground",
    originRecords,
    modelRunId: null,
    verticalLevel: null,
    series,
    publishedIndices: [],
    observedAt,
    forecastFor: null,
    publishedAt: null,
    validUntil: null,
    spatial: {
      kind: "station",
      id: spatialSupportId,
      name: location.name,
      coordinates,
      timeZone: location.timezone,
      distanceMeters: location.distance ?? null,
      stationClass: stationClass(location),
      mobile: location.isMobile,
      coversRequestedPoint: options.requestedPoint !== undefined || location.distance !== null,
      coverageMethod: "nearest-station",
    },
    sources: [
      {
        sourceId: SOURCE_ID,
        name: provider ? `OpenAQ via ${provider}` : "OpenAQ",
        url: urls.size === 1 ? ([...urls][0] ?? null) : null,
        owner,
        licensing,
        methodologyUrl: "https://docs.openaq.org/resources/measurements",
        attribution,
      },
    ],
  };
}

export function buildOpenAQEvidence(
  location: OpenAQLocation,
  inputs: readonly { sensor: OpenAQLocation["sensors"][number]; hours: readonly OpenAQHour[] }[],
  options: {
    requestedPoint?: readonly [number, number];
    catalog: Catalog;
  },
): ProviderEvidence | null {
  const series = inputs.flatMap((input) => {
    const item = seriesFromHours(location, input);
    return item ? [item] : [];
  });
  return evidenceFromSeries(location, series, options);
}

function buildLatestEvidence(
  location: OpenAQLocation,
  sensor: OpenAQLocation["sensors"][number],
  latest: OpenAQLatest,
  catalog: Catalog,
): ProviderEvidence | null {
  const mappedPollutant = pollutant(sensor.parameter);
  const mappedUnit = unit(sensor.parameter.units);
  if (!mappedPollutant || !mappedUnit || !Number.isFinite(latest.value) || latest.value < 0)
    return null;
  const end = Date.parse(latest.datetime.utc);
  if (!Number.isFinite(end)) return null;
  const spatialSupportId = `openaq-location-${location.id}`;
  const series: PollutantSeries = {
    seriesId: `openaq:location:${location.id}:sensor:${sensor.id}:latest:${SERIES_REVISION}`,
    coherenceKey: deriveCoherenceKey({
      basis: "ground",
      providerId: PROVIDER_ID,
      providerLocationId: String(location.id),
      spatialSupportId,
    }),
    pollutant: mappedPollutant,
    sensorId: String(sensor.id),
    spatialSupportId,
    cadenceMinutes: null,
    originalUnit: sensor.parameter.units,
    samples: [
      {
        startAt: new Date(end - 1).toISOString(),
        // Preserve the supplied offset through the grant check. Converting
        // to Z here can hide a second calendar date at local midnight.
        endAt: latest.datetime.utc,
        value: latest.value,
        unit: mappedUnit,
        valid: true,
        estimated: false,
        gapFilled: false,
      },
    ],
  };
  return evidenceFromSeries(location, [series], { catalog });
}

function spatialKey(latitude: number, longitude: number): string {
  return `${Math.round(latitude * 100) / 100},${Math.round(longitude * 100) / 100}`;
}

function bboxKey(query: StationViewportQuery): string {
  const round = (value: number) => (Math.round(value * 10_000) / 10_000).toFixed(4);
  return [query.west, query.south, query.east, query.north].map(round).join(",");
}

export function createOpenAQProvider(
  ctx: IntegrationContext,
  client: OpenAQClient,
): AirQualityProvider {
  async function cached<T>(
    key: string,
    kind: "metadata" | "series",
    signal: AbortSignal,
    refresh: () => Promise<T>,
  ): Promise<T> {
    if (!ctx.upstreamRuntime) return refresh();
    try {
      return (
        await loadOpenAQCached({
          runtime: ctx.upstreamRuntime,
          key: `${PROVIDER_ID}:${SCHEMA_REVISION}:${SERIES_REVISION}:${key}`,
          ttl: kind === "metadata" ? OPENAQ_METADATA_TTL : OPENAQ_SERIES_TTL,
          signal,
          refresh,
        })
      ).value;
    } catch (error) {
      if (error instanceof OpenAQCacheUnavailableError)
        throw new OpenAQClientError("quota_exhausted", error.message);
      throw error;
    }
  }

  async function loadCatalog(signal: AbortSignal): Promise<Catalog> {
    try {
      const catalog = await cached("licenses", "metadata", signal, () =>
        client.listLicenses(signal),
      );
      const permissions = new Map<number, OpenAQLicense>();
      const conflicts = new Set<number>();
      for (const license of catalog.items) {
        if (permissions.has(license.id)) conflicts.add(license.id);
        permissions.set(license.id, license);
      }
      for (const id of conflicts) permissions.delete(id);
      return permissions;
    } catch (error) {
      if (signal.aborted) throw error;
      ctx.log.warn("OpenAQ license catalog unavailable, withholding unverified measurements");
      throw error;
    }
  }

  async function current(
    query: PointAirQualityQuery,
    call: ProviderCallContext,
  ): Promise<ProviderEvidence[]> {
    const evaluatedAt = Date.parse(query.evaluatedAt);
    if (!Number.isFinite(evaluatedAt))
      throw new OpenAQClientError("invalid_request", "Evaluation time must be a valid instant");
    const to = new Date(Math.floor(evaluatedAt / 3_600_000) * 3_600_000).toISOString();
    const from = new Date(Date.parse(to) - 48 * 3_600_000).toISOString();
    const locations = await cached(
      `locations:point:${spatialKey(query.latitude, query.longitude)}`,
      "metadata",
      call.signal,
      () =>
        client.listLocations(
          {
            point: {
              latitude: query.latitude,
              longitude: query.longitude,
              radiusMeters: POINT_RADIUS_METERS,
            },
            pollutants: QUERY_POLLUTANTS,
            maxPages: 2,
            pageSize: 100,
          },
          call.signal,
        ),
    );
    const selected = rankStationDemand(locations.items, {
      zoom: 12,
      limit: MAX_POINT_LOCATIONS,
    }).selected;
    if (selected.length === 0) return [];
    const catalog = await loadCatalog(call.signal);
    const output: ProviderEvidence[] = [];
    let quotaFailure: OpenAQClientError | null = null;
    let firstFailure: unknown = null;
    for (const location of selected) {
      if (call.signal.aborted)
        throw call.signal.reason ?? new DOMException("Aborted", "AbortError");
      let latest: OpenAQPage<OpenAQLatest>;
      try {
        latest = await cached(`latest:${location.id}`, "series", call.signal, () =>
          client.getLatest(location.id, call.signal),
        );
      } catch (error) {
        if (call.signal.aborted) throw call.signal.reason ?? error;
        if (error instanceof OpenAQClientError && error.code === "quota_exhausted") {
          quotaFailure ??= error;
          continue;
        }
        firstFailure ??= error;
        continue;
      }
      const active = new Set(latest.items.map((item) => item.sensorsId));
      const sensors = location.sensors
        .filter((sensor) => active.has(sensor.id) && pollutant(sensor.parameter) !== null)
        .slice(0, MAX_POINT_SENSORS);
      const settled = await pMapSettled(
        sensors,
        async (sensor) => ({
          sensor,
          hours: (
            await cached(`hours:${sensor.id}:${from}:${to}`, "series", call.signal, () =>
              client.getSensorHours(sensor.id, { from, to, maxSamples: 48 }, call.signal),
            )
          ).items,
        }),
        { concurrency: 4, signal: call.signal },
      );
      if (call.signal.aborted)
        throw call.signal.reason ?? new DOMException("Aborted", "AbortError");
      for (const item of settled) {
        if (item.status !== "rejected") continue;
        if (item.reason instanceof OpenAQClientError && item.reason.code === "quota_exhausted")
          quotaFailure ??= item.reason;
        else firstFailure ??= item.reason;
      }
      const evidence = buildOpenAQEvidence(
        location,
        settled.flatMap((item) => (item.status === "fulfilled" ? [item.value] : [])),
        { requestedPoint: [query.latitude, query.longitude], catalog },
      );
      if (evidence) output.push(evidence);
    }
    if (output.length === 0 && firstFailure) throw firstFailure;
    if (output.length === 0 && quotaFailure) throw quotaFailure;
    return output;
  }

  async function stations(query: StationViewportQuery, call: ProviderCallContext) {
    const locations = await cached(
      `locations:bbox:${bboxKey(query)}:${query.pollutant}`,
      "metadata",
      call.signal,
      () =>
        client.listLocations(
          {
            bbox: [query.west, query.south, query.east, query.north],
            pollutants: [query.pollutant],
            maxPages: 5,
            pageSize: 100,
          },
          call.signal,
        ),
    );
    const demand = rankStationDemand(locations.items, {
      zoom: query.zoom,
      limit: Math.min(query.limit, 100),
    });
    const catalog =
      demand.selected.length > 0
        ? await loadCatalog(call.signal)
        : new Map<number, OpenAQLicense>();
    const settled = await pMapSettled(
      demand.selected,
      async (location) => {
        const latest = await cached(`latest:${location.id}`, "series", call.signal, () =>
          client.getLatest(location.id, call.signal),
        );
        const candidates = latest.items
          .map((item) => ({
            item,
            sensor: location.sensors.find((sensor) => sensor.id === item.sensorsId),
          }))
          .filter(
            (item): item is { item: OpenAQLatest; sensor: OpenAQLocation["sensors"][number] } =>
              item.sensor !== undefined && pollutant(item.sensor.parameter) === query.pollutant,
          )
          .sort(
            (left, right) =>
              Date.parse(right.item.datetime.utc) - Date.parse(left.item.datetime.utc) ||
              left.sensor.id - right.sensor.id,
          );
        for (const candidate of candidates) {
          const result = buildLatestEvidence(location, candidate.sensor, candidate.item, catalog);
          if (result) return result;
        }
        return null;
      },
      { concurrency: 5, signal: call.signal },
    );
    const evidence = settled.flatMap((item) =>
      item.status === "fulfilled" && item.value ? [item.value] : [],
    );
    const skippedByFailure = settled.filter((item) => item.status === "rejected").length;
    const quotaDeniedCount = settled.filter(
      (item) =>
        item.status === "rejected" &&
        item.reason instanceof OpenAQClientError &&
        item.reason.code === "quota_exhausted",
    ).length;
    if (evidence.length === 0 && quotaDeniedCount > 0)
      throw new OpenAQClientError(
        "quota_exhausted",
        "OpenAQ quota prevented all station refreshes",
      );
    return {
      evidence,
      nextCursor: null,
      truncated: locations.truncated || demand.diagnostics.skippedCount > 0 || skippedByFailure > 0,
      diagnostics: {
        candidateCount: demand.diagnostics.candidateCount,
        servedCount: evidence.length,
        skippedCount: demand.diagnostics.candidateCount - evidence.length,
        quotaDeniedCount,
        failureCount: skippedByFailure - quotaDeniedCount,
      },
    };
  }

  return {
    id: PROVIDER_ID,
    sourceIds: [SOURCE_ID],
    priority: 20,
    timeoutMs: 3_000,
    capabilities: new Set(["current", "stations", "pollutants"]),
    coverage: { bbox: [-180, -90, 180, 90] },
    getCurrent: current,
    getStations: stations,
  };
}
