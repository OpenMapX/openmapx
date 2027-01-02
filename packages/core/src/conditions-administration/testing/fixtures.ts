import type { ConditionsFeedEndpoints } from "../../api/contracts/conditions-admin/common";
import type {
  Account,
  ChangePreview,
  Costs,
  Decision,
  FeedDetail,
  FeedView,
  InstanceStatus,
} from "../generated/models";
import feedAnswers from "./feeds.json" with { type: "json" };

/** Answers of an OpenConditions instance, cut down to what the tests and screenshots show. */
export const DIGESTS = {
  installed: "77a5ed818cb5ba9a7b03f08cb8e7b6df56e01253ecfdfb6910636314df58f4f9",
  staged: "1c0bd1a9f2e84a6fa06a24df7df4ec1a4bdb0a5cf7fbba0bb2e2f9e40cd7f611",
  previous: "5d41c6b4a5b0a6d1cbd01f1d2f74be6a44f3d4d0ab1c6ce5f4a0b1c2d3e4f5a6",
  preview: "3a652a38222f02509c9b7ea25cd7a5931ea1879340a4456fdc3830b0427502a8",
  importer: "9b1c2d3e4f5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff0",
} as const;

const feed = (id: string, name: string, over: Partial<FeedView> = {}): FeedView => ({
  id,
  name,
  domain: "roads",
  product: "events",
  operator: id.split("-")[1] ?? id,
  country: id.slice(0, 2).toUpperCase(),
  state: "not_selected",
  selected: false,
  version: "0.0",
  role: "primary",
  own: false,
  cadenceSec: 300,
  accessMode: "bulk",
  accounts: [],
  review: `r1.0.${id.length.toString(16).padStart(20, "0")}`,
  ...over,
});

type Settings = NonNullable<FeedDetail["settings"]>;
const selected = (
  state: FeedDetail["state"],
  settings: Partial<Settings> = {},
  more: Partial<FeedDetail> = {},
): Partial<FeedDetail> => ({
  state,
  selected: true,
  // Advances when it is stopped, as the service counts it.
  version: state === "paused" ? "1.3" : "1.2",
  role: settings.role ?? "primary",
  settings: {
    role: "primary",
    paused: state === "paused",
    cadence: {},
    options: {},
    ...settings,
  },
  ...more,
});
/**
 * Feeds as an OpenConditions ingest service describes them before anything is
 * decided: its answers to `GET /admin/v1/feeds/{id}` at commit 378edd40.
 */
const describedFeeds = feedAnswers as readonly FeedDetail[];
/** What was decided about the described feeds. The others are not selected. */
const DECIDED: Readonly<Record<string, Partial<FeedDetail>>> = {
  "fi-digitraffic-events": selected("approved"),
  "fi-fintraffic-flow": selected("paused", {}, { blocked: "paused" }),
  "nl-ndw-events": selected(
    "review_required",
    {},
    {
      changes: [
        { field: "terms.licence", was: "CC-BY-4.0", now: "CC0-1.0" },
        {
          field: "destinations",
          was: ["downloads.ndw.example", "opendata.ndw.nu"],
          now: ["opendata.ndw.nu"],
        },
      ],
    },
  ),
  "nl-ndw-flow": selected("approved", {
    role: "heavy",
    options: { outputs: ["speeds", "history"] },
  }),
  "osm-parking": selected("approved", { options: { perMinute: 20 } }),
  "sg-lta-events": selected("approved"),
};
const details: readonly FeedDetail[] = [
  ...describedFeeds.map((entry) => ({ ...entry, ...DECIDED[entry.id] })),
  feed("us-wzdx-archive-events", "Retired work zone archive", {
    state: "disabled",
    disabled: "The publisher ended this service.",
  }),
];

export const feedDetail = (id: string): FeedDetail | undefined =>
  details.find((entry) => entry.id === id);

/** What a list of feeds says of each: what a review covers and the settings stay out. */
export const feeds: readonly FeedView[] = details.map(
  ({ description: _, changes: __, choices: ___, settings: ____, ...view }) => view,
);

