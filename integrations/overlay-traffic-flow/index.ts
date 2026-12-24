import {
  collectOrderedProviders,
  type HealthCheckResult,
  type HostIntegrationContext,
  type RoadConditionsProvider,
} from "@openmapx/integration-framework";

/**
 * The overlay makes no request of its own: the browser reads the tiles that
 * Martin serves from the database of the installed flow provider. So it is set
 * up exactly when Martin runs and such a provider is installed. Martin alone
 * always lists the tiles, but cannot answer for them.
 */
export function setup(ctx: HostIntegrationContext): void {
  ctx.registerHealthCheck(async (): Promise<HealthCheckResult> => {
    if (!ctx.getRequiredService("martin")?.enabled) {
      return { status: "unconfigured", error: "martin service not enabled" };
    }
    const hasFlow = collectOrderedProviders<RoadConditionsProvider>(ctx, "road-conditions").some(
      ({ provider }) => typeof provider.getFlow === "function",
    );
    return hasFlow
      ? { status: "up" }
      : { status: "unconfigured", error: "No traffic flow provider is installed" };
  });
}
