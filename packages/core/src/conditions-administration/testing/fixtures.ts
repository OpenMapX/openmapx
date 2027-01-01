import type {
  Account,
  ChangePreview,
  Costs,
  Decision,
  FeedDetail,
  FeedView,
  InstanceStatus,
} from "../generated/models";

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
  role: "primary",
  own: false,
  cadenceSec: 300,
  accounts: [],
  review: `r1.0.${id.length.toString(16).padStart(20, "0")}`,
  ...over,
});

export const feeds: readonly FeedView[] = [
  feed("de-bast-counts-flow", "BASt counting stations", { product: "flow", cadenceSec: 3600 }),
  feed("fi-digitraffic-events", "Digitraffic (Finland)", {
    state: "approved",
    selected: true,
    cadenceSec: 120,
  }),
  feed("fi-fintraffic-flow", "Fintraffic traffic measurement", {
    product: "flow",
    state: "paused",
    selected: true,
    blocked: "paused",
    cadenceSec: 60,
  }),
  feed("nl-ndw-events", "NDW events", {
    state: "review_required",
    selected: true,
    cadenceSec: 60,
  }),
  feed("nl-ndw-flow", "NDW measured speeds", {
    product: "flow",
    state: "approved",
    selected: true,
    role: "heavy",
    cadenceSec: 60,
  }),
  feed("sg-lta-events", "LTA traffic incidents (Singapore)", {
    state: "approved",
    selected: true,
    accounts: ["sg-lta"],
    credentials: {
      reason: "missing",
      names: ["sg-lta.api_key"],
      message: "missing credentials: sg-lta.api_key",
    },
  }),
  feed("us-wzdx-archive-events", "Retired work zone archive", {
    state: "disabled",
    disabled: "The publisher ended this service.",
  }),
];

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

const terms = {
  licence: "CC-BY-4.0",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  termsUrl: "https://www.digitraffic.fi/en/terms-of-service/",
  notice: "Source: Fintraffic / digitraffic.fi, license CC 4.0 BY",
  permissions: {
    display: "yes",
    redistribute: "yes",
    derive: "yes",
    retain: "yes",
    commercial: "yes",
  },
  restricted: false,
  keepsRawFiles: true,
};
export const description = {
  source: { domain: "roads", operator: "digitraffic", product: "events", format: "digitraffic" },
  terms,
  access: { mode: "bulk", requestLimits: { perMinute: 60 } },
  destinations: ["tie.digitraffic.fi"],
  resources: {
    main: {
      use: "data",
      method: "GET",
      from: [
        "https://tie.digitraffic.fi/api/traffic-message/v2/roadworks",
        "https://tie.digitraffic.fi/api/traffic-message/v2/traffic-announcements",
      ],
    },
  },
  credentials: { names: [] },
};

const needs = (...names: string[]) => ({ needs: names });
/** What can be set for a feed, as the service offers it, and what is set. */
function settingsOf({ id, product, cadenceSec, role, state, selected }: FeedView) {
  const flow = product === "flow";
  return {
    choices: {
      outputs: flow
        ? [
            { name: "speeds", title: "speeds and levels of service of each site", ...needs() },
            { name: "volumes", title: "vehicle counts and occupancy", ...needs() },
            {
              name: "channels",
              title: "readings of each lane and vehicle class",
              ...needs("speeds", "volumes"),
            },
            { name: "overlays", title: "congestion shown on the map", ...needs() },
            { name: "history", title: "what the speeds were", ...needs("speeds") },
          ]
        : [],
      endpoints: [
        { role: "main", minCadenceSec: cadenceSec },
        ...(flow ? [{ role: "sites", minCadenceSec: 86_400 }] : []),
      ],
      ...(flow ? {} : { maxPerMinute: 60 }),
      keepsRaw: !flow,
    },
    ...(selected
      ? {
          settings: {
            role,
            paused: state === "paused",
            cadence: {},
            options:
              id === "nl-ndw-flow"
                ? { outputs: ["speeds", "history"] }
                : id === "fi-digitraffic-events"
                  ? { perMinute: 30 }
                  : {},
          },
        }
      : {}),
  };
}