/** The feeds above, or `listed`, among as many as a real catalogue lists. */
export function manyFeeds(count: number, listed: readonly FeedView[] = feeds): FeedView[] {
  const domains = ["roads", "charging", "fuel", "parking", "hazards", "weather"];
  const more = Array.from({ length: Math.max(0, count - listed.length) }, (_, index) => {
    const country = ["AT", "CH", "ES", "FR", "IT", "SE"][index % 6] ?? "AT";
    const number = String(index + 1).padStart(3, "0");
    return feed(`${country.toLowerCase()}-region${number}-events`, `Regional feed ${number}`, {
      domain: domains[index % domains.length],
      country,
    });
  });
  return [...listed, ...more].sort((a, b) => (a.id < b.id ? -1 : 1));
}

const range = (
  low: number,
  high: number | undefined,
  basis: "declared" | "measured" | "unknown",
) => ({
  low,
  ...(high === undefined ? {} : { high }),
  basis,
});
const DAY = 86_400;
const feedCosts = (id: string, known: boolean, cadenceSec: number, urls: number) => ({
  id,
  polls: known ? 300 : 0,
  acquires: { what: "source" as const, coverage: [id.slice(0, 2).toUpperCase()] },
  lane: "small" as const,
  large: !known,
  expands: !known,
  ...(!known ? { qualification: "required" as const } : {}),
  cpuMs: range(0, undefined, "unknown"),
  cpuMsPerDay: range(0, undefined, "unknown"),
  peakMemoryBytes: range(0, undefined, "unknown"),
  peerEgressPerDay: range(0, 0, "declared"),
  bytesPerOutput: range(0, undefined, "unknown"),
  recoveryBytes: range(0, undefined, "unknown"),
  ageSec: range(0, cadenceSec, "declared"),
  recoverySec: known ? range(2, 9, "measured") : range(0, undefined, "unknown"),
  requestsPerDay: range((DAY / cadenceSec) * urls, (DAY / cadenceSec) * urls, "declared"),
  downloadPerDay: known ? range(1.9e8, 2.6e8, "measured") : range(0, undefined, "unknown"),
  databaseWritesPerDay: known ? range(3.1e8, 5.2e8, "measured") : range(0, undefined, "unknown"),
  deviceWritesPerDay: range(0, undefined, "unknown"),
  storedBytes: known ? range(4.8e7, 6.1e7, "measured") : range(0, undefined, "unknown"),
});
export const capacity: NonNullable<Costs["capacity"]> = {
  feeds: [
    feedCosts("fi-digitraffic-events", true, 120, 4),
    feedCosts("nl-ndw-events", false, 60, 1),
  ],
  headroom: {
    reservedBytes: 1e6,
    stageBytes: 3e7,
    walBytes: 4e6,
    growthBytes: 1e8,
    maintenanceBytes: 1e10,
    requiredBytes: 31375000000,
    rollupLagSec: 1800,
  },
  totals: {
    cpuMsPerDay: { low: 0, parts: { unknown: 2 } },
    peakMemoryBytes: { low: 0, parts: { unknown: 2 } },
    peerEgressPerDay: { low: 0, high: 0, parts: { declared: 2 } },
    requestsPerDay: { low: 4_320, high: 4_320, parts: { declared: 2 } },
    downloadPerDay: { low: 1.9e8, parts: { measured: 1, unknown: 1 } },
    databaseWritesPerDay: { low: 3.1e8, parts: { measured: 1, unknown: 1 } },
    deviceWritesPerDay: { low: 0, parts: { unknown: 2 } },
    storedBytes: { low: 4.8e7, parts: { measured: 1, unknown: 1 } },
  },
  memory: [{ lane: "small", feeds: 2, bytes: 480_247_808 }],
  databaseBytes: 1.24e9,
  limits: { databaseBytes: 2e11, area: [4.7, 52.2, 5.1, 52.5] },
  uncertain: [],
  warnings: [
    {
      code: "beyond_area",
      feed: "fi-digitraffic-events",
      message: "fi-digitraffic-events is fetched whole (FI), however small the area is",
    },
  ],
};

