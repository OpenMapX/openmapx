import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsInAgent } from "../src/lib/agent-integrations";

vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    services: { ...actual.services, embeddedBuiltInIntegrationManifests: vi.fn(() => null) },
  };
});

function embeddedManifests() {
  vi.mocked(services.embeddedBuiltInIntegrationManifests).mockReturnValue(
    {} as ReturnType<typeof services.embeddedBuiltInIntegrationManifests>,
  );
}

afterEach(() => {
  vi.mocked(services.embeddedBuiltInIntegrationManifests).mockReturnValue(null);
  vi.unstubAllEnvs();
});

describe("runsInAgent", () => {
  it("is false for a CLI without embedded service files", () => {
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", undefined);
    expect(runsInAgent()).toBe(false);
  });

  it("is true for the agent image's CLI that no launcher started", () => {
    embeddedManifests();
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", undefined);
    expect(runsInAgent()).toBe(true);
  });

  it("is false under the launcher", () => {
    embeddedManifests();
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    expect(runsInAgent()).toBe(false);
  });
});
