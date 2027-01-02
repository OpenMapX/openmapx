import * as sample from "../../../packages/core/src/conditions-administration/testing/fixtures.ts";

/**
 * `FIXTURE_CONDITIONS_STATE`, what the OpenConditions page finds: `normal`
 * (the default), `single` (the second process is off), `held` (a restored
 * instance that waits), `blocked` (a change passes a declared limit),
 * `uncertain` (the answer of an apply is lost and the service still works on
 * it), `troubled` (feeds that wait, a limit that is passed, a denial, past
 * readings that are behind, and a move that leaves a gap), `proxied` (the same
 * instance, whose review sends credentials to a new server), `unreachable` (the
 * service does not answer), `remote` or `not_installed`.
 */
export const CONDITIONS_STATES = [
  "normal",
  "single",
  "held",
  "blocked",
  "uncertain",
  "troubled",
  "proxied",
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
  const trouble =
    state === "troubled" || state === "proxied" ? sample.troubled(Date.now()) : undefined;
  const decisions = (trouble?.decisions ?? sample.decisions).map((decision) =>
    decision.actor.startsWith("api:") ? { ...decision, actorName: "Ada Example" } : decision,
  );
  const [, detail, endpoints] = /^GET \/feeds\/([a-z0-9-]+)(\/endpoints)?$/.exec(route) ?? [];
  if (detail && endpoints)
    return { body: trouble?.endpoints[detail] ?? { endpoints: [], leftOut: [] } };
  if (detail) {
    const feed = trouble
      ? trouble.feeds.find(({ id }) => id === detail)
      : sample.feedDetail(detail);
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
      return { body: sample.manyFeeds(260, trouble?.feeds) };
    case "GET /configuration":
      return {
        body: {
          format: "openconditions-configuration/1",
          instance: "maps.example.org",
          feeds: { "nl-ndw-flow": { role: "heavy", options: { outputs: ["speeds", "history"] } } },
          capacity: (trouble?.capacity ?? sample.capacity).limits,
        },
      };
    case "GET /costs":
      return { body: { capacity: trouble?.capacity ?? sample.capacity } };
    case "GET /accounts":
      return {
        body: sample.accounts.map((account) => {
          if (!trouble) return account;
          const ours = trouble.feeds.filter(
            ({ id, selected }) => selected && account.feeds.includes(id),
          );
          const selected = ours.map(({ id }) => id);
          return { ...account, selected, approved: [], waiting: [] };
        }),
      };
    case "GET /decisions":
      return { body: decisions };
    case "GET /release/rollback":
      return {
        body: { change: { release: { digest: sample.DIGESTS.previous, downgrade: true } } },
      };
    case "POST /preview":
      if (trouble) return { body: state === "proxied" ? trouble.proxied : trouble.preview };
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
