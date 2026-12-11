import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { crc32, deflateSync } from "node:zlib";
import { createAttentionFixture } from "./admin-attention-fixtures.mts";
import {
  HEALTH_REPORT_ID,
  HEALTH_STATES,
  healthFixture,
  healthReport,
} from "./admin-health-fixtures.mts";
import {
  createNotificationsFixture,
  notificationState,
  notificationsOverview,
} from "./admin-notifications-fixtures.mts";
import { installedUiCapabilities, installedUiPayload } from "./installed-ui-payload.mts";

/**
 * A minimal Mapbox Vector Tile encoder for the browser journeys.
 *
 * Every tile is the same synthetic geometry, so the fixtures carry no map data
 * and no licence: one `water` polygon covering the whole tile. The OpenMapX
 * style paints that layer a known colour, which a journey can read back from
 * the canvas to prove the basemap actually rendered.
 */

const EXTENT = 4096;

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  bytes.push(rest);
  return bytes;
}

function zigzag(value: number): number {
  return (value << 1) ^ (value >> 31);
}

function key(field: number, wireType: number): number[] {
  return varint((field << 3) | wireType);
}

function lengthDelimited(field: number, payload: number[]): number[] {
  return [...key(field, 2), ...varint(payload.length), ...payload];
}

function packed(field: number, values: number[]): number[] {
  return lengthDelimited(
    field,
    values.flatMap((value) => varint(value)),
  );
}

function command(id: number, count: number): number {
  return (id & 0x7) | (count << 3);
}

/**
 * Ring commands for a square slightly larger than the tile, so tile seams never
 * show. Clockwise in tile coordinates, as the spec requires for exterior rings.
 */
function squareGeometry(): number[] {
  const min = -64;
  const max = EXTENT + 64;
  const points: [number, number][] = [
    [min, min],
    [max, min],
    [max, max],
    [min, max],
  ];
  const geometry: number[] = [];
  let cursorX = 0;
  let cursorY = 0;
  points.forEach(([x, y], index) => {
    if (index === 0) geometry.push(command(1, 1));
    if (index === 1) geometry.push(command(2, points.length - 1));
    geometry.push(zigzag(x - cursorX), zigzag(y - cursorY));
    cursorX = x;
    cursorY = y;
  });
  geometry.push(command(7, 1));
  return geometry;
}

const POLYGON = 3;

function encodeVectorTile(): Uint8Array {
  const feature = [
    ...key(1, 0),
    ...varint(1),
    ...key(3, 0),
    ...varint(POLYGON),
    ...packed(4, squareGeometry()),
  ];
  const name = [...new TextEncoder().encode("water")];
  const layer = [
    ...key(15, 0),
    ...varint(2),
    ...lengthDelimited(1, name),
    ...lengthDelimited(2, feature),
    ...key(5, 0),
    ...varint(EXTENT),
  ];
  return Uint8Array.from(lengthDelimited(3, layer));
}

/** A 256 px PNG of one colour. */
function solidPng([red, green, blue]: readonly [number, number, number]): Uint8Array {
  const size = 256;
  const row = [0, ...Array.from({ length: size }, () => [red, green, blue]).flat()];
  const pixels = Buffer.from(Array.from({ length: size }, () => row).flat());
  const chunk = (type: string, data: Buffer) => {
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * The fixture API. It answers on the origin the production build falls back to
 * when no API URL was baked in, so any `pnpm --filter @openmapx/web build` can be tested.
 * Unknown paths answer 404 and are logged, so a missing fixture shows up in the
 * run output instead of hiding behind a retry.
 */
const port = Number(process.env.FIXTURE_PORT ?? 3001);
const origin = `http://127.0.0.1:${port}`;
/** Where a browser reaches this server; a gateway in front of it sets its own. */
const publicOrigin = process.env.FIXTURE_PUBLIC_ORIGIN ?? origin;

/**
 * `FIXTURE_API_STATUS`, the status `/api/status` answers instead of a normal
 * status, or `undefined` when unset. Anything but an HTTP error status stops
 * the server here instead of failing on the first request.
 */
function fixtureApiStatus(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const status = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new Error(
      `FIXTURE_API_STATUS must be an HTTP error status from 400 to 599, not ${JSON.stringify(raw)}.`,
    );
  }
  return status;
}
const apiStatusOverride = fixtureApiStatus(process.env.FIXTURE_API_STATUS);

/** Select a deterministic Health page with FIXTURE_HEALTH_STATE; the default includes a report. */
const healthState = process.env.FIXTURE_HEALTH_STATE ?? "report";
if (!HEALTH_STATES.some((state) => state === healthState))
  throw new Error(`FIXTURE_HEALTH_STATE must be one of ${HEALTH_STATES.join(", ")}.`);

type Body = string | Uint8Array | object | null;
type Answer = {
  status?: number;
  body: Body;
  contentType?: string;
  nosniff?: boolean;
  downloadName?: string;
};
type Route = (url: URL) => Answer;

const json = (body: Body, status = 200) => ({ status, body });

/** Every satellite tile is this colour, so a journey can tell the imagery is drawn. */
const SATELLITE_RGB = [34, 85, 51] as const;

/** The one searchable place. Synthetic: a name and a point, no provider data. */
const FIXTURE_PLACE = {
  id: "fixture-harbour",
  label: "Fixture Harbour, Testport",
  name: "Fixture Harbour",
  coordinates: [13.405, 52.52],
  type: "poi",
  confidence: 1,
  contributors: [],
};

function haversineMeters(a: [number, number], b: [number, number]): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_378_137 * Math.asin(Math.sqrt(h));
}

