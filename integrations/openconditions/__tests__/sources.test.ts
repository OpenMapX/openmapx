import type { BBox } from "@openmapx/core";
import type { IntegrationManifest } from "@openmapx/integration-framework";
import { validateDataSource } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  type FakeHttpRequest,
  fakeHttpClient,
  httpStatus,
} from "@openmapx/integration-framework/testing";
import { formatLicensing, licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { afterEach, assert, beforeEach, describe, expect, test, vi } from "vitest";
import { setup } from "../index.js";
import manifest from "../manifest.json" with { type: "json" };
import {
  createLiveSources,
  type OcSource,
  type OcSourceList,
  startSourceSync,
  toDataSource,
} from "../sources.js";
import stringsDe from "../strings/de.json" with { type: "json" };
import stringsEn from "../strings/en.json" with { type: "json" };
import { CROWD_CREDIT } from "./fixtures/crowd.js";
import featuresResponse from "./fixtures/features-fuel.json" with { type: "json" };
import sourcesAnswer from "./fixtures/sources.json" with { type: "json" };
import conditionsSources from "./fixtures/sources-conditions.json" with { type: "json" };
import { connectedClient } from "./support.js";

/** An OC source the integration maps; the test fails if it maps to no domain. */
function dataSource(source: Parameters<typeof toDataSource>[0]) {
  const mapped = toDataSource(source);
  assert.isDefined(mapped, `${source.id} maps to no OpenMapX domain`);
  return mapped;
}

const BASE_URL = "http://openconditions.test:4100";
const SERVICE = { url: BASE_URL };
const INGEST = { "openconditions-ingest": BASE_URL };
const OPERATOR_TOKEN = "t".repeat(32);
const OPERATOR_SECRETS = { get: async () => OPERATOR_TOKEN };
const SHARE_ALIKE =
  "Share-alike: a database derived from this data must be published under the same licence.";
const BBOX: BBox = [13.438, 52.528, 13.443, 52.533];
/** A licence OpenConditions' registry knows by a `LicenseRef-` id, and the name it gives it. */
const TFL_LICENSE = "LicenseRef-TfL-Transport-Data-Service";
const TFL_LICENSE_NAME = "TfL Transport Data Service licence (OGL v2.0 with TfL amendments)";

function ocSource(overrides: Partial<OcSource> = {}): OcSource {
  return {
    id: "de-tankerkoenig-fuel",
    name: "Tankerkönig (MTS-K)",
    domain: "fuel",
    product: "fuel",
    format: "tankerkoenig",
    operator: "tankerkoenig",
    region: "de",
    country: "de",
    accessMode: "on_demand",
    restricted: true,
    license: "CC-BY-4.0",
    attribution: "Tankerkönig (MTS-K), CC BY 4.0",
    homepage: "https://creativecommons.tankerkoenig.de",
    privacyUrl: "https://onboarding.tankerkoenig.de/datenschutz",
    terms: { url: "https://creativecommons.tankerkoenig.de/", reviewedAt: "2026-10-03" },
    rights: {
      redistribution: false,
      derivedRedistribution: true,
      commercialUse: null,
      attributionRequired: true,
      retention: true,
      shareAlike: false,
    },
    licensing: licensingFromDeclaration(
      "CC-BY-4.0",
      "https://creativecommons.org/licenses/by/4.0/",
    ),
    ...overrides,
  };
}

const NDW = ocSource({
  id: "nl-ndw-events",
  name: "NDW",
  domain: "roads",
  product: "events",
  operator: "ndw",
  region: "nl",
  country: "nl",
  accessMode: "bulk",
  restricted: false,
  license: "CC0-1.0",
  attribution: "NDW",
  homepage: "https://www.ndw.nu",
  privacyUrl: "https://www.ndw.nu/privacy",
  rights: {
    redistribution: true,
    derivedRedistribution: true,
    commercialUse: true,
    attributionRequired: false,
    retention: true,
    shareAlike: false,
  },
  licensing: licensingFromDeclaration(
    "CC0-1.0",
    "https://creativecommons.org/publicdomain/zero/1.0/",
  ),
});
delete (NDW as { terms?: unknown }).terms;

const OSM = ocSource({
  id: "osm-fuel",
  name: "OpenStreetMap filling stations",
  operator: "osm",
  region: "global",
  accessMode: "on_demand",
  license: "ODbL-1.0",
  homepage: "https://www.openstreetmap.org/copyright",
  privacyUrl: "https://osmfoundation.org/wiki/Privacy_Policy",
  licensing: licensingFromDeclaration("ODbL-1.0", undefined),
});
delete (OSM as { country?: unknown }).country;
delete (OSM as { terms?: unknown }).terms;

/** A `/sources` answer in operator scope, which lists restricted sources as served. */
const listOf = (...sources: OcSource[]) => ({
  generatedAt: "2026-10-04T00:00:00.000Z",
  scope: "operator",
  sources,
});

/** A `/sources` answer in public scope. */
const publicListOf = (...sources: OcSource[]) => ({ ...listOf(...sources), scope: "public" });

describe("toDataSource", () => {
  test("maps an OC source to a data source with rights, privacy and domain", () => {
    const ds = toDataSource(ocSource());
    expect(ds).toEqual({
      sourceId: "de-tankerkoenig-fuel",
      domain: "fuel-stations",
      name: "Tankerkönig (MTS-K)",
      url: "https://creativecommons.tankerkoenig.de",
      licensing: ocSource().licensing,
      attribution: "Tankerkönig (MTS-K), CC BY 4.0",
      termsUrl: "https://creativecommons.tankerkoenig.de/",
      reviewedAt: "2026-10-03",
      providerCountry: "DE",
      providerPrivacyUrl: "https://onboarding.tankerkoenig.de/datenschutz",
      commercialUse: "unknown",
      redistribution: { sourceData: "no", derivedData: "yes" },
      endUserExposure: "server-only",
      personalData: false,
      cookies: false,
    });
    // The host accepts it with the manifest rules of this integration.
    expect(validateDataSource(ds, manifest.domains).valid).toBe(true);

    const roads = dataSource(NDW);
    expect(roads).toMatchObject({
      domain: "road-conditions",
      commercialUse: "yes",
      redistribution: { sourceData: "yes", derivedData: "yes" },
      providerCountry: "NL",
    });
    expect(roads).not.toHaveProperty("termsUrl");
    expect(roads).not.toHaveProperty("reviewedAt");
    expect(validateDataSource(roads, manifest.domains).valid).toBe(true);

    expect(dataSource(OSM).providerCountry).toBe("INT");
    const eu = ocSource({ region: "eu" });
    delete (eu as { country?: unknown }).country;
    expect(dataSource(eu).providerCountry).toBe("EU");
  });

  test("shows a captured custom definition without a mutable name lookup", () => {
    const licensing = {
      version: 1 as const,
      bindings: [
        {
          scope: "data" as const,
          subject: "TfL data",
          license: {
            kind: "custom" as const,
            namespace: "openconditions:licences",
            id: TFL_LICENSE,
            name: TFL_LICENSE_NAME,
          },
        },
      ],
    };
    const tfl = dataSource(ocSource({ license: TFL_LICENSE, licensing }));
    expect(formatLicensing(tfl.licensing)).toBe(TFL_LICENSE_NAME);
    expect(validateDataSource(tfl, manifest.domains).valid).toBe(true);
    const { licensing: defaultLicensing } = dataSource(ocSource());
    assert.isDefined(defaultLicensing);
    expect(formatLicensing(defaultLicensing)).toBe("CC-BY-4.0");
  });

  test("share-alike makes a granted redistribution conditional; a terms note is a usage condition", () => {
    const osm = dataSource(
      ocSource({
        id: "osm-fuel",
        license: "ODbL-1.0",
        terms: { note: "Share-alike: a derived database is published under the ODbL" },
        rights: {
          redistribution: true,
          derivedRedistribution: true,
          commercialUse: true,
          attributionRequired: true,
          retention: true,
          shareAlike: true,
        },
        licensing: licensingFromDeclaration("ODbL-1.0", undefined),
      }),
    );
    expect(osm.redistribution).toEqual({ sourceData: "conditional", derivedData: "conditional" });
    expect(osm.usageConditions).toEqual([
      "Share-alike: a derived database is published under the ODbL",
      SHARE_ALIKE,
    ]);
    expect(osm).not.toHaveProperty("termsUrl");
    expect(validateDataSource(osm, manifest.domains).valid).toBe(true);

    // Share-alike does not grant a right the source denies or leaves unstated.
    const denied = dataSource(
      ocSource({
        rights: {
          ...ocSource().rights,
          redistribution: false,
          derivedRedistribution: null,
          shareAlike: true,
        },
      }),
    );
    expect(denied.redistribution).toEqual({ sourceData: "no", derivedData: "unknown" });
    expect(denied.usageConditions).toEqual([SHARE_ALIKE]);

    // Neither a note nor share-alike: no usage condition.
    expect(toDataSource(ocSource())).not.toHaveProperty("usageConditions");
  });

  test("maps the /sources entries OpenConditions serves, terms note and share-alike included", () => {
    const answer = sourcesAnswer as unknown as OcSourceList;
    expect(answer.scope).toBe("operator");
    const byId = new Map(answer.sources.map((s) => [s.id, dataSource(s)]));
    const tankerkoenig = byId.get("de-tankerkoenig-fuel");
    assert.isDefined(tankerkoenig);
    expect(tankerkoenig.usageConditions).toEqual([
      "API data must not be obtained or passed on by mineral oil companies, filling-station operators or IT providers working for them; a public API cannot exclude them",
    ]);
    expect(tankerkoenig).toMatchObject({
      url: "https://creativecommons.tankerkoenig.de",
      termsUrl: "https://creativecommons.tankerkoenig.de/",
      reviewedAt: "2026-10-03",
      providerCountry: "DE",
      redistribution: { sourceData: "no", derivedData: "yes" },
    });
    expect(byId.get("osm-fuel")?.usageConditions).toEqual([SHARE_ALIKE]);
    expect(byId.get("nl-ndw-events")).not.toHaveProperty("usageConditions");
    for (const ds of byId.values()) {
      expect(validateDataSource(ds, manifest.domains).valid, ds.sourceId).toBe(true);
    }
  });

  test("maps an OC parking feed to the parking-sites domain", () => {
    const parking = dataSource(
      ocSource({
        id: "de-bw-mobidata-parking",
        name: "MobiData BW ParkAPI car parking sites",
        domain: "parking",
        product: "parking",
        operator: "mobidata",
        accessMode: "bulk",
        restricted: false,
      }),
    );
    expect(parking).toMatchObject({ sourceId: "de-bw-mobidata-parking", domain: "parking-sites" });
    expect(validateDataSource(parking, manifest.domains).valid).toBe(true);
  });

  test("maps an OC hazards feed to the hazards domain", () => {
    const hazards = dataSource(
      ocSource({
        id: "usgs-quakes",
        name: "USGS earthquakes",
        domain: "hazards",
        product: "quakes",
        format: "usgs",
        operator: "usgs",
        region: "global",
        country: undefined,
        accessMode: "bulk",
        restricted: false,
      }),
    );
    expect(hazards).toMatchObject({ sourceId: "usgs-quakes", domain: "hazards" });
    expect(validateDataSource(hazards, manifest.domains).valid).toBe(true);
  });

  test("maps the OC weather, vehicles and border feeds to their own domains", () => {
    const listed = (conditionsSources.sources as unknown as OcSource[]).map((s) => dataSource(s));
    expect(listed.map((d) => [d.sourceId, d.domain])).toEqual([
      ["ca-cbsa-waits", "border-crossings"],
      ["fi-digitraffic-maintenance", "service-vehicles"],
      ["fi-digitraffic-weather", "road-weather"],
      ["us-cbp-waits", "border-crossings"],
    ]);
    for (const source of listed) {
      expect(validateDataSource(source, manifest.domains).valid).toBe(true);
      expect(source).toMatchObject({ endUserExposure: "server-only", commercialUse: "yes" });
    }
    expect(listed.find((d) => d.sourceId === "fi-digitraffic-weather")).toMatchObject({
      providerCountry: "FI",
      url: "https://www.digitraffic.fi/en/",
      attribution: "Source: Fintraffic / digitraffic.fi, license CC 4.0 BY",
      redistribution: { sourceData: "yes", derivedData: "yes" },
    });
  });

  test("maps an OC camera feed to the cameras domain with its image hosts as media hosts", () => {
    const cameras = dataSource(
      ocSource({
        id: "gb-eng-tfl-cameras",
        name: "TfL JamCams",
        domain: "cameras",
        product: "cameras",
        operator: "tfl",
        accessMode: "bulk",
        restricted: false,
        imageHosts: ["s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/"],
      }),
    );
    expect(cameras).toMatchObject({
      sourceId: "gb-eng-tfl-cameras",
      domain: "cameras",
      mediaHosts: ["s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/"],
      // Streams and players load in the browser after the user's consent.
      endUserExposure: "mixed",
    });
    expect(validateDataSource(cameras, manifest.domains).valid).toBe(true);

    // A camera feed without image hosts has none to admit; another domain never has any.
    const osm = dataSource(ocSource({ id: "osm-cameras", domain: "cameras" }));
    expect(osm).not.toHaveProperty("mediaHosts");
    expect(osm.endUserExposure).toBe("mixed");
    expect(toDataSource(ocSource())).toMatchObject({ endUserExposure: "server-only" });
  });

  test("a malformed imageHosts field costs the source its media hosts, not its listing", () => {
    const camera = (imageHosts: unknown) =>
      toDataSource(
        ocSource({ id: "gb-eng-tfl-cameras", domain: "cameras", imageHosts } as Partial<OcSource>),
      );
    expect(camera("tfl.gov.uk")).toMatchObject({ sourceId: "gb-eng-tfl-cameras" });
    expect(camera("tfl.gov.uk")).not.toHaveProperty("mediaHosts");
    expect(camera({ host: "tfl.gov.uk" })).not.toHaveProperty("mediaHosts");
    expect(camera([42, null, "tfl.gov.uk"])?.mediaHosts).toEqual(["tfl.gov.uk"]);
    expect(camera([42])).not.toHaveProperty("mediaHosts");
  });

  test("an image host the proxy would refuse costs its stills, never the source", () => {
    const camera = (imageHosts: string[]) =>
      dataSource(ocSource({ id: "gb-eng-tfl-cameras", domain: "cameras", imageHosts }));
    const listed = camera([
      "*.co.uk",
      "s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/",
      "s3-eu-west-1.amazonaws.com",
      "tfl.gov.uk",
    ]);
    expect(listed.mediaHosts).toEqual([
      "s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/",
      "tfl.gov.uk",
    ]);
    expect(validateDataSource(listed, manifest.domains).valid).toBe(true);

    const none = camera(["*.co.uk", "127.0.0.1"]);
    expect(none).not.toHaveProperty("mediaHosts");
    expect(validateDataSource(none, manifest.domains).valid).toBe(true);
  });

  test("the live sources hand out each source's media hosts", () => {
    const live = createLiveSources();
    live.update([
      {
        sourceId: "fi-digitraffic-cameras",
        url: "https://www.digitraffic.fi",
        mediaHosts: ["weathercam.digitraffic.fi"],
      },
      { sourceId: "osm-cameras", url: "https://www.openstreetmap.org/copyright" },
    ]);
    expect(live.mediaHosts("fi-digitraffic-cameras")).toEqual(["weathercam.digitraffic.fi"]);
    expect(live.mediaHosts("osm-cameras")).toEqual([]);
    expect(live.mediaHosts("unknown")).toEqual([]);
  });

  test("skips OC domains OMX has no domain for", () => {
    expect(toDataSource(ocSource({ domain: "ev" }))).toBeUndefined();
    expect(toDataSource(ocSource({ domain: "maritime" }))).toBeUndefined();
  });

  test("reads the permissions OpenConditions states over the declared rights", () => {
    const unchecked = ocSource({
      rights: { ...ocSource().rights, redistribution: true, commercialUse: true },
      permissions: {
        display: "unknown",
        redistribute: "unknown",
        derive: "unknown",
        retain: "unknown",
        commercial: "unknown",
      },
    });
    expect(toDataSource(unchecked)).toMatchObject({
      commercialUse: "unknown",
      redistribution: { sourceData: "unknown", derivedData: "unknown" },
    });
    const checked = ocSource({
      permissions: {
        display: "yes",
        redistribute: "no",
        derive: "yes",
        retain: "yes",
        commercial: "yes",
      },
    });
    expect(toDataSource(checked)).toMatchObject({
      commercialUse: "yes",
      redistribution: { sourceData: "no", derivedData: "yes" },
    });
  });

  test("an unclear display makes an otherwise commercial source grey area", () => {
    const source = ocSource({
      permissions: {
        display: "unknown",
        redistribute: "no",
        derive: "no",
        retain: "yes",
        commercial: "yes",
      },
    });
    expect(toDataSource(source)?.commercialUse).toBe("unknown");
  });

  test("lists no source whose display OpenConditions denies, in either scope", async () => {
    const hidden = ocSource({
      id: "de-hidden-fuel",
      restricted: false,
      permissions: {
        display: "no",
        redistribute: "no",
        derive: "no",
        retain: "no",
        commercial: "no",
      },
    });
    const http = fakeHttpClient(() => listOf(NDW, hidden));
    const ctx = createMockIntegrationContext({ id: "openconditions", http });
    const sync = startSourceSync(ctx, connectedClient(SERVICE, OPERATOR_TOKEN, http));
    await sync.first;
    sync.stop();
    expect(ctx.registered.dataSourceLists[0]?.map((d) => d.sourceId)).toEqual(["nl-ndw-events"]);
  });
});

describe("startSourceSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("supplies the sources at activation and refreshes them on the interval", async () => {
    let answer: unknown = listOf(NDW, ocSource({ domain: "ev", id: "de-x-ev" }));
    const http = fakeHttpClient((req) => (req.url === `${BASE_URL}/sources` ? answer : undefined));
    const client = connectedClient(SERVICE, OPERATOR_TOKEN, http);
    const ctx = createMockIntegrationContext({ id: "openconditions", http });

    const sync = startSourceSync(ctx, client, { intervalMs: 1000 });
    await sync.first;

    expect(ctx.registered.dataSourceLists).toHaveLength(1);
    expect(ctx.registered.dataSourceLists[0]?.map((d) => d.sourceId)).toEqual(["nl-ndw-events"]);

    answer = listOf(NDW, ocSource());
    await vi.advanceTimersByTimeAsync(1000);
    expect(ctx.registered.dataSourceLists).toHaveLength(2);
    expect(ctx.registered.dataSourceLists[1]?.map((d) => d.sourceId)).toEqual([
      "nl-ndw-events",
      "de-tankerkoenig-fuel",
    ]);

    sync.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ctx.registered.dataSourceLists).toHaveLength(2);
    expect(http.calls.every((c: FakeHttpRequest) => c.url === `${BASE_URL}/sources`)).toBe(true);
  });

  test("hands on the crowd credit /sources states beside the feeds, and its absence", async () => {
    const crowd = {
      id: "crowd",
      name: CROWD_CREDIT.name,
      license: "ODbL-1.0",
      licensing: CROWD_CREDIT.licensing,
      url: CROWD_CREDIT.url,
      rights: {},
    };
    let answer: unknown = { ...listOf(NDW), crowd };
    const http = fakeHttpClient((req) => (req.url === `${BASE_URL}/sources` ? answer : undefined));
    const ctx = createMockIntegrationContext({ id: "openconditions", http });
    const credits: unknown[] = [];
    const sync = startSourceSync(ctx, connectedClient(SERVICE, OPERATOR_TOKEN, http), {
      intervalMs: 1000,
      onCrowd: (credit) => credits.push(credit),
    });
    await sync.first;
    expect(credits).toEqual([CROWD_CREDIT]);
    // The crowd is no feed: it is not supplied to the host as a data source.
    expect(ctx.registered.dataSourceLists[0]?.map((d) => d.sourceId)).toEqual(["nl-ndw-events"]);

    // A link that is no web URL is left out; a credit without a licence is none.
    answer = { ...listOf(NDW), crowd: { ...crowd, url: "javascript:alert(1)" } };
    await vi.advanceTimersByTimeAsync(1000);
    const { url: _url, ...unlinked } = CROWD_CREDIT;
    expect(credits[1]).toEqual(unlinked);
    answer = { ...listOf(NDW), crowd: { ...crowd, licensing: undefined } };
    await vi.advanceTimersByTimeAsync(1000);
    answer = listOf(NDW);
    await vi.advanceTimersByTimeAsync(1000);
    expect(credits.slice(2)).toEqual([undefined, undefined]);
    sync.stop();
  });

  test("in the public scope it lists only the sources that scope serves", async () => {
    const publicHttp = fakeHttpClient(() => publicListOf(NDW, ocSource()));
    const publicCtx = createMockIntegrationContext({ id: "openconditions", http: publicHttp });
    const publicSync = startSourceSync(publicCtx, connectedClient(SERVICE, null, publicHttp));
    await publicSync.first;
    publicSync.stop();
    // A restricted source's records are never served in the public scope.
    expect(publicCtx.registered.dataSourceLists[0]?.map((d) => d.sourceId)).toEqual([
      "nl-ndw-events",
    ]);

    const http = fakeHttpClient(() => listOf(NDW, ocSource()));
    const operatorCtx = createMockIntegrationContext({ id: "openconditions", http });
    const operatorSync = startSourceSync(
      operatorCtx,
      connectedClient(SERVICE, OPERATOR_TOKEN, http),
    );
    await operatorSync.first;
    operatorSync.stop();
    expect(operatorCtx.registered.dataSourceLists[0]?.map((d) => d.sourceId)).toEqual([
      "nl-ndw-events",
      "de-tankerkoenig-fuel",
    ]);
  });

  test("a token OpenConditions does not hold credits no restricted source", async () => {
    // OpenConditions without a token configured answers a bearer read in the
    // public scope, so the restricted sources' records never arrive.
    const http = fakeHttpClient(() => publicListOf(NDW, ocSource(), OSM));
    const ctx = createMockIntegrationContext({ id: "openconditions", http });
    const sync = startSourceSync(ctx, connectedClient(SERVICE, OPERATOR_TOKEN, http));
    await sync.first;
    sync.stop();
    expect(ctx.registered.dataSourceLists[0]?.map((d) => d.sourceId)).toEqual(["nl-ndw-events"]);
  });

  test("an answer without its scope is malformed and keeps the last list", async () => {
    let answer: unknown = listOf(NDW, ocSource());
    const http = fakeHttpClient(() => answer);
    const ctx = createMockIntegrationContext({ id: "openconditions", http });
    const sync = startSourceSync(ctx, connectedClient(SERVICE, OPERATOR_TOKEN, http), {
      intervalMs: 1000,
    });
    await sync.first;
    expect(ctx.registered.dataSourceLists).toHaveLength(1);

    const { scope: _scope, ...unscoped } = listOf(NDW, ocSource());
    answer = unscoped;
    await vi.advanceTimersByTimeAsync(1000);
    answer = { ...listOf(NDW, ocSource()), scope: "everyone" };
    await vi.advanceTimersByTimeAsync(1000);
    expect(ctx.registered.dataSourceLists).toHaveLength(1);
    sync.stop();
  });

  test("an unreachable OC leaves the last good list in place and retries", async () => {
    let up = true;
    const http = fakeHttpClient((req) => {
      if (!up) throw new Error("connect ECONNREFUSED");
      return req.url === `${BASE_URL}/sources` ? listOf(NDW) : undefined;
    });
    const client = connectedClient(SERVICE, null, http);
    const ctx = createMockIntegrationContext({ id: "openconditions", http });

    const sync = startSourceSync(ctx, client, { intervalMs: 1000, retryMs: 100 });
    await sync.first;
    expect(ctx.registered.dataSourceLists).toHaveLength(1);

    up = false;
    await vi.advanceTimersByTimeAsync(1000);
    const callsWhileDown = http.calls.length;
    // A failed read keeps the list and retries sooner than the interval.
    await vi.advanceTimersByTimeAsync(100);
    expect(http.calls.length).toBe(callsWhileDown + 1);
    expect(ctx.registered.dataSourceLists).toHaveLength(1);

    // A malformed answer is a failure too.
    up = true;
    const malformed = fakeHttpClient(() => ({ sources: "nope" }));
    const ctx2 = createMockIntegrationContext({ id: "openconditions", http: malformed });
    const sync2 = startSourceSync(ctx2, connectedClient(SERVICE, null, malformed), {
      intervalMs: 1000,
    });
    await sync2.first;
    expect(ctx2.registered.dataSourceLists).toHaveLength(0);
    sync2.stop();

    await vi.advanceTimersByTimeAsync(100);
    expect(ctx.registered.dataSourceLists).toHaveLength(2);
    expect(ctx.registered.dataSourceLists[1]?.map((d) => d.sourceId)).toEqual(["nl-ndw-events"]);
    sync.stop();
  });
});

