import {
  getOsmQueryEngineState,
  type ServingGeneration,
} from "@openmapx/core/utils/osm-query-state";
import type { ResolvedProvider } from "./orchestrator.js";

export function managedValhallaEndpoint({ provider, integrationId }: ResolvedProvider) {
  if (
    integrationId === "routing-valhalla" &&
    provider.id === "valhalla" &&
    "managedValhallaEndpoint" in provider &&
    typeof provider.managedValhallaEndpoint === "string"
  )
    return provider.managedValhallaEndpoint;
  return undefined;
}

/** Only the managed built-in can tie a particular routing endpoint to the
 * graph that answered. Other provider boundaries may order local requests,
 * but cannot authorize sending the route to a new recipient. */
export async function prepareRoutingCoverage(
  locals: ResolvedProvider[],
  signal: AbortSignal,
  selection: () => string,
) {
  const state = getOsmQueryEngineState();
  const revision = state.policyRevision?.();
  const verified = state.selectionVerified;
  const captured = selection();
  const candidates = await Promise.all(
    locals.map(async (entry) => {
      const endpoint = managedValhallaEndpoint(entry);
      if (!verified || !endpoint) return entry;
      const observation = await state.observeCoverage?.("valhalla", endpoint, signal);
      return observation?.state === "verified" ? { ...entry, observation } : entry;
    }),
  );
  const observations = candidates.flatMap((entry) =>
    entry.observation ? [entry.observation] : [],
  );
  function currentState() {
    // Refreshing staged inventory also rebuilds this object. Only the live
    // selection, permission and serving identity are relevant to this route.
    const current = getOsmQueryEngineState();
    if (
      current.selectionVerified !== verified ||
      current.policyRevision?.() !== revision ||
      (state.confirmPolicy && !current.confirmPolicy) ||
      selection() !== captured
    )
      throw Error("Routing selection changed");
    return current;
  }
  async function check(signal: AbortSignal, requiresGraph: boolean) {
    signal.throwIfAborted();
    const { confirmPolicy } = currentState();
    if (confirmPolicy && !(await confirmPolicy(revision ?? "")))
      throw Error("Routing permission changed");
    if (requiresGraph) {
      const confirm = currentState().confirmServingGeneration;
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
    currentState();
  }
  return { candidates, check, observed: observations.length > 0 };
}