/**
 * A route straight through the requested waypoints. Two-point requests keep the
 * historical 4.2 km / 14 min shape; multi-stop requests split into one leg per
 * pair with geometry-derived distances and an intermediate arrive step.
 */
function directions(url: URL) {
  const waypoints = (url.searchParams.get("waypoints") ?? "")
    .split(";")
    .map((pair) => pair.split(",").map(Number) as [number, number]);
  const step = (
    instruction: string,
    at: [number, number],
    type: string,
    coordinates: [number, number][] = [at],
  ) => ({
    contributors: [],
    instruction,
    distance: 0,
    duration: 0,
    coordinates,
    maneuver: { type },
  });
  const [start] = waypoints;
  const end = waypoints.at(-1);
  if (!start || !end) throw new Error("A fixture route needs a start and an end");
  const mode = url.searchParams.get("mode") ?? "driving";

  if (waypoints.length <= 2) {
    const steps = [
      { ...step("Head east", start, "depart"), distance: 4200, duration: 840 },
      step("You have arrived", end, "arrive"),
    ];
    const leg = { contributors: [], distance: 4200, duration: 840, geometry: waypoints, steps };
    return {
      waypoints,
      activeRouteIndex: 0,
      provider: "fixture",
      routes: [
        {
          contributors: [],
          distance: 4200,
          duration: 840,
          geometry: waypoints,
          legs: [leg],
          steps,
          mode,
        },
      ],
    };
  }

  const legs = waypoints.slice(0, -1).map((from, index) => {
    const to = waypoints[index + 1];
    if (!to) throw new Error("Missing next waypoint");
    const distance = Math.max(1, Math.round(haversineMeters(from, to)));
    const duration = Math.max(1, Math.round(distance / 10));
    const departInstruction = index === 0 ? "Head east" : `Continue after stop ${index}`;
    const arriveInstruction =
      index < waypoints.length - 2 ? `Arrive at stop ${index + 1}` : "You have arrived";
    const legSteps = [
      {
        ...step(departInstruction, from, "depart", [from, to]),
        distance,
        duration,
      },
      step(arriveInstruction, to, "arrive", [to]),
    ];
    return {
      contributors: [],
      distance,
      duration,
      geometry: [from, to] as [number, number][],
      steps: legSteps,
    };
  });
  const geometry = legs.flatMap((leg) => leg.geometry);
  const steps = legs.flatMap((leg) => leg.steps);
  const distance = legs.reduce((sum, leg) => sum + leg.distance, 0);
  const duration = legs.reduce((sum, leg) => sum + leg.duration, 0);
  return {
    waypoints,
    activeRouteIndex: 0,
    provider: "fixture",
    routes: [
      {
        contributors: [],
        distance,
        duration,
        geometry,
        legs,
        steps,
        mode,
      },
    ],
  };
}