export const decisions: readonly Decision[] = [
  {
    id: 12,
    at: "2027-01-01T10:12:00.000Z",
    actor: "api:test-admin-id",
    reason: "Finnish roadworks",
    action: "configure",
    baseRevision: 11,
    revision: 12,
    preview: "a".repeat(64),
    outcome: "committed",
    review: {
      change: { feeds: { "fi-digitraffic-events": {} } },
      feeds: [{ id: "fi-digitraffic-events", actions: ["approve"], role: "primary" }],
    },
    result: { waiting: [], restricted: [] },
  },
  {
    id: 11,
    at: "2026-12-30T08:00:00.000Z",
    actor: "cli:operator",
    reason: "publisher withdrew its permission",
    action: "deny",
    baseRevision: 10,
    revision: 11,
    outcome: "restricted",
    review: { ids: ["us-wzdx-archive-events"], uses: ["display", "redistribute"] },
    result: { denied: ["us-wzdx-archive-events"] },
  },
];

const problem = { code: "importer", message: "its importer did not start within 30 s" };
export const status: InstanceStatus = {
  instance: "maps.example.org",
  revision: 12,
  restricted: 11,
  release: { digest: DIGESTS.installed, sequence: 11, origin: "image", pinned: false },
  previous: { digest: DIGESTS.previous, sequence: 10, origin: "image" },
  staged: {
    digest: DIGESTS.staged,
    sequence: 12,
    origin: "publisher",
    publisher: "OpenConditions",
  },
  image: { digest: DIGESTS.installed, sequence: 11, origin: "image" },
  trust: {
    current: true,
    currentUntil: "2027-02-01T00:00:00.000Z",
    offered: [{ sequence: 12, digest: DIGESTS.staged }],
  },
  withdrawn: [],
  roles: [
    {
      role: "primary",
      live: true,
      adoptedRevision: 12,
      current: true,
      release: DIGESTS.installed,
      problems: {},
    },
    {
      role: "heavy",
      live: true,
      adoptedRevision: 11,
      current: false,
      release: DIGESTS.installed,
      problems: { "nl-ndw-flow": problem },
    },
  ],
  feeds: [
    {
      id: "fi-digitraffic-events",
      role: "primary",
      approved: true,
      adoption: "taken_up",
      accessMode: "bulk",
      running: { since: "2027-01-01T10:12:04.000Z", role: "primary", current: true },
      data: {
        lastOutcome: "changed",
        confirmedAt: "2027-01-01T10:12:06.000Z",
        // Current for as long as anybody looks at these samples.
        freshUntil: "2099-01-01T10:22:06.000Z",
      },
    },
    {
      id: "fi-fintraffic-flow",
      role: "primary",
      approved: true,
      adoption: "none",
      accessMode: "bulk",
      blocked: "paused",
      data: {
        lastOutcome: "validated_unchanged",
        confirmedAt: "2026-12-28T07:30:00.000Z",
        freshUntil: "2026-12-28T07:40:00.000Z",
      },
    },
    {
      id: "nl-ndw-events",
      role: "primary",
      approved: false,
      adoption: "none",
      accessMode: "bulk",
    },
    {
      id: "nl-ndw-flow",
      role: "heavy",
      approved: true,
      adoption: "refused",
      accessMode: "bulk",
      problem,
    },
    {
      id: "osm-parking",
      role: "primary",
      approved: true,
      adoption: "taken_up",
      accessMode: "on_demand",
      data: {
        lastOutcome: "changed",
        confirmedAt: "2026-12-29T17:20:00.000Z",
        // Nobody has looked at a map there since.
        freshUntil: "2026-12-29T18:20:00.000Z",
      },
    },
    {
      id: "sg-lta-events",
      role: "primary",
      approved: true,
      adoption: "taken_up",
      accessMode: "bulk",
      waiting: {
        reason: "missing",
        names: ["sg-lta.api_key"],
        message: "missing credentials: sg-lta.api_key",
      },
    },
  ],
  setup: { exportedAt: "2026-12-20T09:00:00.000Z", revision: 9, current: false },
  decisions: [...decisions],
};

/** What becomes of a restored instance until everything is collected again. */
export const recovery: NonNullable<InstanceStatus["recovery"]> = {
  state: "held",
  origin: "setup",
  holds: ["restrictions_current", "previous_stopped"],
  needs: {
    logins: ["eumetsat"],
    credentials: ["sg-lta.api_key"],
    settings: [{ name: "SEGMENT_REGIONS", was: "netherlands" }],
    peers: ["peer.example.org"],
    issuerKeys: 1,
  },
  exportedAt: "2026-12-20T09:00:00.000Z",
  exportedRevision: 9,
  restoredAt: "2027-01-01T09:00:00.000Z",
  products: [
    {
      product: "road events",
      state: "waiting",
      current: [],
      rebuilding: [],
      waiting: [{ id: "fi-digitraffic-events", why: "the restored instance is not resumed" }],
    },
  ],
  lost: [{ what: "hourly speeds", until: "2027-01-08T09:00:00.000Z" }],
};

