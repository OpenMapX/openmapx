import { USER_AGENT_TRANSIT } from "@openmapx/core";
import { type HttpClient, motisFetch } from "@openmapx/integration-framework";
import { createMotisInstance, type MotisInstance } from "@openmapx/mobility-core/motis-client";

const REACHABILITY_TIMEOUT_MS = 30_000;

export interface TransitMotisInstances {
  motisLocalInstance: MotisInstance;
  motisLocalReachabilityInstance: MotisInstance;
  transitousInstance?: MotisInstance;
}

export interface TransitousInstanceOptions {
  http?: HttpClient;
  transitousUserAgent?: string;
}

// Keep a deployment contact even if an old override only names the client.
function transitousAgent(override?: string): string {
  const value = override?.trim();
  if (!value || value.length > 512 || !/^[ -~]+$/.test(value) || !/^[^ /]+\/[^ /]+ /.test(value))
    return USER_AGENT_TRANSIT;
  const hasContact = /https?:\/\/[^\s()]+\.[^\s()]+|[^\s()@]+@[^\s()@]+\.[^\s()@]+/i.test(value);
  return hasContact ? value : USER_AGENT_TRANSIT;
}

export function createTransitousInstance(
  options: TransitousInstanceOptions & { transitousUrl: string },
): MotisInstance {
  return createMotisInstance({
    baseUrl: options.transitousUrl,
    fetch: options.http ? motisFetch(options.http) : undefined,
    prefix: "mo:",
    provider: "mo",
    userAgent: transitousAgent(options.transitousUserAgent),
  });
}

export function createTransitMotisInstances(
  options: TransitousInstanceOptions & { localUrl: string; transitousUrl?: string },
): TransitMotisInstances {
  const local = {
    baseUrl: options.localUrl,
    fetch: options.http ? motisFetch(options.http) : undefined,
    prefix: "ms:",
    provider: "ms",
    userAgent: USER_AGENT_TRANSIT,
  };
  return {
    motisLocalInstance: createMotisInstance(local),
    motisLocalReachabilityInstance: createMotisInstance({
      ...local,
      fetch: options.http ? motisFetch(options.http, REACHABILITY_TIMEOUT_MS) : undefined,
      timeoutMs: REACHABILITY_TIMEOUT_MS,
    }),
    transitousInstance: options.transitousUrl
      ? createTransitousInstance({ ...options, transitousUrl: options.transitousUrl })
      : undefined,
  };
}
