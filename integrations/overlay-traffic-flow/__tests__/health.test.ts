import type { LoadedIntegration, RoadConditionsProvider } from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { setup } from "../index";

function provider(id: string, withFlow: boolean): LoadedIntegration {
  const roads = {
    id,
    getEvents: vi.fn(),
    ...(withFlow ? { getFlow: vi.fn() } : {}),
  } as unknown as RoadConditionsProvider;
  return { id, config: {}, providers: new Map([["road-conditions", [roads]]]) } as never;
}

async function healthWith(martin: boolean, installed: LoadedIntegration[]) {
  const ctx = createMockIntegrationContext({ id: "overlay-traffic-flow" });
  ctx.getIntegrationsByDomain = () => installed;
  ctx.getRequiredService = (id) =>
    martin && id === "martin" ? { serviceId: id, url: "http://martin", enabled: true } : null;
  setup(ctx);
  return (await ctx.registered.healthChecks[0]?.())?.status;
}

describe("traffic flow overlay health", () => {
  it("needs both the tile server and an installed flow provider", async () => {
    expect(await healthWith(true, [provider("events-only", false), provider("flow", true)])).toBe(
      "up",
    );
    expect(await healthWith(true, [provider("events-only", false)])).toBe("unconfigured");
    expect(await healthWith(false, [provider("flow", true)])).toBe("unconfigured");
  });
});
