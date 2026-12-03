import { describe, expect, it } from "vitest";
import {
  HOST_PLATFORM_VERSIONS,
  incompatibleRequirements,
  PLATFORM_VERSION,
  satisfiesWebPlatformVersion,
  WEB_PLATFORM_VERSION,
} from "./platform";

describe("incompatibleRequirements", () => {
  it("reports each requirement the host does not meet, once per reason", () => {
    const host = { platform: "2.0", webPlatform: "1.4" };
    expect(
      incompatibleRequirements(
        [
          { kind: "service", id: "tiles", platform: "1.0" },
          { kind: "integration", id: "overlay", platform: "2.0", webPlatform: "1.5" },
          { kind: "integration", id: "weather", platform: "2.0" },
          { kind: "integration", id: "panel", platform: "2.0", webPlatform: "" },
        ],
        host,
      ),
    ).toEqual([
      { kind: "service", id: "tiles", platform: "1.0", reason: "platform", required: "1.0" },
      {
        kind: "integration",
        id: "overlay",
        platform: "2.0",
        webPlatform: "1.5",
        reason: "webPlatform",
        required: "1.5",
      },
      {
        kind: "integration",
        id: "panel",
        platform: "2.0",
        webPlatform: "",
        reason: "webPlatform",
        required: "",
      },
    ]);
  });
  it("leaves a backend-only integration alone when only the web protocol moved", () => {
    expect(
      incompatibleRequirements([{ kind: "integration", id: "weather", platform: "1.0" }], {
        platform: "1.0",
        webPlatform: "2.0",
      }),
    ).toEqual([]);
  });
  it("uses this release's two versions by default", () => {
    expect(HOST_PLATFORM_VERSIONS).toEqual({
      platform: PLATFORM_VERSION,
      webPlatform: WEB_PLATFORM_VERSION,
    });
    expect(
      incompatibleRequirements([{ kind: "extension", id: "example", platform: "1.0" }]),
    ).toEqual([]);
  });
});

describe("protocol versions", () => {
  it("publishes version 1.0 of both protocols", () => {
    expect(PLATFORM_VERSION).toBe("1.0");
    expect(WEB_PLATFORM_VERSION).toBe("1.0");
  });
  it("accepts a web requirement of the same major and an equal or lower minor", () => {
    expect(satisfiesWebPlatformVersion("1.0", "1.3")).toBe(true);
    expect(satisfiesWebPlatformVersion("1.4", "1.3")).toBe(false);
    expect(satisfiesWebPlatformVersion("2.0", "1.3")).toBe(false);
    expect(satisfiesWebPlatformVersion("1")).toBe(false);
  });
});
