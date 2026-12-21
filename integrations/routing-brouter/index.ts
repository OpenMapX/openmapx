import { isControlledEngineUrl } from "@openmapx/core/utils/platform-endpoints";
import {
  type IntegrationContext,
  resolveIntegrationContributors,
  withRoutingContributors,
} from "@openmapx/integration-framework";
import { createBrouterProvider } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const resolved = ctx.getRequiredService("brouter");
  const endpoint = resolved?.enabled
    ? resolved.url
    : typeof ctx.config.endpoint === "string" &&
        isControlledEngineUrl(ctx.config.endpoint, ctx.config.controlledEndpoint)
      ? ctx.config.endpoint.trim()
      : undefined;
  ctx.registerHealthCheck(async () => {
    if (!endpoint) return { status: "unconfigured" };
    const { status } = await ctx.http.getText(`${endpoint.replace(/\/$/, "")}/brouter`, {
      timeoutMs: 5000,
      contentTypes: ["text/plain", "text/html", "application/json"],
      maxBytes: 65536,
      redirect: "error",
      discardErrorBody: true,
    });
    // A live BRouter may report missing coordinates on this parameter-free probe.
    return (status >= 200 && status < 300) || status === 400
      ? { status: "up" }
      : { status: "down", error: `HTTP ${status}` };
  });
  if (!endpoint) return;
  ctx.registerRoutingProvider(
    withRoutingContributors(createBrouterProvider(ctx, endpoint), () =>
      resolveIntegrationContributors(ctx, ["brouter"]),
    ),
  );
}
