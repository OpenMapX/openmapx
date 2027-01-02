import { getStatus } from "@openmapx/core/conditions-administration";
import { redis } from "../../redis";
import { APP_CACHE_GLOBS, clearCaches } from "../clear-caches";
import { readConditionsAdministration } from "./target";

/**
 * Drops every kept answer when the local conditions service withdrew a use of
 * its data: a denial, a revoked credential, a publisher that took something
 * back, decided here, on the host or by the service itself. Routes, plans and
 * map layers are made of that data in many places, so all of them are made
 * again rather than some of them by a list that would fall behind.
 */

/** Outside what is cleared, so that a withdrawal while no API ran is noticed at the next start. */
const SEEN_KEY = "openmapx:conditions:withdrawn";
const INTERVAL_MS = 5_000;

/** What the kept answers were made under; another value means that some may no longer be given. */
async function currentState(): Promise<string | null> {
  const { target } = await readConditionsAdministration();
  if (!target) return null;
  const { instance, restricted, roles } = await getStatus({ target });
  // The process that answers follows a moment later. What it said until then goes as well.
  const answers = roles.find(({ role }) => role === "primary");
  return `${instance}:${restricted}:${(answers?.adoptedRevision ?? 0) >= restricted}`;
}

let seen: string | null = null;
let looking: Promise<void> | undefined;
let lookingAgain: Promise<void> | undefined;

async function look(): Promise<void> {
  const state = await currentState();
  if (state === null || state === seen) return;
  if (seen === null && (await redis?.get(SEEN_KEY)) === state) {
    seen = state;
    return;
  }
  await clearCaches(APP_CACHE_GLOBS);
  await redis?.set(SEEN_KEY, state);
  // Only now: a clear that failed is tried again.
  seen = state;
}

/**
 * Looks once. A service that does not answer leaves things as they are: nothing
 * new is kept of it. A look under way may have read the state from before the
 * caller's decision, so the caller then waits for one that starts after it.
 */
export function clearWithdrawn(): Promise<void> {
  if (looking) {
    lookingAgain ??= looking
      .catch(() => {})
      .then(() => {
        lookingAgain = undefined;
        return clearWithdrawn();
      });
    return lookingAgain;
  }
  looking = look().finally(() => {
    looking = undefined;
  });
  return looking;
}

/** Looks every few seconds until the returned function is called. */
export function watchWithdrawals(onError: (error: unknown) => void): () => void {
  let failed = false;
  const lookNow = () =>
    (looking ?? clearWithdrawn()).then(
      () => {
        failed = false;
      },
      (error) => {
        // Said once, not every few seconds while the service is away.
        if (!failed) onError(error);
        failed = true;
      },
    );
  void lookNow();
  const timer = setInterval(() => void lookNow(), INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
