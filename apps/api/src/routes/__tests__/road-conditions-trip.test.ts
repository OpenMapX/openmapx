import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setup } from "@integrations/road-conditions";
import {
  buildRoadConditionDisplayGroups,
  buildRoadConditionFeatures,
} from "@integrations/road-conditions/display";
import { roadConditionFeatureToEvent } from "@openmapx/core";
import { createApiClient } from "@openmapx/core/navigation/api";
import type {
  HostIntegrationContext,
  LoadedIntegration,
  RoadConditionsProvider,
  RoadConditionUse,
} from "@openmapx/integration-framework";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GroundHazardService } from "../../../../../packages/navigation-session/src/ground/GroundHazardService";
import { GroundNavigationProcessor } from "../../../../../packages/navigation-session/src/ground/GroundNavigationProcessor";
import { applyGroundHazards } from "../../../../../packages/navigation-session/src/ground/groundHazards";
import {
  drivingAt,
  pointAt,
} from "../../../../../packages/navigation-session/src/ground/testing/straightRoad";
import {
  registerIntegrationRoute,
  registerIntegrationRouteDispatcher,
  resetIntegrationRoutes,
} from "../../integration-routes";

/**
 * What lies ahead, from the record a source published to the words a driver
 * hears: the provider of road situations, this API's `/events` over HTTP, the
 * trip's own request and the trip engine. Each of them is tested by itself;
 * here it is what they make of a situation together.
 *
 * The provider belongs to another repository. Its answers are recorded in
 * `fixtures/road-conditions-trip.json`. With `OPENMAPX_TEST_OPENCONDITIONS_DIR`
 * naming a checkout of OpenConditions whose integrations are installed, its own
 * provider reads the records below from a loopback server instead, and a
 * recording that differs fails. `UPDATE_ROAD_CONDITIONS_TRIP=1` writes a new one.
 */
vi.mock("../../utils/require-auth.js", () => ({
  requireAuth: vi.fn().mockRejectedValue(new Error("Unexpected authenticated call")),
}));

type Rec = Record<string, unknown>;
type Answer = Awaited<ReturnType<NonNullable<RoadConditionsProvider["getEventsFor"]>>>;
type Recording = Record<string, Partial<Record<RoadConditionUse, Answer>>>;

const checkout = process.env.OPENMAPX_TEST_OPENCONDITIONS_DIR;
const RECORDING = fileURLToPath(new URL("./fixtures/road-conditions-trip.json", import.meta.url));
const recorded: Recording = existsSync(RECORDING)
  ? JSON.parse(readFileSync(RECORDING, "utf8"))
  : {};