export const preview: ChangePreview = {
  revision: 12,
  digest: DIGESTS.preview,
  change: { feeds: { "nl-ndw-events": {} } },
  unchanged: false,
  differences: [
    { part: "feed", feed: "nl-ndw-events", setting: "selected", was: false, now: true },
  ],
  feeds: [
    {
      id: "nl-ndw-events",
      actions: ["approve"],
      state: "approved",
      role: "primary",
      review: feedDetail("nl-ndw-events")?.review,
      description: feedDetail("nl-ndw-events")?.description,
      changes: feedDetail("nl-ndw-events")?.changes,
    },
  ],
  restricts: [],
  blockers: [],
  preflight: { primary: ["roads/agencies"], heavy: [] },
  capacity,
};

/** A release from outside the image that takes something away, brings code and is blocked. */
export const releasePreview: ChangePreview = {
  ...preview,
  change: { release: { digest: DIGESTS.staged } },
  differences: [
    { part: "release", setting: "digest", was: DIGESTS.installed, now: DIGESTS.staged },
    { part: "release", setting: "previous", was: DIGESTS.previous, now: DIGESTS.installed },
  ],
  release: {
    from: { digest: DIGESTS.installed, sequence: 11, origin: "image" },
    to: {
      digest: DIGESTS.staged,
      sequence: 12,
      origin: "publisher",
      publisher: "OpenConditions",
    },
    kind: "both",
    code: [{ family: "roads/agencies", digest: DIGESTS.importer, platform: "linux-x64" }],
    families: ["roads/agencies"],
    retired: [{ id: "us-wzdx-archive-events", reason: "the publisher ended it" }],
    trust: { offered: true, currentUntil: "2027-02-01T00:00:00.000Z" },
  },
  feeds: [
    {
      id: "fi-digitraffic-events",
      actions: ["replace", "wait"],
      state: "review_required",
      role: "primary",
      review: feedDetail("fi-digitraffic-events")?.review,
      description: feedDetail("fi-digitraffic-events")?.description,
      changes: [{ field: "terms.licence", was: "CC0-1.0", now: "CC-BY-4.0" }],
    },
  ],
  restricts: [{ id: "fi-digitraffic-events", why: "terms", what: "its terms allow less" }],
};
export const blockers: ChangePreview["blockers"] = [
  {
    code: "over_capacity",
    message: "the database: at least 210000000000 of 200000000000 bytes",
    remedy: "leave parts of a feed out, or raise the limit",
  },
];