const routes: Record<string, Route> = {
  "/api/integrations/routing/directions": (url) => json(directions(url)),
  "/api/integrations/routing/match": () =>
    json({ geometry: [], edges: [], points: [], mode: "driving" }),
  "/api/integrations/routing/navigation/alerts": () => json({ alerts: [] }),
  "/api/integrations/transit/planning-capabilities": () => json({ providers: [] }),
  "/api/integrations/road-conditions/events": () =>
    json({ type: "FeatureCollection", features: [] }),
  "/api/integrations/road-conditions/flow-along-route": () => json({ routes: [] }),
  "/api/integrations/geocoding/geocode/country": () => json({ countryCode: "de" }),
  "/api/integrations/geocoding/autocomplete": (url) =>
    json(
      (url.searchParams.get("q") ?? "").toLowerCase().startsWith("fixture")
        ? [{ ...FIXTURE_PLACE, sublabel: "Testport" }]
        : [],
    ),
  "/api/integrations/geocoding/geocode": (url) =>
    json(
      (url.searchParams.get("q") ?? "").toLowerCase().startsWith("fixture") ? [FIXTURE_PLACE] : [],
    ),
  "/api/integrations/geocoding/geocode/reverse": () => json(null),
  "/api/integrations/reviews/aggregate": () =>
    json({
      aggregate: {
        contributors: [],
        count: 0,
        opinionCount: 0,
        positiveCount: 0,
        confirmedCount: 0,
        quality: 0,
        stars: 0,
      },
    }),
  "/api/integrations/weather/current": (url) =>
    json({
      contributors: [],
      location: [Number(url.searchParams.get("lng")), Number(url.searchParams.get("lat"))],
      current: { temperature: 12, weatherCode: 1, isDay: true, time: "2026-06-01T12:00:00Z" },
      source: "fixture",
    }),
  "/api/integrations/poi-search/search": () => json({ results: [], partial: false }),
  "/api/integrations/poi-search/preset-suggest": () => json({ matches: [] }),
  "/api/integrations/poi-search/brand-suggest": () => json({ matches: [] }),
  "/api/integrations/search-suggestions/search": () =>
    json({ suggestions: [], attributions: [], partial: false }),
  "/api/map-config": () =>
    json({
      hostedBasemapProvider: "auto",
      maptilerConfigured: false,
      selfHostedTilesUrl: "",
      selfHostedGlyphsUrl: "",
      streetDetailTilesUrl: "",
    }),
  "/api/auth/get-session": () => json(null),
  // `FIXTURE_API_STATUS=502` answers as Traefik does for a stopped API, so the
  // update maintenance page shows when the web app has a status file to read.
  "/api/status": () =>
    apiStatusOverride !== undefined
      ? {
          status: apiStatusOverride,
          body: "Bad Gateway",
          contentType: "text/plain",
        }
      : json({
          timestamp: "2026-06-01T12:00:00.000Z",
          snapshotAgeMs: 0,
          stale: false,
          unavailable: false,
          services: [],
        }),
  "/api/capabilities": () =>
    json(
      process.env.FIXTURE_INSTALLED_UI === "1"
        ? installedUiCapabilities()
        : { services: {}, features: { osmContributions: false } },
    ),
  "/api/integrations": () =>
    json(
      process.env.FIXTURE_INSTALLED_UI === "1"
        ? installedUiPayload()
        : {
            integrations: [],
            frameworkStrings: {},
            disclosures: [],
            safeMode: false,
            revision: "0".repeat(64),
          },
    ),
  "/api/integrations/data-source": () => json({ sources: [] }),
  "/api/integrations/poi-search/chip-translations": () => json({ translations: {} }),
  "/api/street-level-imagery/providers": () => json([]),
  "/api/mapterhorn/tiles.json": () =>
    json({
      tilejson: "3.0.0",
      tiles: [`${publicOrigin}/api/mapterhorn/{z}/{x}/{y}.png`],
      minzoom: 0,
      maxzoom: 12,
      tileSize: 256,
    }),
  "/tiles/data/openmapx.json": () =>
    json({
      tilejson: "3.0.0",
      tiles: [`${publicOrigin}/tiles/data/openmapx/{z}/{x}/{y}.pbf`],
      minzoom: 0,
      maxzoom: 14,
    }),
};

/**
 * Static administration answers, shaped by the admin contracts (a unit test
 * checks each one), so admin pages render populated. The administrator is
 * signed in only for a browser that carries {@link ADMIN_COOKIE}; journeys
 * without it stay signed out.
 */