/** A Friday afternoon, 14:00 in Berlin, after the trips of the fixtures began. */
const NOW = Date.parse("2027-01-22T13:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();

const everyone = { kind: "all" };
const closes = (fields: Rec = {}) => ({
  id: "closure",
  kind: "closure",
  v: 1,
  scope: "road",
  applicability: everyone,
  compliance: "mandatory",
  normalization: "complete",
  ...fields,
});

/** A record as OpenConditions serves it, on the road from 1,900 m to 2,200 m. */
function record(local: string, over: Rec = {}, source = "de-events"): Rec {
  return {
    id: `oc:situation:${source}:${local}`,
    class: "situation",
    kind: "closure",
    type: "closure",
    revision: 1,
    temporality: "live",
    planned: false,
    certainty: "observed",
    severity: { label: "major" },
    validity: { status: "active" },
    effects: [closes()],
    location: { geometry: { type: "LineString", coordinates: [pointAt(1_900), pointAt(2_200)] } },
    freshness: { fetchedAt: iso(NOW), expiresAt: iso(NOW + 24 * HOUR) },
    ...over,
    provenance: {
      origin: "feed",
      sourceId: source,
      attribution: { provider: source },
      ...((over.provenance as Rec | undefined) ?? {}),
    },
  };
}
const hazard = (local: string, over: Rec) =>
  record(local, { effects: [], severity: { label: "critical" }, ...over }, "us-hazards");
const sentByPeer = {
  originChain: [{ instanceId: "peer.example", viaPeer: "peer.example", receivedAt: iso(NOW) }],
};
/** Every night from 21:00 to 05:00 in Berlin, 20:00 to 04:00 UTC. */
const nightly = {
  status: "active",
  start: "2027-01-18T00:00:00Z",
  end: "2027-01-31T00:00:00Z",
  periods: [
    {
      startDate: "2027-01-18",
      endDate: "2027-01-31",
      startTime: "21:00",
      duration: "PT8H",
      scheduleTimezone: "Europe/Berlin",
    },
  ],
};

interface Case {
  records: Rec[];
  /** For which uses a peer granted what it sent; display alone unless stated. */
  granted?: RoadConditionUse[];
  /** What the map shows, as `<local id>` with a mark for what it marks. */
  shown: string[];
  /** What the trip says and does at each instant, without asking again after the first. */
  drive: { atMs: number; de: string[]; en: string[]; rerouted: boolean }[];
}
const silent = (atMs = NOW) => ({ atMs, de: [], en: [], rerouted: false });
const closed = (atMs = NOW) => ({
  atMs,
  de: ["Sperrung in 385 m voraus. Straße gesperrt"],
  en: ["Road closure ahead in 385 m. Road closed"],
  rerouted: true,
});

const CASES: Record<string, Case> = {
  "a road closed now": { records: [record("now")], shown: ["now"], drive: [closed()] },
  "a closure announced for later": {
    records: [
      record("later", {
        temporality: "scheduled",
        planned: true,
        validity: { status: "planned", start: iso(NOW + 42 * 24 * HOUR) },
        freshness: { fetchedAt: iso(NOW), expiresAt: iso(NOW + 90 * 24 * HOUR) },
      }),
    ],
    shown: ["later (future)"],
    drive: [silent(), silent(NOW + HOUR), closed(NOW + 42 * 24 * HOUR)],
  },
  "a night closure by day, at nine and at five": {
    records: [record("night", { validity: nightly })],
    shown: ["night"],
    drive: [silent(), silent(NOW + 7 * HOUR - 1), closed(NOW + 7 * HOUR), silent(NOW + 15 * HOUR)],
  },
  "works that close the road at night alone": {
    records: [
      record("works", {
        kind: "roadworks",
        type: "works",
        effects: [closes({ validity: nightly })],
      }),
    ],
    shown: ["works"],
    drive: [
      {
        atMs: NOW,
        de: ["Baustelle in 385 m voraus"],
        en: ["Roadworks ahead in 385 m"],
        rerouted: false,
      },
      {
        atMs: NOW + 7 * HOUR,
        de: ["Baustelle in 385 m voraus. Straße gesperrt"],
        en: ["Roadworks ahead in 385 m. Road closed"],
        rerouted: true,
      },
    ],
  },
  "a ban that lorries alone have to follow": {
    records: [
      record("lorries", {
        kind: "restriction",
        type: "access",
        effects: [
          closes({
            id: "access",
            kind: "access",
            mode: "prohibited",
            applicability: {
              kind: "classes",
              include: [
                { class: "truck" },
                {
                  when: [
                    {
                      dimension: "gross_weight",
                      operator: "gt",
                      value: { value: 7_500, unit: "kg" },
                    },
                  ],
                },
              ],
            },
          }),
        ],
      }),
    ],
    shown: ["lorries"],
    drive: [silent()],
  },
  "a storm warning and an earthquake beside the road": {
    records: [
      hazard("storm", { kind: "alert", type: "thunderstorm" }),
      hazard("quake", { kind: "natural_hazard", type: "earthquake" }),
    ],
    shown: [],
    drive: [silent()],
  },
  "a closure that one user reported": {
    records: [
      record(
        "report",
        {
          evidence: { state: "self_reported", routingEligible: false },
          provenance: { origin: "crowd" },
        },
        "crowd",
      ),
    ],
    shown: ["report (unconfirmed)"],
    drive: [
      {
        atMs: NOW,
        de: ["Unbestätigte Meldung: Sperrung in 385 m voraus"],
        en: ["Unconfirmed report: Road closure ahead in 385 m"],
        rerouted: false,
      },
    ],
  },
  "a peer's closure granted for display": {
    records: [record("peer", { provenance: sentByPeer })],
    shown: ["peer"],
    drive: [silent()],
  },
  "a peer's closure granted for alerts as well": {
    records: [record("peer", { provenance: sentByPeer })],
    granted: ["display", "alerts"],
    shown: ["peer"],
    drive: [closed()],
  },
  "an own closure beside a peer's feed that nobody here can credit": {
    records: [record("own"), record("x", { provenance: sentByPeer }, "xx-unlisted")],
    granted: ["display", "alerts"],
    shown: ["own", "(partial)"],
    drive: [closed()],
  },
};

let current: Pick<Case, "records" | "granted"> = { records: [] };
/** OpenConditions' record API as far as the road read uses it. */
function answerOf(url: URL): unknown {
  if (url.pathname === "/segments/conditions.json")
    return { schema_version: 2, complete: true, conditions: [] };
  if (url.pathname !== "/situations") throw new Error(`unexpected ${url.pathname}`);
  const query = url.searchParams;
  const use = (query.get("use") ?? "display") as RoadConditionUse;
  const provenanceOf = (r: Rec) => r.provenance as Rec;
  const domainOf = (r: Rec) =>
    r.kind === "alert" || r.kind === "natural_hazard" ? "hazards" : "roads";
  const listed = current.records
    .filter((r) => !query.has("domain") || query.get("domain") === domainOf(r))
    .filter((r) => !provenanceOf(r).originChain || (current.granted ?? ["display"]).includes(use))
    .sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
  if (query.get("order") === "closures")
    listed.sort((a, b) => Number(b.kind === "closure") - Number(a.kind === "closure"));
  const from = Number(query.get("cursor") ?? 0);
  const to = from + Number(query.get("limit"));
  return { records: listed.slice(from, to), next: to < listed.length ? String(to) : null };
}

let upstream: Server | undefined;
let app: FastifyInstance;
let provider: RoadConditionsProvider;
let origin: string;
const fresh: Recording = {};
let playing = "";

/** The provider of the checkout, over HTTP, or what it answered when it was recorded. */
async function loadProvider(): Promise<RoadConditionsProvider> {
  const replay = async (use: RoadConditionUse): Promise<Answer> => {
    const answer = recorded[playing]?.[use];
    if (!answer) throw new Error(`no recording of ${playing} for ${use}`);
    return structuredClone(answer);
  };
  if (!checkout)
    return {
      id: "road-conditions-provider",
      getEvents: async () => {
        throw new Error("asked without a use");
      },
      getEventsFor: (use) =>
        current.records.length > 0 ? replay(use) : Promise.resolve({ events: [] }),
    };
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(answerOf(new URL(req.url ?? "/", "http://loopback"))));
  });
  upstream = server;
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const backend = (path: string) =>
    import(
      /* @vite-ignore */ join(checkout, "integrations/openconditions/src/backend", path)
    ) as Promise<Record<string, (...args: unknown[]) => never>>;
  const [client, sources, roads] = await Promise.all(
    ["client.ts", "sources.ts", "road-conditions/provider.ts"].map(backend),
  );
  const live = sources?.createLiveSources?.() as unknown as {
    update(list: object[]): void;
    updateCrowd(credit: object): void;
  };
  live.update(["de-events", "us-hazards"].map((sourceId) => ({ sourceId, url: "https://s.test" })));
  live.updateCrowd({ sourceId: "crowd", name: "Reports" });
  const http = {
    get: async (url: string, { params = {} }: { params?: Record<string, string> }) => {
      const res = await fetch(`${url}?${new URLSearchParams(params)}`);
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    },
  };
  const { port } = server.address() as AddressInfo;
  const real = roads?.createRoadConditionsProvider?.(
    client?.createOpenConditionsClient?.({ url: `http://127.0.0.1:${port}` }, null, http),
    live,
  ) as unknown as RoadConditionsProvider;
  const ask = real.getEventsFor?.bind(real);
  if (!ask) throw new Error("the provider of the checkout tells no uses apart");
  return {
    ...real,
    getEventsFor: async (use, bbox, query) => {
      const answer = await ask(use, bbox, query);
      if (current.records.length > 0 && playing) {
        fresh[playing] = { ...fresh[playing], [use]: JSON.parse(JSON.stringify(answer)) };
      }
      return answer;
    },
  };
}

