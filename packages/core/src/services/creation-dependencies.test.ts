import { describe, expect, it } from "vitest";
import { composeDependencyConditions, composeDependencyWaitSeconds } from "./creation-dependencies";

const config = {
  services: {
    web: {
      depends_on: {
        api: { condition: "service_healthy" },
        init: { condition: "service_started" },
        tiles: {},
      },
    },
    api: { depends_on: { postgis: { condition: "service_healthy" } } },
    worker: { depends_on: ["init", "api"] },
    init: {},
    tiles: {},
    postgis: {},
  },
};

describe("composeDependencyConditions", () => {
  it("splits the direct dependencies by the condition the targets declare", () => {
    expect(composeDependencyConditions(config, ["web"])).toEqual({
      healthy: ["api"],
      started: ["init", "tiles"],
    });
  });

  it("leaves the targets out and lets a healthy need win", () => {
    expect(composeDependencyConditions(config, ["web", "api", "worker"])).toEqual({
      healthy: ["postgis"],
      started: ["init", "tiles"],
    });
    expect(composeDependencyConditions(config, ["web", "worker"])).toEqual({
      healthy: ["api"],
      started: ["init", "tiles"],
    });
  });

  it("refuses a condition Compose would wait for differently and a missing dependency", () => {
    expect(() =>
      composeDependencyConditions(
        {
          services: {
            web: { depends_on: { init: { condition: "service_completed_successfully" } } },
            init: {},
          },
        },
        ["web"],
      ),
    ).toThrow("Service creation dependencies unavailable");
    expect(() =>
      composeDependencyConditions({ services: { web: { depends_on: ["gone"] } } }, ["web"]),
    ).toThrow("Service creation dependencies unavailable");
  });
});

describe("composeDependencyWaitSeconds", () => {
  it("allows half of the remaining budget, in whole seconds, and at least one", () => {
    expect(composeDependencyWaitSeconds(600_000)).toBe(300);
    expect(composeDependencyWaitSeconds(59_999)).toBe(29);
    expect(composeDependencyWaitSeconds(0)).toBe(1);
  });
});
