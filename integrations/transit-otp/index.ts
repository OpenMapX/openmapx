import { isControlledEngineUrl } from "@openmapx/core/utils/platform-endpoints";
import {
  captureTransitContributors,
  type HostIntegrationContext,
  ProviderRetiredError,
  resolveIntegrationContributors,
  snapshotContributors,
} from "@openmapx/integration-framework";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import { withAttribution } from "@openmapx/mobility-core/result";
import { transitDataContributors } from "@openmapx/mobility-core/transit-contributors";
import { createOtpClient, OtpError } from "@openmapx/otp-client";
import { createOtpProvider } from "./provider";

export function setup(ctx: HostIntegrationContext): void {
  const generation = new AbortController();
  const receipts = snapshotContributors(resolveIntegrationContributors(ctx, ["otp"]));
  const local = ctx.getRequiredService("otp");
  const endpoint = local?.enabled
    ? local.url
    : typeof ctx.config.endpoint === "string" &&
        isControlledEngineUrl(ctx.config.endpoint, ctx.config.controlledEndpoint)
      ? ctx.config.endpoint.trim()
      : undefined;
  if (!endpoint) {
    ctx.registerHealthCheck(async () => ({ status: "unconfigured" }));
    return;
  }
  const client = createOtpClient({
    endpoint,
    http: ctx.http,
    signal: generation.signal,
    isSourceAllowed: async () => {
      const denied = await ctx.getDisallowedSourceIds?.();
      return !denied?.has("otp") && !denied?.has(ctx.id);
    },
  });
  const provider = createOtpProvider(client);
  ctx.onShutdown(async () => {
    generation.abort(new ProviderRetiredError());
  });
  ctx.registerHealthCheck(async () => {
    try {
      await client.sdk.OtpReadiness();
      if (generation.signal.aborted) throw new OtpError("cancelled");
      return { status: "up" };
    } catch (error) {
      return {
        status: "down",
        error: error instanceof OtpError ? error.message : "OTP upstream unavailable",
      };
    }
  });
  async function answer<T>(load: () => Promise<T>, isRealtime: (data: T) => boolean) {
    await client.assertAvailable();
    const data = await load();
    await client.assertAvailable();
    if (generation.signal.aborted) throw new OtpError("cancelled");
    const credited = captureTransitContributors(data, receipts);
    return withAttribution(
      credited,
      transitDataContributors(credited),
      freshnessNow({ hasRealtimeData: isRealtime(credited) }),
    );
  }
  ctx.registerTransitProvider({
    id: "transit-otp",
    prefix: "otp:",
    coverage: { all: true },
    priority: 6,
    role: "regional",
    attribution: receipts,
    capabilities: {
      stops: {
        lookup: false,
        nearby: false,
        bbox: false,
        search: false,
        infrastructure: false,
        platforms: false,
        timetable: false,
      },
      departures: false,
      arrivals: false,
      routes: { lookup: false, forStop: false, stops: false, geometry: false },
      planning: true,
      vehiclePositions: false,
      vehicleJourney: true,
      alerts: { byStop: false, byRoute: false, byBbox: false },
      facilities: false,
    },
    planTrip(params) {
      return answer(
        // OTP's RAIL includes long-distance trains, so defer the D-ticket request.
        async () => (params.deutschlandticketOnly ? [] : [await provider.plan(params)]),
        (plans) =>
          plans.some((plan) =>
            plan.itineraries.some((itinerary) =>
              itinerary.legs.some((leg) => leg.realtime === true),
            ),
          ),
      );
    },
    getVehicleJourney(tripId) {
      return answer(
        () => provider.journey(tripId),
        (journey) =>
          !!journey?.stops.some((stop) => stop.canceled || stop.delaySeconds !== undefined),
      );
    },
  });
}