beforeAll(async () => {
  provider = await loadProvider();
  app = Fastify();
  setup({
    registerHealthCheck: () => {},
    registerRoute: (
      method: string,
      path: string,
      handler: Parameters<typeof registerIntegrationRoute>[3],
      options: Parameters<typeof registerIntegrationRoute>[4],
    ) => registerIntegrationRoute("road-conditions", method, path, handler, options),
    cache: { withCache: (_key: string, _ttl: number, read: () => Promise<unknown>) => read() },
    getRoadConditionsPolicySnapshot: async () => ({ revision: "1", disallowedSourceIds: [] }),
    getProviderOrder: () => [],
    getIntegrationsByDomain: () => [
      { id: "provider", providers: new Map([["road-conditions", [provider]]]) },
    ],
    log: { warn() {}, error() {}, info() {}, debug() {} },
  } as unknown as HostIntegrationContext);
  registerIntegrationRouteDispatcher(
    app,
    new Map([["road-conditions", { id: "road-conditions", enabled: true } as LoadedIntegration]]),
  );
  origin = await app.listen({ port: 0, host: "127.0.0.1" });
});
afterAll(async () => {
  await app?.close();
  await new Promise<void>((done) => (upstream ? upstream.close(() => done()) : done()));
  resetIntegrationRoutes();
  if (checkout && process.env.UPDATE_ROAD_CONDITIONS_TRIP === "1")
    writeFileSync(RECORDING, `${JSON.stringify(fresh, null, 2)}\n`);
});
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  playing = "";
  current = { records: [] };
});

const local = (id: string) => id.split(":").at(-1);

