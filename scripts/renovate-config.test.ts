import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const config = JSON.parse(readFileSync(join(import.meta.dirname, "..", "renovate.json"), "utf8"));

describe("renovate.json", () => {
  it("restricts Renovate to the 18 line of PostGIS", () => {
    expect(config.packageRules).toContainEqual(
      expect.objectContaining({
        matchPackageNames: ["ghcr.io/baosystems/postgis"],
        allowedVersions: "/^18-/",
      }),
    );
  });

  it("keeps the PostGIS pin on that line", () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "services", "postgis", "service.json"), "utf8"),
    );
    expect(manifest.container.image).toBe("ghcr.io/baosystems/postgis");
    expect(manifest.container.tag).toMatch(/^18-/);
  });
});