export function feedDetail(id: string): FeedDetail | undefined {
  const found = feeds.find((entry) => entry.id === id);
  if (!found) return undefined;
  return {
    ...found,
    ...(found.state === "disabled" ? {} : { description, ...settingsOf(found) }),
    ...(found.state === "review_required"
      ? {
          changes: [
            { field: "terms.licence", was: "CC0-1.0", now: "CC-BY-4.0" },
            { field: "destinations", was: ["opendata.ndw.nu"], now: ["tie.digitraffic.fi"] },
          ],
        }
      : {}),
  };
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
const feedCosts = (id: string, known: boolean) => ({
  id,
  polls: known ? 300 : 0,
  acquires: { what: "source" as const, coverage: [id.slice(0, 2).toUpperCase()] },
  lane: "small" as const,
  ageSec: range(0, 120, "declared"),
  recoverySec: known ? range(2, 9, "measured") : range(0, undefined, "unknown"),
  requestsPerDay: range(2_880, 2_880, "declared"),
  downloadPerDay: known ? range(1.9e8, 2.6e8, "measured") : range(0, undefined, "unknown"),
  databaseWritesPerDay: known ? range(3.1e8, 5.2e8, "measured") : range(0, undefined, "unknown"),
  deviceWritesPerDay: range(0, undefined, "unknown"),
  storedBytes: known ? range(4.8e7, 6.1e7, "measured") : range(0, undefined, "unknown"),
});
export const capacity: NonNullable<Costs["capacity"]> = {
  feeds: [feedCosts("fi-digitraffic-events", true), feedCosts("nl-ndw-events", false)],
  totals: {
    requestsPerDay: { low: 5_760, high: 5_760, parts: { declared: 2 } },
    downloadPerDay: { low: 1.9e8, parts: { measured: 1, unknown: 1 } },
    databaseWritesPerDay: { low: 3.1e8, parts: { measured: 1, unknown: 1 } },
    deviceWritesPerDay: { low: 0, parts: { unknown: 2 } },
    storedBytes: { low: 4.8e7, parts: { measured: 1, unknown: 1 } },
  },
  memory: [{ lane: "small", feeds: 2, bytes: 480_247_808 }],
  databaseBytes: 1.24e9,
  limits: { databaseBytes: 2e11, area: [4.7, 52.2, 5.1, 52.5] },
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
    review: {},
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
    review: {},
    result: { denied: ["us-wzdx-archive-events"] },
  },
];

const problem = { code: "importer", message: "its importer did not start within 30 s" };
export const status: InstanceStatus = {
  instance: "maps.example.org",
  revision: 12,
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
      blocked: "paused",
      data: {
        lastOutcome: "validated_unchanged",
        confirmedAt: "2026-12-28T07:30:00.000Z",
        freshUntil: "2026-12-28T07:40:00.000Z",
      },
    },
    { id: "nl-ndw-events", role: "primary", approved: false },
    {
      id: "nl-ndw-flow",
      role: "heavy",
      approved: true,
      problem,
    },
    {
      id: "sg-lta-events",
      role: "primary",
      approved: true,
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
  feeds: [
    {
      id: "nl-ndw-events",
      actions: ["approve"],
      state: "approved",
      role: "primary",
      review: "r1.0.6407521583d28b209aee",
      description,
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
      review: "r1.0.0000000000000000beef",
      description,
      changes: [{ field: "terms.licence", was: "CC0-1.0", now: "CC-BY-4.0" }],
    },
  ],
  restricts: [{ id: "fi-digitraffic-events", why: "terms", what: "its terms allow less" }],
};
export const blockers: ChangePreview["blockers"] = [
  {
    code: "over_capacity",
    feed: "nl-ndw-flow",
    message: "it takes at least 210 GB of the 200 GB declared for the database",
    remedy: "leave parts of the feed out, or raise the limit",
  },
];

export const accounts: readonly Account[] = [
  {
    account: "eumetsat",
    fields: [],
    authority: "none",
    login: { state: "none" },
    feeds: ["eumetsat-slstr-fires"],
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
    authority: "entered",
    version: 2,
    updatedAt: "2026-12-12T12:00:00.000Z",
    feeds: ["de-nw-koeln-events"],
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
    authority: "none",
    feeds: ["sg-lta-events", "sg-lta-flow"],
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