describe("startSourceSync logging", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function recordingLog() {
    const lines: { level: string; message: string }[] = [];
    const at =
      (level: string) =>
      (message: string): void => {
        lines.push({ level, message });
      };
    return {
      lines,
      log: { info: at("info"), warn: at("warn"), error: at("error"), debug: at("debug") },
    };
  }

  test("logs an outage once and its recovery once", async () => {
    let up = false;
    const http = fakeHttpClient(() => {
      if (!up) throw new Error("connect ECONNREFUSED");
      return listOf(NDW);
    });
    const { lines, log } = recordingLog();
    const ctx = createMockIntegrationContext({ id: "openconditions", http, log });
    const sync = startSourceSync(ctx, connectedClient(SERVICE, null, http), {
      intervalMs: 1000,
      retryMs: 100,
    });
    await sync.first;
    await vi.advanceTimersByTimeAsync(500);
    const outages = lines.filter((l) => l.level === "warn" && /\/sources/.test(l.message));
    expect(outages).toHaveLength(1);
    expect(outages[0]?.message).toMatch(/ECONNREFUSED/);

    up = true;
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(3000);
    const recoveries = lines.filter(
      (l) => l.level === "info" && /recovered|readable/i.test(l.message),
    );
    expect(recoveries).toHaveLength(1);
    expect(lines.filter((l) => l.level === "warn")).toHaveLength(1);
    sync.stop();
  });

  test("logs the entries it skips, once per read, naming them", async () => {
    const broken = { ...ocSource({ id: "de-broken-fuel" }) } as Partial<OcSource>;
    delete broken.rights;
    const http = fakeHttpClient(() =>
      listOf(NDW, ocSource({ id: "de-x-ev", domain: "ev", restricted: false }), broken as OcSource),
    );
    const { lines, log } = recordingLog();
    const ctx = createMockIntegrationContext({ id: "openconditions", http, log });
    const sync = startSourceSync(ctx, connectedClient(SERVICE, null, http), {
      intervalMs: 1000,
    });
    await sync.first;
    expect(ctx.registered.dataSourceLists[0]?.map((d) => d.sourceId)).toEqual(["nl-ndw-events"]);
    const invalid = lines.filter((l) => l.level === "warn");
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.message).toMatch(/de-broken-fuel/);
    const unmapped = lines.filter((l) => /de-x-ev/.test(l.message));
    expect(unmapped).toHaveLength(1);
    expect(unmapped[0]?.level).toBe("debug");
    expect(unmapped[0]?.message).toMatch(/no OpenMapX domain/);

    await vi.advanceTimersByTimeAsync(1000);
    expect(lines.filter((l) => /de-broken-fuel/.test(l.message))).toHaveLength(2);
    sync.stop();
  });
});

