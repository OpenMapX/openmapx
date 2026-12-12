import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

interface LicensePayload {
  notices: Array<{
    name: string;
    version: string;
    license: string;
    licenseText?: string;
  }>;
}

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = resolve(repositoryRoot, "apps/web/scripts/generate-license-notices.mjs");
const outputPath = resolve(repositoryRoot, "apps/web/src/generated/open-source-licenses.json");

it("generates the data-manager dependency and Foursquare data-source license notices", () => {
  let original: Buffer | undefined;
  try {
    original = readFileSync(outputPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  try {
    execFileSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", scriptPath],
      { cwd: repositoryRoot, stdio: "pipe" },
    );

    const payload = JSON.parse(readFileSync(outputPath, "utf8")) as LicensePayload;
    const glyphComposite = payload.notices.find(
      (notice) => notice.name === "@mapbox/glyph-pbf-composite",
    );
    const protocolBuffers = payload.notices.find((notice) => notice.name === "protocol-buffers");

    expect(glyphComposite).toEqual(
      expect.objectContaining({
        name: "@mapbox/glyph-pbf-composite",
        version: "0.0.3",
      }),
    );
    expect(glyphComposite?.licenseText).toContain("BSD 2-Clause License");
    expect(protocolBuffers).toBeDefined();
    expect(payload.notices.some(({ name }) => name === "@simplewebauthn/browser")).toBe(true);
    expect(payload.notices.some(({ name }) => name === "@better-auth/passkey")).toBe(false);
    const foursquare = payload.notices.find((notice) => notice.name === "Foursquare OS Places");

    expect(foursquare).toEqual(
      expect.objectContaining({
        name: "Foursquare OS Places",
        version: "data-source",
        license: "Apache-2.0",
        licenseUrl: "https://www.apache.org/licenses/LICENSE-2.0",
        projectUrl: "https://opensource.foursquare.com/places-notice-txt/",
      }),
    );
    expect(foursquare?.licenseText).toContain("Foursquare OS Places");
  } finally {
    if (original === undefined) {
      rmSync(outputPath, { force: true });
    } else writeFileSync(outputPath, original);
  }
});
