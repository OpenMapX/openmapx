import {
  type HostLookup,
  HTTP_ENDPOINT_MESSAGE,
  isPrivateEndpointHost,
  readS3TargetDraft,
  systemLookup,
} from "./provider.js";

/** How long a save waits for the endpoint's name to resolve. */
export const SAVE_LOOKUP_TIMEOUT_MS = 3_000;

function boundedLookup(lookup: HostLookup, timeoutMs: number): HostLookup {
  return (hostname) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("lookup timed out")), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([lookup(hostname), timeout]).finally(() => clearTimeout(timer));
  };
}

/**
 * Refuses a value the save sets that is invalid, such as a public `http://`
 * endpoint, before it is saved. Only `changes` are checked: a value set
 * elsewhere, or one the target still waits for, never blocks a save. When the
 * endpoint's name does not resolve within a few seconds, its address is left
 * to `setup`, which checks it again when the configuration applies.
 */
export async function validateConfig(
  changes: Record<string, unknown>,
  _config?: Record<string, unknown>,
  options: { lookup?: HostLookup; timeoutMs?: number } = {},
): Promise<void> {
  const draft = readS3TargetDraft(changes);
  if (draft.endpoint?.protocol !== "http:") return;
  const lookup = boundedLookup(
    options.lookup ?? systemLookup,
    options.timeoutMs ?? SAVE_LOOKUP_TIMEOUT_MS,
  );
  let isPrivate: boolean;
  try {
    isPrivate = await isPrivateEndpointHost(draft.endpoint.hostname, lookup, true);
  } catch {
    return;
  }
  if (!isPrivate) throw new Error(HTTP_ENDPOINT_MESSAGE);
}
