import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const config = JSON.parse(readFileSync(join(import.meta.dirname, "..", "renovate.json"), "utf8"));

describe.each([
  ["postgis", 19],
  ["dawarich-postgis", 18],
])("renovate.json and %s", (serviceId, major) => {
  const file = `services/${serviceId}/service.json`;

  it(`restricts Renovate to the ${major} line of PostGIS`, () => {
    expect(config.packageRules).toContainEqual(
      expect.objectContaining({
        matchFileNames: [file],
        matchPackageNames: ["ghcr.io/baosystems/postgis"],
        allowedVersions: `/^${major}-/`,
      }),
    );
  });

  it("keeps the PostGIS pin on that line", () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", file), "utf8"));
    expect(manifest.container.image).toBe("ghcr.io/baosystems/postgis");
    expect(manifest.container.tag.startsWith(`${major}-`)).toBe(true);
  });
});