const baseAdminFixtures: Record<string, Body> = JSON.parse(
  readFileSync(new URL("./admin-fixtures.json", import.meta.url), "utf8"),
);

/**
 * `FIXTURE_UPDATE_STATE`, the state the Updates page renders: `none`,
 * `available`, `checking`, `updating`, `open` or `unreadable`, each a set of
 * answers in `admin-update-states.json` merged over the admin fixtures.
 * Unset, the admin fixtures answer as they are.
 */
const updateStates: Record<string, Record<string, object>> = JSON.parse(
  readFileSync(new URL("./admin-update-states.json", import.meta.url), "utf8"),
);
const updateState = process.env.FIXTURE_UPDATE_STATE ?? "";
if (updateState && !Object.hasOwn(updateStates, updateState))
  throw new Error(
    `FIXTURE_UPDATE_STATE must be one of ${Object.keys(updateStates).join(", ")}, not ${JSON.stringify(updateState)}.`,
  );

/** `base` with `overrides` merged in: objects field by field, anything else replaced. */
function mergeFixture(base: unknown, overrides: unknown): unknown {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isRecord(base) || !isRecord(overrides)) return overrides;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overrides))
    merged[key] = mergeFixture(base[key], value);
  return merged;
}

/**
 * `FIXTURE_BACKUP_STATE`, the state the Backups page renders: `empty`,
 * `normal`, `running` (a scheduled backup holds the slot), `stale`, `failed`
 * (the last run and the last prune failed), `unsafe` (corrupt entries, an
 * unsafe one among them, and an import leftover), `unavailable` (the agent
 * cannot list the store, so the list fails), `offhost` (an S3 target with
 * copies, one only on the target, a copy that needs a removed key and an
 * unreadable sidecar), `copy-failed` (the last copy and the last cleanup on
 * the target failed), `refused` (the target's check refused the bucket),
 * `unencrypted` (a target without backup recipients),
 * `recipients-unusable` (recipients the release cannot encrypt to), `no-target`,
 * `verify-passed` (the last weekly restore test passed, with the agent's
 * note), `verify-failed` (the newest backup's restore test failed),
 * `verify-running` (a restore test of the newest backup runs) or
 * `verify-off` (the weekly restore test is switched off), each a set of
 * answers in `admin-backup-states.json` merged over the admin fixtures.
 * Unset, the admin fixtures answer as they are, which is the `normal` state.
 */
const backupStates: Record<string, Record<string, object>> = JSON.parse(
  readFileSync(new URL("./admin-backup-states.json", import.meta.url), "utf8"),
);
const backupState = process.env.FIXTURE_BACKUP_STATE ?? "";
if (backupState && !Object.hasOwn(backupStates, backupState))
  throw new Error(
    `FIXTURE_BACKUP_STATE must be one of ${Object.keys(backupStates).join(", ")}, not ${JSON.stringify(backupState)}.`,
  );
/** In the `unavailable` state the list route fails as it does when the agent cannot list the store. */
const BACKUP_LIST_UNAVAILABLE = backupState === "unavailable";

const adminFixtures: Record<string, Body> = [
  updateState ? updateStates[updateState] : undefined,
  backupState ? backupStates[backupState] : undefined,
].reduce<Record<string, Body>>(
  (fixtures, overrides) =>
    overrides ? (mergeFixture(fixtures, overrides) as Record<string, Body>) : fixtures,
  baseAdminFixtures,
);
/**
 * `FIXTURE_NOTIFICATIONS_STATE`, the state the Notifications settings page
 * renders: `email-only` (the default), `webhook` (a webhook URL is set),
 * `test-sent` (the test reaches both channels), `test-failed` (the webhook
 * fails the test), `delivery-failing` (email delivery is failing, with its
 * attention item) or `mail-not-configured` (the group carries that notice).
 */
const notificationsState = notificationState(process.env.FIXTURE_NOTIFICATIONS_STATE);
const notificationsFixture = createNotificationsFixture(
  notificationsState,
  adminFixtures["/api/admin/settings"],
);
/** empty, mixed, acknowledged, critical or many; unset preserves the default overview items. */
const attentionFixture = createAttentionFixture(
  process.env.FIXTURE_ATTENTION_STATE,
  notificationsOverview(notificationsState, adminFixtures["/api/admin/overview"]),
);
/**
 * `FIXTURE_SERVICE_STATS=unavailable` answers every service's statistics with
 * 503, as the API does when the operations agent is busy or refuses the read.
 * Unset, a service with a statistics fixture answers it, measured 12 seconds
 * ago, and any other service has no reading (404).
 */
