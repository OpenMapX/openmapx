import { describe, expect, it } from "vitest";
import type { LoadedIntegration } from "../loader";
import { providerHealth } from "../provider-health";

const installed = (id: string): LoadedIntegration =>
  ({ id, config: {}, providers: new Map([["hazards", [{ id }]]]) }) as never;

describe("providerHealth", () => {
  it("is up with a provider of the domain and not configured without one", () => {
    const health = (integrations: LoadedIntegration[]) =>
      providerHealth(
        { getProviderOrder: () => [], getIntegrationsByDomain: () => integrations },
        "hazards",
      );
    expect(health([installed("acme-hazards")])).toEqual({ status: "up" });
    expect(health([])).toEqual({
      status: "unconfigured",
      error: "No provider of hazards is installed",
    });
  });
});
