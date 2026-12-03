import { describe, expect, it } from "vitest";
import { integrationIncompatibility } from "../extension-compatibility";

describe("integrationIncompatibility", () => {
  it("refuses an integration whose web protocol this release lacks, and only when it ships web code", () => {
    expect(
      integrationIncompatibility({
        id: "overlay",
        platform: "1.0",
        webPlatform: "9.0",
        frontend: { entry: "dist/web/index.mjs" },
      }),
    ).toMatchObject({ reason: "webPlatform", required: "9.0" });
    expect(
      integrationIncompatibility({ id: "weather", platform: "1.0", webPlatform: "9.0" }),
    ).toBeNull();
    expect(integrationIncompatibility({ id: "old", platform: "9.0" })).toMatchObject({
      reason: "platform",
      required: "9.0",
    });
  });

  it("refuses a manifest that states no protocol, and web code that states no web protocol", () => {
    expect(integrationIncompatibility({ id: "bare" })).toMatchObject({
      reason: "platform",
      required: "",
    });
    expect(
      integrationIncompatibility({ id: "web", platform: "1.0", frontend: { entry: "web.mjs" } }),
    ).toMatchObject({ reason: "webPlatform", required: "" });
    expect(
      integrationIncompatibility({
        id: "fine",
        platform: "1.0",
        webPlatform: "1.0",
        frontend: { entry: "web.mjs" },
      }),
    ).toBeNull();
  });
});
