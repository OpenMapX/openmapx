import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

describe("server HTTP import boundaries", () => {
  it.each([
    ["core server-api", "../api/server.ts"],
    ["admin deployment", "../../../../apps/web/src/lib/admin/serverDeployment.ts"],
  ])("bundles %s without React, query caches or host services", async (_name, relativeEntry) => {
    const entry = fileURLToPath(new URL(relativeEntry, import.meta.url));
    const result = await build({
      bundle: true,
      format: "esm",
      metafile: true,
      platform: "node",
      stdin: {
        contents: `import * as server from ${JSON.stringify(entry)}; export { server };`,
        resolveDir: fileURLToPath(new URL("..", import.meta.url)),
        sourcefile: "server-http-namespace.ts",
      },
      treeShaking: false,
      write: false,
    });

    expect(result.errors).toEqual([]);
    const inputs = Object.keys(result.metafile.inputs);
    // The pure platform/release value schemas, the backup label and recipient
    // vocabularies and the import-free core service IDs live beside host services. Their precise
    // exceptions below must never introduce a Node builtin.
    expect(
      Object.values(result.metafile.outputs)
        .flatMap((output) => output.imports)
        .filter((entry) => entry.external && isBuiltin(entry.path)),
    ).toEqual([]);
    expect(inputs.some((path) => path.endsWith("/api/client.ts"))).toBe(true);
    expect(
      inputs.filter((path) =>
        /(?:^|\/)(?:react|react-dom|@tanstack)(?:\/|@)|packages\/core\/src\/(?:index\.ts|hooks\/|stores\/|server(?:\.ts|\/)|services\/(?!data-manager\/contracts\/|platform-configuration\.ts$|release-selection\.ts$|core-service-ids\.ts$|backup-labels\.ts$|backup-recipients\.ts$))|\/admin\/serviceAdmin\.ts/.test(
          path,
        ),
      ),
    ).toEqual([]);
  });
});

describe("web-facing schema import boundaries", () => {
  // The age implementation, post-quantum code included, belongs to the server:
  // the schemas a browser loads check a recipient's form, never its key bytes.
  it.each([
    ["api contracts", "../api/contracts/index.ts"],
    ["platform configuration", "../services/platform-configuration.ts"],
  ])("bundles the %s without age-encryption", async (_name, relativeEntry) => {
    const entry = fileURLToPath(new URL(relativeEntry, import.meta.url));
    const result = await build({
      bundle: true,
      format: "esm",
      metafile: true,
      platform: "browser",
      stdin: {
        contents: `import * as schemas from ${JSON.stringify(entry)}; export { schemas };`,
        resolveDir: fileURLToPath(new URL("..", import.meta.url)),
        sourcefile: "web-schema-namespace.ts",
      },
      treeShaking: false,
      write: false,
      logLevel: "silent",
    });

    expect(result.errors).toEqual([]);
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.some((path) => path.endsWith("/services/backup-recipients.ts"))).toBe(true);
    expect(
      inputs.filter((path) => /(?:^|\/)(?:age-encryption|@noble\/post-quantum)[@/]/.test(path)),
    ).toEqual([]);
    expect(inputs.filter((path) => path.endsWith("/services/backup-encryption.ts"))).toEqual([]);
  });
});