/** What the map shows of the road, with what it marks a situation as and what it says is missing. */
async function shownOnMap() {
  const bbox = [pointAt(0)[0], 50, pointAt(9_000)[0], 51].join(",");
  const res = await fetch(`${origin}/api/integrations/road-conditions/events?bbox=${bbox}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    features: Parameters<typeof roadConditionFeatureToEvent>[0][];
    partial?: boolean;
    truncated?: boolean;
  };
  const events = body.features.flatMap((feature) => roadConditionFeatureToEvent(feature) ?? []);
  const markers = buildRoadConditionFeatures(buildRoadConditionDisplayGroups(events), "en", NOW)
    .filter(({ geometry }) => geometry.type === "Point")
    .map(({ properties }) => properties ?? {});
  return [
    ...markers.map(
      ({ _id, future, _unconfirmed }) =>
        `${local(_id)}${future ? " (future)" : ""}${_unconfirmed ? " (unconfirmed)" : ""}`,
    ),
    ...(body.partial ? ["(partial)"] : []),
    ...(body.truncated ? ["(more)"] : []),
  ];
}

const settings = { incidentAlerts: true, avoidIncidents: true, voiceEnabled: true };
/** A trip that asked about the road ahead twice: when it began, and since the situation is there. */
async function tripThatKnows(locale: "de" | "en", records: Rec[]) {
  const service = new GroundHazardService({ client: createApiClient({ baseUrl: origin }) });
  const ask = async (session: ReturnType<typeof drivingAt>) => {
    const outcome = await service.request(session);
    const next = outcome && applyGroundHazards(session, outcome, NOW)?.session;
    if (next?.kind !== "ground") throw new Error("no answer");
    return next;
  };
  current = { ...current, records: [] };
  const began = await ask({
    ...drivingAt(1_500, { settings, payload: { hazardsAsked: { atMs: NOW, bucket: 0 } } }),
    locale,
  });
  current = { ...current, records };
  return ask(began);
}

/** What the trip says and whether it asks for a way around, with a fresh position at `atMs`. */
function driveOn(session: Awaited<ReturnType<typeof tripThatKnows>>, atMs: number) {
  // Nobody is asked again: what the trip knows has to do.
  const held = { ...session.payload, hazardsAsked: { atMs, bucket: 0 } };
  const fix = { coords: pointAt(1_530), accuracy: 5, heading: 90, speed: 20, timestampMs: atMs };
  const before = session.lastAcceptedFix && {
    ...session.lastAcceptedFix,
    timestampMs: atMs - 1_000,
  };
  const { effects = [] } = new GroundNavigationProcessor().processFixes(
    { ...session, payload: held, ...(before && { lastAcceptedFix: before }) },
    [fix as never],
    atMs,
  );
  return {
    said: effects.flatMap((effect) => (effect.kind === "speak" ? [effect.text] : [])),
    rerouted: effects.some(({ kind }) => kind === "request-reroute"),
  };
}

describe.each(Object.entries(CASES))("%s", (name, { records, granted, shown, drive }) => {
  beforeEach(() => {
    playing = name;
    current = { records, ...(granted ? { granted } : {}) };
  });

  it("is shown for what it is", async () => {
    expect(await shownOnMap()).toEqual(shown);
  });

  it.each(["de", "en"] as const)("is said and acted on for what it is, in %s", async (locale) => {
    const session = await tripThatKnows(locale, records);
    const driven = drive.map(({ atMs }) => driveOn(session, atMs));
    expect(driven).toEqual(
      drive.map((expected) => ({ said: expected[locale], rerouted: expected.rerouted })),
    );
  });

  it.runIf(checkout && process.env.UPDATE_ROAD_CONDITIONS_TRIP !== "1")(
    "is what the recording holds",
    () => {
      expect(fresh[name]).toEqual(recorded[name]);
    },
  );
});

// What fits in one read is the provider's to decide, so this needs the provider itself.
describe.runIf(checkout)("more situations than one read takes", () => {
  const limits = Array.from({ length: 6_000 }, (_, i) =>
    record(
      `a${String(i).padStart(5, "0")}`,
      {
        kind: "restriction",
        type: "access",
        severity: { label: "critical" },
        effects: [
          closes({
            id: "access",
            kind: "access",
            mode: "prohibited",
            applicability: { kind: "classes", include: [{ class: "hgv" }] },
          }),
        ],
        location: {
          geometry: { type: "Point", coordinates: pointAt(100 + i, 500 + (i % 50) * 20) },
        },
      },
      "de-events",
    ),
  );
  const records = [...limits, record("zz-shut")];

  it("shows, says and acts on the closure among them, and says that there is more", async () => {
    current = { records };
    const shown = await shownOnMap();
    expect(shown).toContain("zz-shut");
    expect(shown.at(-1)).toBe("(more)");
    for (const locale of ["de", "en"] as const) {
      const session = await tripThatKnows(locale, records);
      expect(driveOn(session, NOW)).toEqual({ said: closed()[locale], rerouted: true });
    }
  });
});
