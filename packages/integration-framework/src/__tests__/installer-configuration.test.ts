import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { installIntegration, packageIntegration, validateIntegrationDirectory } from "../installer";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.each([
  ["^https://www\\.ndbc\\.noaa\\.gov/", false],
  ["^https://www[.]ndbc[.]noaa[.]gov/", true],
] as const)(
  "uses one schema rule for directory, package and installation: %s",
  async (pattern, accepted) => {
    const root = mkdtempSync(join(tmpdir(), "integration-config-"));
    roots.push(root);
    const source = join(root, "source");
    mkdirSync(source);
    writeFileSync(
      join(source, "manifest.json"),
      JSON.stringify({
        id: "pattern-demo",
        version: "1.0.0",
        platform: "1.0",
        quality: "community",
        domains: ["knowledge"],
        configSchema: { type: "object", properties: { feedUrl: { type: "string", pattern } } },
      }),
    );
    const validation = validateIntegrationDirectory(source);
    expect(validation.valid).toBe(accepted);
    const pack = () =>
      packageIntegration({ rootDir: root, source, outFile: join(root, "artifact.tar.gz") });
    const install = () => installIntegration({ rootDir: root, source });
    if (accepted) {
      await expect(pack()).resolves.toMatchObject({ id: "pattern-demo" });
      await expect(install()).resolves.toMatchObject({ id: "pattern-demo" });
    } else {
      expect(validation.errors.join(" ")).toMatch(/feedUrl\.pattern.*\[\.\]/);
      await expect(pack()).rejects.toThrow(/feedUrl\.pattern.*\[\.\]/);
      await expect(install()).rejects.toThrow(/feedUrl\.pattern.*\[\.\]/);
    }
  },
);
