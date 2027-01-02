import * as sample from "../../../packages/core/src/conditions-administration/testing/fixtures.ts";

/**
 * `FIXTURE_CONDITIONS_STATE`, what the OpenConditions page finds: `normal`
 * (the default), `single` (the second process is off), `held` (a restored
 * instance that waits), `blocked` (a change passes a declared limit),
 * `uncertain` (the answer of an apply is lost and the service still works on
 * it), `troubled` (feeds that wait, a limit that is passed, a denial, past
 * readings that are behind, and a move that leaves a gap), `unreachable` (the
 * service does not answer), `remote` or `not_installed`.
 */
export const CONDITIONS_STATES = [
  "normal",
  "single",
  "held",
  "blocked",
  "uncertain",
  "troubled",
  "unreachable",
  "remote",
  "not_installed",
] as const;
export type ConditionsFixtureState = (typeof CONDITIONS_STATES)[number];
const BASE = "/api/admin/conditions";

export function conditionsState(value: string | undefined): ConditionsFixtureState {
  const state = CONDITIONS_STATES.find((name) => name === (value || "normal"));
  if (!state)
    throw new Error(
      `FIXTURE_CONDITIONS_STATE must be one of ${CONDITIONS_STATES.join(", ")}, not ${JSON.stringify(value)}.`,
    );
  return state;
}

function administration(state: ConditionsFixtureState) {
  const away = state === "remote" || state === "not_installed";
  return {
    state: away ? state : "ready",
    serviceId: "example-ingest",
    ...(state === "not_installed" ? {} : { version: "0.13.0" }),
    ...(away ? {} : { instanceId: "maps.example.org" }),
    ...(state === "remote" ? { remoteEndpoint: "https://conditions.example.org/api" } : {}),
    heavy: {
      serviceId: "example-ingest-heavy",
      state: away ? "not_installed" : state === "single" ? "off" : "enabled",
    },
  };
}

/** The answer of the administration route for the OpenConditions page, or undefined for another path. */
export function conditionsFixture(
  state: ConditionsFixtureState,
  path: string,
  method: string,
): { status?: number; body: object } | undefined {
  if (path !== BASE && !path.startsWith(`${BASE}/`)) return undefined;
  const route = `${method} ${path.slice(BASE.length)}`;
  if (route === "GET ") return { body: administration(state) };
  if (state === "unreachable")
    return {
      status: 502,
      body: { error: "The conditions service does not answer", code: "CONDITIONS_UNREACHABLE" },
    };
  const decisions = [
    { ...sample.decisions[0], actorName: "Ada Example" },
    ...sample.decisions.slice(1),
  ];
  const trouble = state === "troubled" ? sample.troubled(Date.now()) : undefined;
  if (/^GET \/feeds\/[a-z0-9-]+\/endpoints$/.test(route))
    return { body: trouble?.endpoints ?? { endpoints: [], leftOut: [] } };
  const detail = /^GET \/feeds\/([a-z0-9-]+)$/.exec(route)?.[1];
  if (detail) {
    const known = sample.feedDetail(detail);
    const standing = trouble?.status.feeds.find(({ id }) => id === detail);
    const feed = known && standing ? { ...known, ...trouble?.stands(standing) } : known;
    return feed
      ? { body: feed }
      : { status: 404, body: { error: "there is no such feed", code: "CONDITIONS_NOT_FOUND" } };
  }
  if (/^GET \/attempts\/[\w-]{16,64}$/.test(route))
    return state === "uncertain"
      ? {
          body: {
            state: "running",
            decision: { ...decisions[0], outcome: "restricted", result: {} },
          },
        }
      : { body: { state: "decided", decision: decisions[0] } };
  switch (route) {
    case "GET /status":
      if (trouble) return { body: { ...trouble.status, decisions } };
      return {
        body: {
          ...sample.status,
          decisions,
          // What was fetched last is as recent as the page that shows it.
          feeds: sample.status.feeds.map((feed) =>
            state === "single" && feed.role === "heavy"
              ? { ...feed, adoption: "absent", problem: undefined }
              : feed.data?.lastOutcome === "changed" && feed.accessMode === "bulk"
                ? {
                    ...feed,
                    data: {
                      lastOutcome: "changed",
                      confirmedAt: new Date(Date.now() - 60_000).toISOString(),
                      freshUntil: new Date(Date.now() + 540_000).toISOString(),
                    },
                  }
                : feed,
          ),
          ...(state === "held" ? { recovery: sample.recovery } : {}),
          ...(state === "single" ? { roles: sample.status.roles.slice(0, 1) } : {}),
        },
      };
    case "GET /feeds":
      return {
        body: sample.manyFeeds(260).map((feed) => {
          const standing = trouble?.status.feeds.find(({ id }) => id === feed.id);
          return standing ? { ...feed, ...trouble?.stands(standing) } : feed;
        }),
      };
    case "GET /configuration":
      return {
        body: {
          format: "openconditions-configuration/1",
          instance: "maps.example.org",
          feeds: { "nl-ndw-flow": { role: "heavy", options: { outputs: ["speeds", "history"] } } },
          capacity: sample.capacity.limits,
        },
      };
    case "GET /costs":
      return { body: { capacity: trouble?.capacity ?? sample.capacity } };
    case "GET /accounts":
      return { body: [...sample.accounts] };
    case "GET /decisions":
      return { body: decisions };
    case "GET /release/rollback":
      return {
        body: { change: { release: { digest: sample.DIGESTS.previous, downgrade: true } } },
      };
    case "POST /preview":
      if (trouble) return { body: trouble.preview };
      return {
        body: {
          ...(state === "normal" || state === "blocked" ? sample.releasePreview : sample.preview),
          ...(state === "blocked" ? { blockers: sample.blockers } : {}),
        },
      };
    case "POST /apply":
      return state === "uncertain"
        ? { status: 502, body: { error: "The answer was lost", code: "CONDITIONS_UNCERTAIN" } }
        : { body: { ...decisions[0] } };
  }
  return undefined;
}
