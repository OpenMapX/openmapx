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

/** The feeds above among as many as a real catalogue lists. */
export function manyFeeds(count: number): FeedView[] {
  const domains = ["roads", "charging", "fuel", "parking", "hazards", "weather"];
  const more = Array.from({ length: Math.max(0, count - feeds.length) }, (_, index) => {
    const country = ["AT", "CH", "ES", "FR", "IT", "SE"][index % 6] ?? "AT";
    const number = String(index + 1).padStart(3, "0");
    return feed(`${country.toLowerCase()}-region${number}-events`, `Regional feed ${number}`, {
      domain: domains[index % domains.length],
      country,
    });
  });
  return [...feeds, ...more].sort((a, b) => (a.id < b.id ? -1 : 1));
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
/**
 * An instance on which several things went wrong at `now`: a feed whose load
 * could not be measured, one that does not fit a limit, one that waits for its
 * publisher, one that was denied, past readings that are behind, records left
 * out for their licence and a move that leaves a gap.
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
  const trouble: InstanceStatus = {
    ...status,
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
        data: held(
          "budget",
          `its trial measured 4 GB of downloads a day. With everything else that makes 7 GB, 2 GB more than the limit of 5 GB`,
          -240,
          -230,
        ),
      },
      {
        ...bulk,
        id: "nl-ndw-flow",
        role: "heavy",
        data: held(
          "trial",
          `its last 2 trials ended without a measurement. The next one begins by itself after ${at(24)}`,
          -45,
          -35,
        ),
      },
      {
        ...bulk,
        id: "at-asfinag-events",
        role: "primary",
        data: held("interval", `its endpoint sites may be asked again at ${at(12)}`, -8, 22),
      },
      {
        id: "nl-ndw-events",
        role: "primary",
        approved: false,
        denied: true,
        adoption: "none",
        accessMode: "bulk",
      },
    ],
  };
  const [known, unknown] = capacity.feeds;
  const costs: NonNullable<Costs["capacity"]> = {
    ...capacity,
    limits: { ...capacity.limits, downloadPerDay: 5e9 },
    feeds: [
      ...(known ? [known] : []),
      ...(unknown
        ? [
            {
              ...unknown,
              id: "fi-fintraffic-flow",
              acquires: { what: "source", coverage: ["FI"] },
              polls: 1,
              qualification: "over_limit",
              overLimit: { limit: "downloadPerDay", allowed: 5e9, needs: 7e9, own: 4e9 },
              downloadPerDay: range(4e9, 4.2e9, "measured"),
            },
            {
              ...unknown,
              id: "nl-ndw-flow",
              qualification: "failed",
              retry: { failures: 2, after: at(24) },
            },
          ]
        : []),
    ],
    warnings: [
      {
        code: "stopped",
        limit: "downloadPerDay",
        feed: "fi-fintraffic-flow",
        message: "fi-fintraffic-flow stands still: its trial measured 4 GB of downloads a day",
      },
    ],
  };
  const move: ChangePreview = {
    ...preview,
    change: { feeds: { "fi-fintraffic-flow": { role: "heavy", approve: false } } },
    differences: [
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
        actions: ["assign"],
        state: "approved",
        role: "heavy",
        coverage: [
          {
            part: "readings",
            endpoint: "main",
            until: at(8),
            expired: false,
            requestFrom: at(38),
            gapSec: 1800,
          },
          { part: "records", endpoint: "sites", until: at(2_880), expired: false },
        ],
        waits: [
          { endpoint: "main", requestFrom: at(4) },
          { endpoint: "sites", requestFrom: at(38) },
        ],
      },
    ],
    preflight: { primary: [], heavy: ["roads/flow"] },
  };
  const endpoints: ConditionsFeedEndpoints = {
    endpoints: [
      {
        endpoint: "main",
        acceptedAt: at(-2),
        standsUntil: at(18),
        nextRequestAt: at(-1),
      },
      {
        endpoint: "sites",
        acceptedAt: at(-3_000),
        standsUntil: at(-120),
        nextRequestAt: at(12),
      },
      { endpoint: "changes" },
    ],
    leftOut: [
      { source: "stadt-example", license: "Nutzung nur nach Absprache" },
      { source: "parkhaus-example", license: "not in the source list" },
      { source: "laden-example" },
    ],
  };
  /** What the catalogue says of a feed that the status lists this way. */
  const stands = ({ approved, role }: InstanceStatus["feeds"][number]) => ({
    state: approved ? "approved" : "review_required",
    selected: true,
    blocked: undefined,
    role,
  });
  return { status: trouble, capacity: costs, preview: move, endpoints, stands };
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
