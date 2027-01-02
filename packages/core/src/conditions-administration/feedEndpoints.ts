import { z } from "zod";
import {
  type ConditionsFeedEndpoints,
  conditionsFeedEndpointsSchema,
} from "../api/contracts/conditions-admin/common";
import { readBoundedJsonResponse } from "../http/fetchJson";
import { ConditionsAdministrationError, type ConditionsAdministrationTarget } from "./transport";

/** One line for each feed of the catalogue, with its rights. */
const MAX_BYTES = 16 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/** `/feeds/status` has no schema in the service's document, whose text names these fields. */
const Status = z.object({
  instanceId: z.string(),
  feeds: z.array(z.looseObject({ id: z.string() })),
});
const Feed = z.object({
  endpoints: conditionsFeedEndpointsSchema.shape.endpoints.default([]),
  unlicensedSources: conditionsFeedEndpointsSchema.shape.leftOut.default([]),
});

/** Reads what the service tells every reader about one feed. It holds no secret, so no token goes along. */
export async function getFeedEndpoints(
  id: string,
  { target, signal }: { target: ConditionsAdministrationTarget; signal?: AbortSignal },
): Promise<ConditionsFeedEndpoints> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(new URL("/feeds/status", target.readerUrl), {
      redirect: "error",
      headers: { accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new ConditionsAdministrationError("unreachable", "The service does not answer readers");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    // A restored instance answers no reader until it is released.
    throw new ConditionsAdministrationError("unreachable", "The service answers no reader");
  }
  const status = Status.safeParse(
    await readBoundedJsonResponse(response, { maxBytes: MAX_BYTES, sensitive: true }).catch(
      () => undefined,
    ),
  );
  const feed = Feed.safeParse(status.data?.feeds.find((entry) => entry.id === id) ?? {});
  if (!status.success || status.data.instanceId !== target.instanceId || !feed.success)
    throw new ConditionsAdministrationError("invalid", "The feed status cannot be read");
  return { endpoints: feed.data.endpoints, leftOut: feed.data.unlicensedSources };
}