describe("data-flow disclosures", () => {
  test("describe the domain's flows without naming a source, which the instance decides", () => {
    for (const strings of [stringsEn, stringsDe]) {
      for (const [key, flow] of Object.entries(strings.dataSources)) {
        expect(flow.dataSent, key).not.toMatch(
          /Tankerk|OpenStreetMap|E-Control|MTS-K|NDW|Autobahn|Overpass/i,
        );
      }
    }
    expect(stringsEn.dataSources["domain:fuel-stations"].dataSent).toMatch(/API key/);
    expect(stringsEn.dataSources["domain:road-conditions"].dataSent).toMatch(/grid cells/);
  });
});

describe("createLiveSources", () => {
  test("is not ready and lists nothing until the first list arrives", () => {
    const live = createLiveSources();
    expect(live.ready).toBe(false);
    expect(live.has("nl-ndw-events")).toBe(false);

    live.update([dataSource(NDW), dataSource(ocSource())]);
    expect(live.ready).toBe(true);
    expect(live.has("nl-ndw-events")).toBe(true);
    expect(live.link("de-tankerkoenig-fuel")).toBe("https://creativecommons.tankerkoenig.de");

    live.update([dataSource(NDW)]);
    expect(live.has("de-tankerkoenig-fuel")).toBe(false);
    expect(live.link("de-tankerkoenig-fuel")).toBeUndefined();
  });

  test("lists the crowd only while the list states its credit", () => {
    const live = createLiveSources();
    live.updateCrowd(CROWD_CREDIT);
    expect(live.has("crowd")).toBe(false);

    live.update([dataSource(NDW)]);
    expect(live.has("crowd")).toBe(true);
    expect(live.crowd()).toEqual(CROWD_CREDIT);
    expect(live.crowd()).not.toBe(live.crowd());

    live.updateCrowd(undefined);
    expect(live.has("crowd")).toBe(false);
    expect(live.crowd()).toBeUndefined();
  });

  test("captures self-contained licence definitions independently of later source lists", () => {
    const licensing = {
      version: 1 as const,
      bindings: [
        {
          scope: "data" as const,
          subject: "TfL data",
          license: {
            kind: "custom" as const,
            namespace: "openconditions:licences",
            id: TFL_LICENSE,
            name: TFL_LICENSE_NAME,
          },
        },
      ],
    };
    const live = createLiveSources();
    live.update([dataSource(ocSource({ licensing }))]);
    assert.isDefined(live.captureCredits);
    const captured = live.captureCredits();
    live.update([]);
    expect(captured.contributors("de-tankerkoenig-fuel")?.[0]?.licensing).toEqual(licensing);
  });
});