const MINUTE = 60_000;
const allowed = (shareAlike = false) => ({
  rights: {
    display: true,
    redistribution: true,
    derivedRedistribution: true,
    commercialUse: true,
    retention: true,
    attributionRequired: true,
    changeNotice: false,
    shareAlike,
  },
  permissions: {
    display: "yes",
    redistribute: "yes",
    derive: "yes",
    retain: "yes",
    commercial: "yes",
  },
  restricted: false,
  keepsRawFiles: true,
});
const PARK_API = "https://api.mobidata-bw.de/park-api/api/public/v3";
/** Feeds of the troubled instance that the described ones above lack. */
const germanFeeds: readonly FeedDetail[] = [
  {
    ...feed("de-bw-mobidata-parking", "MobiData BW ParkAPI car parking sites", {
      domain: "parking",
      product: "parking",
      operator: "mobidata",
    }),
    ...selected("approved"),
    description: {
      source: {
        domain: "parking",
        operator: "mobidata",
        product: "parking",
        format: "parkapi-v3",
      },
      terms: {
        licence: "DL-DE-BY-2.0",
        licenceUrl: "https://www.govdata.de/dl-de/by-2-0",
        termsUrl: "https://mobidata-bw.de/dataset/gebuendelte-parkdaten-bw",
        ...allowed(),
      },
      access: { mode: "bulk" },
      destinations: ["api.mobidata-bw.de"],
      resources: {
        main: {
          use: "data",
          method: "GET",
          from: [`${PARK_API}/parking-sites?purpose=CAR`],
        },
        sources: { use: "reference data", method: "GET", from: [`${PARK_API}/sources`] },
        spots: { use: "data", method: "GET", from: [`${PARK_API}/parking-spots`] },
      },
      credentials: { names: [] },
    },
    choices: {
      outputs: [],
      endpoints: [
        { role: "main", minCadenceSec: 300 },
        { role: "sources", minCadenceSec: 86_400 },
        { role: "spots", minCadenceSec: 300 },
      ],
      keepsRaw: true,
    },
  },
  {
    ...feed("de-dwd-alerts", "DWD weather warnings", {
      domain: "hazards",
      product: "alerts",
      operator: "dwd",
    }),
    ...selected("approved"),
  },
];
const PROXY = "proxy.example.org";
/** A feed of the instance's own, which would take an account's credentials to another server. */
const ownFeed: FeedDetail = {
  ...feed("de-nw-koeln-events", "Köln via Mobilithek", { accounts: ["mobilithek"], own: true }),
  ...selected("review_required"),
  description: {
    source: { domain: "roads", operator: "koeln", product: "events", format: "datex2" },
    terms: {
      licence: "DL-DE-ZERO-2.0",
      licenceUrl: "https://www.govdata.de/dl-de/zero-2-0",
      ...allowed(),
      rights: { ...allowed().rights, attributionRequired: false },
    },
    access: { mode: "bulk" },
    destinations: [PROXY],
    resources: {
      main: { use: "data", method: "GET", from: [`https://${PROXY}/koeln/events.xml`] },
    },
    credentials: {
      names: [
        { name: "mobilithek.cert", optional: false },
        { name: "mobilithek.key", optional: false },
      ],
    },
  },
  changes: [{ field: "destinations", was: ["mobilithek.info"], now: [PROXY] }],
};

type FeedCosts = NonNullable<Costs["capacity"]>["feeds"][number];
const TOTALS = Object.keys(capacity.totals) as (keyof typeof capacity.totals)[];
/** What the feeds come to together, worked out as the service does: open at the top while one is. */
function together(costs: readonly FeedCosts[]): NonNullable<Costs["capacity"]>["totals"] {
  const total = (name: (typeof TOTALS)[number]) => {
    const amounts = costs.map((cost) => cost[name]);
    const parts: Record<string, number> = {};
    for (const { basis } of amounts) parts[basis] = (parts[basis] ?? 0) + 1;
    const high = amounts.reduce((sum, amount) => sum + (amount.high ?? Number.NaN), 0);
    return {
      low: amounts.reduce((sum, { low }) => sum + low, 0),
      ...(Number.isNaN(high) ? {} : { high }),
      parts,
    };
  };
  return Object.fromEntries(TOTALS.map((name) => [name, total(name)])) as Record<
    (typeof TOTALS)[number],
    ReturnType<typeof total>
  >;
}

/**
 * One instance on which several things went wrong at `now`. A traffic feed is
 * stopped by the download limit. The load of a parking feed could not be
 * measured, and it leaves out sources for their licence. The warnings wait for
 * their area shapes. A feed was denied, and past readings are behind.
 */
