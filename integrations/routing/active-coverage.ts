import {
  getOsmQueryEngineState,
  type ServingGeneration,
} from "@openmapx/core/utils/osm-query-state";
import type { ResolvedProvider } from "./orchestrator.js";

/** Only the managed built-in can tie a particular routing endpoint to the
 * graph that answered. Other provider boundaries may order local requests,
 * but cannot authorize sending the route to a new recipient. */
export async function prepareRoutingCoverage(
  locals: ResolvedProvider[],
  signal: AbortSignal,
  selection: () => string,
) {
  const state = getOsmQueryEngineState();
  const revision = state.policyRevision?.() ?? "";
  const captured = selection();
  const candidates = await Promise.all(
    locals.map(async (entry) => {
      const provider = entry.provider as typeof entry.provider & {
        managedValhallaEndpoint?: string;
      };
      const endpoint = provider.managedValhallaEndpoint;
      if (
        !state.selectionVerified ||
        !endpoint ||
        entry.integrationId !== "routing-valhalla" ||
        provider.id !== "valhalla"
      )
        return entry;
      const observation = await state.observeCoverage?.("valhalla", endpoint, signal);
      return observation?.state === "verified" ? { ...entry, observation } : entry;
    }),
  );
  const observations = candidates.flatMap((entry) =>
    entry.observation ? [entry.observation] : [],
  );
  async function check(signal: AbortSignal, geographic: boolean) {
    signal.throwIfAborted();
    if (state.confirmPolicy && !(await state.confirmPolicy(revision)))
      throw Error("Routing permission changed");
    if (geographic) {
      const confirm = state.confirmServingGeneration;
      if (
        !confirm ||
        !observations.length ||
        !(
          await Promise.all(
            observations.map((expected: ServingGeneration) =>
              confirm(expected.serviceId, expected, signal),
            ),
          )
        ).every(Boolean)
      )
        throw Error("Routing graph changed");
    }
    signal.throwIfAborted();
    if (
      (state.policyRevision?.() ?? "") !== revision ||
      (state.observeCoverage && state !== getOsmQueryEngineState()) ||
      selection() !== captured
    )
      throw Error("Routing selection changed");
  }
  return { candidates, check, observed: observations.length > 0 };
}