describe("setup", () => {
  test("registers the providers even when OC is unreachable", async () => {
    const http = fakeHttpClient(() => {
      throw new Error("connect ECONNREFUSED");
    });
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      requiredServices: INGEST,
    });
    await setup(ctx);
    expect(ctx.registered.roadConditions).toHaveLength(1);
    expect(ctx.registered.fuelStations).toHaveLength(1);
    expect(ctx.registered.parkingSites).toHaveLength(1);
    expect(ctx.registered.dataSourceLists).toHaveLength(0);

    // Without a list nothing can be gated, so nothing is served.
    const callsBefore = http.calls.length;
    const [road] = ctx.registered.roadConditions;
    const [fuel] = ctx.registered.fuelStations;
    const [parking] = ctx.registered.parkingSites;
    assert.isDefined(road);
    assert.isDefined(fuel);
    assert.isDefined(parking);
    assert.isDefined(road.getRoutingEvents);
    assert.isDefined(road.getFlow);
    expect(await parking.searchSites(BBOX)).toEqual({ sites: [], partial: "unavailable" });
    expect(await parking.getSite("oc:feature:x")).toBeNull();
    expect(await road.getEvents(BBOX)).toEqual([]);
    await expect(road.getRoutingEvents(BBOX)).rejects.toThrow(/source list/);
    expect(await road.getFlow(BBOX)).toEqual([]);
    expect(await fuel.searchStations(BBOX)).toEqual({ stations: [], partial: "unavailable" });
    expect(await fuel.getStation("oc:feature:x")).toBeNull();
    expect(http.calls.length).toBe(callsBefore);
  });

  test("starts serving once the ingest service answers, without a reload", async () => {
    let sourceReads = 0;
    const http = fakeHttpClient((req) => {
      if (req.url.endsWith("/sources")) {
        sourceReads++;
        return sourceReads <= 2 ? httpStatus(503) : listOf(NDW, ocSource(), OSM);
      }
      if (req.url.endsWith("/situations")) return { records: [], next: null };
      if (req.url.endsWith("/segments/conditions.json")) {
        return { schema_version: 2, complete: true, conditions: [] };
      }
      return undefined;
    });
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      requiredServices: INGEST,
    });
    vi.useFakeTimers();
    try {
      const done = setup(ctx);
      await vi.advanceTimersByTimeAsync(3_000);
      await done;
      const [road] = ctx.registered.roadConditions;
      assert.isDefined(road);
      assert.isDefined(road.getRoutingEvents);
      await expect(road.getRoutingEvents(BBOX)).rejects.toThrow(/source list/);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(sourceReads).toBe(3);
      await expect(road.getRoutingEvents(BBOX)).resolves.toMatchObject({ complete: true });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a source the host refuses is served by neither provider", async () => {
    const ndwSituation = {
      id: "oc:situation:nl-ndw-events:a",
      class: "situation",
      kind: "closure",
      type: "closure",
      revision: 1,
      temporality: "live",
      planned: false,
      certainty: "observed",
      severity: { label: "major", source: "derived" },
      headline: [{ lang: "nl", text: "A2 dicht" }],
      validity: { status: "active", start: "2026-09-11T08:00:00Z" },
      effects: [],
      location: {
        geometry: { type: "Point", coordinates: [13.44, 52.53] },
        extent: "point",
        geometryOrigin: "source",
        fuzziness: "exact",
      },
      provenance: { origin: "feed", sourceId: "nl-ndw-events", attribution: { provider: "NDW" } },
      freshness: { fetchedAt: "2026-09-11T10:00:00.000Z" },
    };
    // No homepage, so no credit link: the host drops both entries.
    const answer = listOf({ ...NDW, homepage: "" }, ocSource(), { ...OSM, homepage: "" });
    const serve = (refused: boolean) =>
      fakeHttpClient((req) => {
        if (req.url === `${BASE_URL}/sources`) {
          return refused ? answer : listOf(NDW, ocSource(), OSM);
        }
        if (req.url === `${BASE_URL}/situations`) return { records: [ndwSituation], next: null };
        if (req.url === `${BASE_URL}/features`) return structuredClone(featuresResponse);
        return undefined;
      });
    const served = async (refused: boolean) => {
      const ctx = createMockIntegrationContext({
        id: "openconditions",
        http: serve(refused),
        manifest: manifest as unknown as IntegrationManifest,
        requiredServices: INGEST,
        secrets: OPERATOR_SECRETS,
      });
      await setup(ctx);
      const [road] = ctx.registered.roadConditions;
      const [fuel] = ctx.registered.fuelStations;
      assert.isDefined(road);
      assert.isDefined(fuel);
      const { stations } = await fuel.searchStations(BBOX);
      return {
        events: (await road.getEvents(BBOX)).map((e) => e.id),
        credited: new Set(stations.flatMap((s) => s.attributions.map((a) => a.sourceId))),
      };
    };

    const accepted = await served(false);
    expect(accepted.events).toEqual(["oc:situation:nl-ndw-events:a"]);
    expect(accepted.credited.has("osm-fuel")).toBe(true);

    const refused = await served(true);
    expect(refused.events).toEqual([]);
    expect(refused.credited.has("osm-fuel")).toBe(false);
    expect(refused.credited.has("de-tankerkoenig-fuel")).toBe(true);
  });

  test("fuel credits link to the source homepage from the live list", async () => {
    const http = fakeHttpClient((req) => {
      if (req.url === `${BASE_URL}/sources`) return listOf(NDW, ocSource(), OSM);
      if (req.url === `${BASE_URL}/features`) return structuredClone(featuresResponse);
      return undefined;
    });
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      manifest: manifest as unknown as IntegrationManifest,
      requiredServices: INGEST,
      secrets: OPERATOR_SECRETS,
    });
    await setup(ctx);
    expect(ctx.registered.dataSourceLists).toHaveLength(1);
    const [provider] = ctx.registered.fuelStations;

    assert.isDefined(provider);
    const [station] = (await provider.searchStations(BBOX)).stations;
    assert.isDefined(station);

    expect(station.attributions.find((a) => a.sourceId === "osm-fuel")).toMatchObject({
      name: "© OpenStreetMap contributors",
      url: "https://www.openstreetmap.org/copyright",
    });
    expect(station.attributions.find((a) => a.sourceId === "de-tankerkoenig-fuel")?.url).toBe(
      "https://creativecommons.tankerkoenig.de",
    );
  });

  test("a record retains its captured licence independently of the current source list", async () => {
    const LICENSE = "LicenseRef-Tankerkoenig-Terms";
    const NAME = "Tankerkönig terms of use";
    const answer = structuredClone(featuresResponse) as unknown as {
      records: { provenance: { attribution: Record<string, unknown> } }[];
    };
    const [record] = answer.records;
    assert.isDefined(record);
    const attribution = record.provenance.attribution;
    const http = fakeHttpClient((req) => {
      if (req.url === `${BASE_URL}/sources`) {
        return listOf(
          NDW,
          ocSource({
            license: LICENSE,
            licensing: {
              version: 1,
              bindings: [
                {
                  scope: "data",
                  subject: "Data",
                  license: { kind: "custom", namespace: "test:terms", id: LICENSE, name: NAME },
                },
              ],
            },
          }),
          {
            ...OSM,
          },
        );
      }
      if (req.url === `${BASE_URL}/features`) return answer;
      return undefined;
    });
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      manifest: manifest as unknown as IntegrationManifest,
      requiredServices: INGEST,
      secrets: OPERATOR_SECRETS,
    });
    await setup(ctx);
    const [provider] = ctx.registered.fuelStations;

    assert.isDefined(provider);
    const [station] = (await provider.searchStations(BBOX)).stations;
    assert.isDefined(station);

    expect(station.attributions.find((a) => a.sourceId === "de-tankerkoenig-fuel")).toMatchObject({
      licensing: attribution.licensing,
    });
    // An SPDX id stays as it is, whatever name the list gives it.
    const osmLicensing = station.attributions.find((a) => a.sourceId === "osm-fuel")?.licensing;
    assert.isDefined(osmLicensing);
    expect(formatLicensing(osmLicensing)).toBe("ODbL-1.0");
  });
});