const serviceStatsState = process.env.FIXTURE_SERVICE_STATS ?? "";
if (serviceStatsState && serviceStatsState !== "unavailable")
  throw new Error(
    `FIXTURE_SERVICE_STATS must be unset or "unavailable", not ${JSON.stringify(serviceStatsState)}.`,
  );
const SERVICE_STATS_PATH = /^\/api\/admin\/services\/[a-z0-9-]+\/stats$/;
const SERVICE_STATS_AGE_MS = 12_000;

function serviceStats(pathname: string): Answer | undefined {
  if (!SERVICE_STATS_PATH.test(pathname)) return undefined;
  if (serviceStatsState === "unavailable")
    return json({ error: "Service statistics are unavailable" }, 503);
  const reading = adminFixtures[pathname];
  if (reading === undefined || typeof reading !== "object" || reading === null)
    return json({ error: "No statistics for this service" }, 404);
  return json({ ...reading, at: new Date(Date.now() - SERVICE_STATS_AGE_MS).toISOString() });
}

/** The stored warnings and errors the Application logs tab lists in its stored mode. */
const STORED_APP_LOGS = {
  entries: [
    {
      id: 88_412,
      level: "error",
      source: "jobs",
      message: "Transit feed import failed: upstream answered 503",
      time: 1_795_075_200_000,
      metadata: { feed: "de-vbb" },
    },
    {
      id: 88_377,
      level: "warn",
      source: "mail",
      message: "SMTP delivery took 12 s",
      time: 1_794_988_800_000,
    },
    {
      id: 87_903,
      level: "warn",
      source: "data-manager",
      message: "OSM extract is 9 days old",
      time: 1_794_643_200_000,
    },
  ],
  total: 3,
  sources: ["data-manager", "jobs", "mail"],
};
/** A service's Logs tab reads these lines, as the agent's redacted snapshot or stream. */
const SERVICE_LOGS_PATH = /^\/api\/admin\/services\/([a-z0-9-]+)\/logs$/;
const SERVICE_LOG_LINES = [
  "2026-12-11T10:00:00.000Z INFO  listening on :8080",
  "2026-12-11T10:00:02.418Z INFO  loaded 3 datasets",
  "2026-12-11T10:05:41.007Z WARN  slow request took 2.3 s token=[REDACTED]",
  "",
].join("\n");

const ADMIN_COOKIE = "openmapx-fixture-admin=1";
const SESSION_ROUTES = new Set(["/api/me", "/api/auth/get-session"]);