export function troubled(now: number) {
  const at = (minutes: number) => new Date(now + minutes * MINUTE).toISOString();
  const bulk = { approved: true, adoption: "taken_up", accessMode: "bulk" } as const;
  const held = (reason: string, message: string, confirmed: number, fresh: number) => ({
    lastOutcome: "held",
    held: { reason, message },
    confirmedAt: at(confirmed),
    freshUntil: at(fresh),
  });
  const decisions: Decision[] = [
    {
      id: 14,
      at: at(-380),
      actor: "api:test-admin-id",
      reason: "Our line has a monthly volume",
      action: "configure",
      baseRevision: 11,
      revision: 12,
      outcome: "committed",
      review: { change: { capacity: { downloadPerDay: 5e9 } } },
      result: {},
    },
    {
      id: 13,
      at: at(-1_510),
      actor: "cli:operator",
      reason: "The publisher asked us to stop",
      action: "deny",
      baseRevision: 10,
      revision: 11,
      outcome: "restricted",
      review: { ids: ["nl-ndw-events"], uses: ["display", "redistribute"] },
      result: { denied: ["nl-ndw-events"] },
    },
    {
      id: 12,
      at: at(-4_320),
      actor: "api:test-admin-id",
      reason: "Traffic and parking for the region",
      action: "configure",
      baseRevision: 9,
      revision: 10,
      outcome: "committed",
      review: { change: { feeds: { "nl-ndw-flow": {}, "de-bw-mobidata-parking": {} } } },
      result: {
        uncertainCost: [
          "the downloads of nl-ndw-flow are unknown until its trial has measured them",
        ],
      },
    },
    {
      id: 11,
      at: at(-4_335),
      actor: "api:test-admin-id",
      reason: "Traffic and parking for the region",
      action: "configure",
      baseRevision: 9,
      outcome: "refused",
      review: { change: { feeds: { "nl-ndw-flow": {} } } },
      result: {
        blockers: [
          {
            code: "uncertain_cost",
            feed: "nl-ndw-flow",
            message: "the downloads of nl-ndw-flow are unknown until its trial has measured them",
            remedy: "accept the uncertain costs, or select less",
          },
        ],
      },
    },
    {
      id: 10,
      at: at(-20_160),
      actor: "cli:operator",
      reason: "weekly copy",
      action: "setup-export",
      baseRevision: 9,
      outcome: "committed",
      review: {},
      result: {},
    },
  ];
  const trouble: InstanceStatus = {
    ...status,
    setup: { exportedAt: at(-20_160), revision: 9, current: false },
    trust: {
      current: true,
      currentUntil: at(43_200),
      offered: [{ sequence: 12, digest: DIGESTS.staged }],
    },
    roles: status.roles.map((role) => ({
      ...role,
      adoptedRevision: 12,
      current: true,
      problems: {},
    })),
    overdue: [
      { work: "hourly_summaries", since: at(-190) },
      { work: "expired_readings", since: at(-65) },
    ],
    decisions,
    feeds: [
      {
        ...bulk,
        id: "fi-digitraffic-events",
        role: "primary",
        data: { lastOutcome: "changed", confirmedAt: at(-1), freshUntil: at(9) },
      },
      {
        ...bulk,
        id: "fi-fintraffic-flow",
        role: "primary",
        data: { lastOutcome: "changed", confirmedAt: at(-3), freshUntil: at(12) },
      },
      {
        ...bulk,
        id: "nl-ndw-flow",
        role: "heavy",
        data: held(
          "budget",
          "its trial measured 4.4 GB of downloads a day. With everything else that makes 5.7 GB, 700 MB more than the limit of 5 GB. Raise the limit by that much, ask for it less often, keep fewer outputs or pause another feed",
          -240,
          -225,
        ),
      },
      {
        ...bulk,
        id: "de-bw-mobidata-parking",
        role: "primary",
        data: held(
          "trial",
          `its last 2 trials ended without a measurement (main: the publisher did not answer in time). The next one begins by itself after ${at(24)}. To try sooner, pause the feed and resume it`,
          -45,
          -25,
        ),
      },
      {
        ...bulk,
        id: "de-dwd-alerts",
        role: "primary",
        data: held(
          "interval",
          `areas: no retained answer available until the next permitted poll, from ${at(12)}`,
          -8,
          12,
        ),
      },
      {
        id: "nl-ndw-events",
        role: "primary",
        approved: false,
        denied: true,
        adoption: "none",
        accessMode: "bulk",
        data: {
          lastOutcome: "changed",
          confirmedAt: at(-1_512),
          freshUntil: at(-1_502),
        },
      },
    ],
  };
  const measured = (
    id: string,
    cadenceSec: number,
    requestsPerDay: number,
    downloads: readonly [low: number, high: number],
    more: Partial<FeedCosts> = {},
  ): FeedCosts => ({
    ...feedCosts(id, true, cadenceSec, 1),
    requestsPerDay: range(requestsPerDay, requestsPerDay, "declared"),
    downloadPerDay: range(...downloads, "measured"),
    ...more,
  });
  const over = { limit: "downloadPerDay", allowed: 5e9, needs: 5.7e9, own: 4.4e9 };
  /** With the Finnish speeds asked for this often. */
  const costsOf = (finnishSec: number): NonNullable<Costs["capacity"]> => {
    const finnish = (3e8 * 300) / finnishSec;
    const feeds: FeedCosts[] = [
      measured("fi-digitraffic-events", 120, 720, [1.9e8, 2.5e8]),
      measured("fi-fintraffic-flow", finnishSec, DAY / finnishSec + 4, [finnish * 0.9, finnish], {
        large: true,
        qualification: "qualified",
        databaseWritesPerDay: range(1.1e9, 1.4e9, "measured"),
      }),
      measured("nl-ndw-flow", 300, 576, [4.1e9, 4.4e9], {
        polls: 1,
        large: true,
        qualification: "over_limit",
        overLimit: over,
        databaseWritesPerDay: range(6.2e9, 7.4e9, "measured"),
      }),
      {
        ...feedCosts("de-bw-mobidata-parking", false, 300, 1),
        requestsPerDay: range(577, 577, "declared"),
        qualification: "failed",
        retry: { failures: 2, after: at(24) },
        // The last measurement, under the importer before this one.
        downloadPerDay: range(6.1e8, undefined, "measured"),
      },
      measured("de-dwd-alerts", 300, 288, [1.1e8, 1.4e8]),
    ];
    return {
      ...capacity,
      limits: { databaseBytes: 2e11, downloadPerDay: 5e9 },
      // As late as the status says.
      headroom: { ...capacity.headroom, rollupLagSec: 190 * 60 },
      feeds,
      totals: together(feeds),
      memory: [
        { lane: "small", feeds: 2, bytes: 480_247_808 },
        { lane: "large", feeds: 3, bytes: 1_200_000_000 },
      ],
      warnings: [
        {
          code: "stopped",
          limit: "downloadPerDay",
          feed: "nl-ndw-flow",
          message: "nl-ndw-flow stands still: its trial measured 4.4 GB of downloads a day",
        },
      ],
    };
  };
  const costs = costsOf(300);
  // Its speeds were asked for 3 minutes ago and its stations 22. The process that
  // takes over has neither answer: it may ask again after the interval, or an hour.
  const move: ChangePreview = {
    ...preview,
    change: {
      feeds: {
        "fi-fintraffic-flow": { role: "heavy", cadence: { main: 3_600 }, approve: false },
      },
    },
    differences: [
      { part: "feed", feed: "fi-fintraffic-flow", setting: "cadence.main", now: 3_600 },
      {
        part: "feed",
        feed: "fi-fintraffic-flow",
        setting: "role",
        was: "primary",
        now: "heavy",
      },
    ],
    feeds: [
      {
        id: "fi-fintraffic-flow",
        actions: ["assign", "reschedule"],
        state: "approved",
        role: "heavy",
        interval: { was: 300, now: 3_600, gapSec: 2_700 },
        coverage: [
          {
            part: "readings",
            endpoint: "main",
            until: at(12),
            expired: false,
            requestFrom: at(57),
            gapSec: 2_700,
          },
          {
            part: "records",
            endpoint: "sites",
            until: at(708),
            expired: false,
            requestFrom: at(38),
          },
        ],
        waits: [
          { endpoint: "sites", requestFrom: at(38) },
          { endpoint: "main", requestFrom: at(57) },
        ],
      },
    ],
    preflight: { primary: [], heavy: ["roads/flow"] },
    capacity: costsOf(3_600),
  };
  const proxied: ChangePreview = {
    ...preview,
    change: { feeds: { "de-nw-koeln-events": {} } },
    differences: [
      {
        part: "feed",
        feed: "de-nw-koeln-events",
        setting: "review",
        was: "r1.0.5d1c0f62a8be47913c20",
        now: ownFeed.review,
      },
    ],
    feeds: [
      {
        id: "de-nw-koeln-events",
        actions: ["approve"],
        state: "approved",
        role: "primary",
        review: ownFeed.review,
        description: ownFeed.description,
        changes: ownFeed.changes,
        sends: [{ account: "mobilithek", hosts: [PROXY], elsewhere: [PROXY] }],
      },
    ],
    preflight: { primary: [], heavy: [] },
    capacity: costs,
  };
  const endpoint = (
    name: string,
    acceptedAt: number,
    standsUntil: number | undefined,
    nextRequestAt: number,
  ) => ({
    endpoint: name,
    acceptedAt: at(acceptedAt),
    ...(standsUntil === undefined ? {} : { standsUntil: at(standsUntil) }),
    nextRequestAt: at(nextRequestAt),
  });
  const endpoints: Readonly<Record<string, ConditionsFeedEndpoints>> = {
    "nl-ndw-flow": {
      endpoints: [endpoint("main", -240, -220, -235), endpoint("sites", -240, -220, -235)],
      leftOut: [],
    },
    "fi-fintraffic-flow": {
      endpoints: [endpoint("main", -3, 12, 2), endpoint("sites", -22, 708, 338)],
      leftOut: [],
    },
    "de-bw-mobidata-parking": {
      endpoints: [
        endpoint("main", -45, -25, -30),
        endpoint("sources", -130, undefined, 1_310),
        endpoint("spots", -4, 16, 1),
      ],
      leftOut: [
        { source: "toll_collect", license: "Nutzungsbedingungen der Toll Collect GmbH" },
        { source: "stadt_beispielhausen" },
        { source: "parkhaus_am_markt", license: "not in the source list" },
      ],
    },
  };
  /** The catalogue, with each feed as the status lists it. */
  const catalogue = (known: readonly FeedDetail[]): FeedDetail[] => {
    const standing = new Map(trouble.feeds.map((entry) => [entry.id, entry]));
    return [...known, ...germanFeeds, ownFeed].map((entry) => {
      const stands = standing.get(entry.id);
      if (!stands && entry.id !== ownFeed.id)
        return { ...entry, state: "not_selected", selected: false, blocked: undefined };
      if (!stands) return entry;
      const { approved, role } = stands;
      return {
        ...entry,
        state: approved ? "approved" : "review_required",
        selected: true,
        blocked: undefined,
        changes: undefined,
        role,
        settings: { paused: false, cadence: {}, options: {}, ...entry.settings, role },
      };
    });
  };
  return {
    status: trouble,
    capacity: costs,
    /** A move to the other process together with a longer interval. */
    preview: move,
    /** An approval that sends credentials to a server no release names. */
    proxied,
    endpoints,
    decisions,
    feeds: catalogue(details),
  };
}

