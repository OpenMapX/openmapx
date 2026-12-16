/**
 * Unit collaborators for the transit stages: a simulated MOTIS wrapper and a
 * simulated feed-proxy entrypoint, which answer data-manager's request files
 * the way services/motis/scripts/openmapx-serve.sh and
 * services/motis-feed-proxy/scripts/openmapx-entrypoint.sh do. The real
 * scripts are tested against themselves and against the real images.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type * as SlotState from "../../src/jobs/transitous/slot-state.js";
import type { JobContext } from "../../src/jobs/transitous/types.js";

export const simulatedWrapper = {
  requests: [] as { role: string; slot: string | null | undefined }[],
  /** "role:slot" pairs whose import or server fails. */
  failing: new Set<string>(),
  /** Roles whose request write fails. */
  refused: new Set<string>(),
  reset() {
    this.requests.length = 0;
    this.failing.clear();
    this.refused.clear();
  },
};

/** The slot-state module with `requestMotisSlot` answered at once by the simulated wrapper. */
export function simulatedSlotState(actual: typeof SlotState): typeof SlotState {
  return {
    ...actual,
    requestMotisSlot: (...args: Parameters<typeof actual.requestMotisSlot>) => {
      const [layout, role, slot, request] = args;
      if (simulatedWrapper.refused.has(role)) throw Error(`${role} request refused`);
      actual.requestMotisSlot(...args);
      simulatedWrapper.requests.push({ role, slot });
      const alias = role === "live" ? layout.liveAlias : layout.stagingAlias;
      const served = slot === null ? "" : (slot ?? basename(readlinkSync(alias)));
      writeFileSync(
        join(layout.root, `serving-${role}.json`),
        JSON.stringify({
          version: 1,
          role,
          slot: served,
          request,
          phase:
            served === ""
              ? "waiting"
              : simulatedWrapper.failing.has(`${role}:${served}`)
                ? "failed"
                : "serving",
          at: "2026-05-01T00:00:00Z",
        }),
      );
    },
  };
}

/** A job context owned by an execution whose lease is always forward. */
export function owned<T extends JobContext>(ctx: T): T {
  ctx.executionContext = {
    assertForward: async () => {},
  } as unknown as JobContext["executionContext"];
  return ctx;
}

/**
 * Answers `reload.request` like the feed proxy's entrypoint: the digest of
 * the active configuration must match, and `valid` decides what `nginx -t`
 * says. Returns the handled requests and a stop function.
 */
export function startSimulatedFeedProxy(
  dataDir: string,
  valid: (config: string) => boolean = () => true,
) {
  const control = join(dataDir, "motis-feed-proxy", "control");
  const config = join(dataDir, "motis-feed-proxy", "conf", "default.conf");
  mkdirSync(control, { recursive: true });
  const handled: { id: string; outcome: string; config: string }[] = [];
  let last = "";
  const timer = setInterval(() => {
    const requestPath = join(control, "reload.request");
    if (!existsSync(requestPath)) return;
    const [id, digest] = readFileSync(requestPath, "utf8").trim().split(" ");
    if (!id || id === last) return;
    last = id;
    const text = existsSync(config) ? readFileSync(config, "utf8") : "";
    const actual = createHash("sha256").update(text).digest("hex");
    const outcome = actual !== digest ? "stale" : valid(text) ? "reloaded" : "invalid";
    handled.push({ id, outcome, config: text });
    writeFileSync(
      join(control, "reload.result"),
      JSON.stringify({
        version: 1,
        id,
        digest: actual,
        outcome,
        validationExitCode: outcome === "invalid" ? 1 : outcome === "reloaded" ? 0 : null,
      }),
    );
  }, 5);
  return { handled, stop: () => clearInterval(timer) };
}