/** The installed integrations the fixtures ship files for, by id. */
const INSTALLED_UI_ROOTS = new Map<string, URL>([
  ["proof", new URL("./fixtures/installed-ui/", import.meta.url)],
  ["proof-broken", new URL("./fixtures/installed-ui-broken/", import.meta.url)],
]);
const INSTALLED_UI_TYPES: Record<string, string> = {
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

/** A file of an installed fixture integration, as the delivery route serves it. */
function installedUiFile(root: URL, relativePath: string): Answer | undefined {
  const contentType = INSTALLED_UI_TYPES[relativePath.slice(relativePath.lastIndexOf("."))];
  if (!contentType || relativePath.split("/").some((segment) => !segment || segment === ".."))
    return undefined;
  try {
    const body = readFileSync(new URL(relativePath, root));
    return { body: new Uint8Array(body), contentType, nosniff: true };
  } catch {
    return undefined;
  }
}

function resolve(url: URL, request: IncomingMessage): Answer | undefined {
  const attention = attentionFixture(url.pathname, request.method ?? "GET");
  if (attention) return attention;
  const notifications = notificationsFixture(url.pathname, request.method ?? "GET");
  if (notifications) return notifications;
  const health = healthFixture(healthState, url, request.method ?? "GET");
  if (health) return health;
  if (url.pathname === `/api/admin/system/diagnostics/${HEALTH_REPORT_ID}/report`)
    return {
      body: healthReport(),
      downloadName: "openmapx-diagnostics-fixture.json",
    };
  if (url.pathname === "/api/admin/logs" && url.searchParams.get("store") === "stored")
    return json(STORED_APP_LOGS);
  const serviceLogs = SERVICE_LOGS_PATH.exec(url.pathname);
  if (serviceLogs?.[1])
    return {
      body: SERVICE_LOG_LINES,
      contentType: "text/plain; charset=utf-8",
      ...(url.searchParams.get("download") === "true"
        ? { downloadName: `${serviceLogs[1]}-20261211T101530Z.log` }
        : {}),
    };
  if (BACKUP_LIST_UNAVAILABLE && url.pathname === "/api/admin/services/backups")
    return json({ error: "The operations agent cannot list the backup store" }, 503);
  const stats = serviceStats(url.pathname);
  if (stats) return stats;
  const adminFixture = adminFixtures[url.pathname];
  if (
    adminFixture !== undefined &&
    SESSION_ROUTES.has(url.pathname) &&
    request.headers.cookie?.includes(ADMIN_COOKIE)
  )
    return json(adminFixture);
  const route = routes[url.pathname];
  if (route) return route(url);
  if (adminFixture !== undefined && !SESSION_ROUTES.has(url.pathname)) return json(adminFixture);
  const installedFile = /^\/api\/integration-files\/([a-z0-9-]+)\/[a-f0-9]{64}\/(.+)$/.exec(
    url.pathname,
  );
  const installedRoot = installedFile?.[1] ? INSTALLED_UI_ROOTS.get(installedFile[1]) : undefined;
  if (installedRoot && installedFile?.[2]) return installedUiFile(installedRoot, installedFile[2]);
  if (url.pathname.startsWith("/tiles/data/openmapx/")) {
    return { body: encodeVectorTile(), contentType: "application/x-protobuf" };
  }
  if (/^\/api\/integrations\/data-source\/[a-z0-9-]+\/search$/.test(url.pathname)) {
    return json({
      data: [],
      attributions: [],
      freshness: { fetchedAt: new Date().toISOString(), hasRealtimeData: false, isStale: false },
    });
  }
  if (/^\/api\/integrations\/knowledge-[a-z-]+\/(tides|marine)$/.test(url.pathname)) {
    // No station or marine grid near the fixture place.
    return { status: 204, body: "" };
  }
  if (url.pathname.startsWith("/api/mapterhorn/")) {
    // Terrarium-encoded sea level: relief layers draw without a hill anywhere.
    return { body: solidPng([128, 0, 0]), contentType: "image/png" };
  }
  if (url.pathname.startsWith("/api/maptiler/tiles/satellite-v2/")) {
    return { body: solidPng(SATELLITE_RGB), contentType: "image/png" };
  }
  if (url.pathname.startsWith("/tiles/fonts/")) {
    // An empty glyph set: labels render without text, and nothing reports an error.
    return { body: new Uint8Array(), contentType: "application/x-protobuf" };
  }
  return undefined;
}

function send(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  body: Body,
  contentType = "application/json",
  nosniff = false,
  downloadName?: string,
): void {
  const allowedOrigin = request.headers.origin;
  response.writeHead(status, {
    "content-type": contentType,
    // What the admin API sends; contracts such as coverage require it.
    "cache-control": "private, no-store",
    ...(nosniff ? { "x-content-type-options": "nosniff" } : {}),
    ...(downloadName ? { "content-disposition": `attachment; filename="${downloadName}"` } : {}),
    ...(allowedOrigin
      ? {
          "access-control-allow-origin": allowedOrigin,
          "access-control-allow-credentials": "true",
          "access-control-allow-headers": request.headers["access-control-request-headers"] ?? "*",
          "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          vary: "origin",
        }
      : {}),
  });
  response.end(
    typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body),
  );
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", origin);
  if (request.method === "OPTIONS") {
    send(request, response, 204, "", "text/plain");
    return;
  }
  const answer = resolve(url, request);
  if (answer) {
    send(
      request,
      response,
      answer.status ?? 200,
      answer.body,
      answer.contentType,
      answer.nosniff,
      answer.downloadName,
    );
    return;
  }
  // Line breaks in a request target would forge extra log lines.
  const target = `${request.method} ${url.pathname}${url.search}`.replace(/\n|\r/g, "");
  console.log(`[fixture] unhandled ${target}`);
  send(request, response, 404, { error: "No fixture" });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[fixture] listening on ${origin}`);
});