export const accounts: readonly Account[] = [
  {
    account: "eumetsat",
    fields: [],
    accessRequired: false,
    authority: "none",
    version: 0,
    identity: 0,
    login: { state: "none" },
    feeds: ["eumetsat-slstr-fires"],
    selected: ["eumetsat-slstr-fires"],
    approved: ["eumetsat-slstr-fires"],
    waiting: [
      {
        id: "eumetsat-slstr-fires",
        gap: { reason: "login", names: ["eumetsat"], message: "nobody logged in" },
      },
    ],
  },
  {
    account: "mobilithek",
    fields: [
      {
        field: "cert",
        name: "mobilithek.cert",
        title: "Mobilithek client certificate (PEM)",
        purpose: "tls",
        optional: false,
        held: true,
        variable: "MOBILITHEK_CERT",
      },
      {
        field: "key",
        name: "mobilithek.key",
        title: "Mobilithek client private key (PEM)",
        purpose: "tls",
        optional: false,
        held: true,
        variable: "MOBILITHEK_KEY",
      },
    ],
    accessRequired: true,
    authority: "entered",
    version: 2,
    identity: 1,
    updatedAt: "2026-12-12T12:00:00.000Z",
    feeds: ["de-nw-koeln-events"],
    selected: ["de-nw-koeln-events"],
    approved: ["de-nw-koeln-events"],
    waiting: [],
  },
  {
    account: "sg-lta",
    fields: [
      {
        field: "api_key",
        name: "sg-lta.api_key",
        title: "LTA DataMall AccountKey (Singapore)",
        setup: {
          url: "https://datamall.lta.gov.sg/content/datamall/en/request-for-api.html",
          urlLabel: "Request LTA API access",
          steps: ["Request an API account.", "The AccountKey is emailed to you."],
          cost: "Free",
        },
        purpose: "request",
        optional: false,
        held: false,
        variable: "SG_LTA_API_KEY",
      },
    ],
    accessRequired: true,
    authority: "none",
    version: 0,
    identity: 0,
    feeds: ["sg-lta-events", "sg-lta-flow"],
    selected: ["sg-lta-events"],
    approved: ["sg-lta-events"],
    waiting: [
      {
        id: "sg-lta-events",
        gap: {
          reason: "missing",
          names: ["sg-lta.api_key"],
          message: "missing credentials: sg-lta.api_key",
        },
      },
    ],
  },
];
