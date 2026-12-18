/** The runtime bundles the CLI and data-manager images run, built
 * once per test process from this checkout into ignored `dist-temp`
 * directories beside each package's `dist`. */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";

export interface RuntimeBundles {
  /** Directory holding `cli.mjs` and `release-helper.mjs`. */
  cli: string;
  /** Directory holding `supervisor.mjs` and the service's worker modules. */
  dataManager: string;
}

let built: Promise<RuntimeBundles> | undefined;

export function runtimeBundles(repo: string): Promise<RuntimeBundles> {
  built ??= (async () => {
    const { buildRuntimeBundle, RUNTIME_BUNDLES, writeRuntimeBundle } = createRequire(
      import.meta.url,
    )(join(repo, "scripts/build-runtime-bundles.mjs"));
    const directories: string[] = [];
    process.once("exit", () => {
      for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    });
    const build = async (name: "cli" | "data-manager", packageDir: string) => {
      const parent = join(repo, packageDir, "dist-temp");
      mkdirSync(parent, { recursive: true });
      const outdir = mkdtempSync(join(parent, "crash-"));
      directories.push(outdir);
      writeRuntimeBundle(
        await buildRuntimeBundle(repo, name, {
          ...RUNTIME_BUNDLES[name],
          outdir: relative(repo, outdir),
        }),
      );
      return outdir;
    };
    const cli = await build("cli", "packages/cli");
    // An installed release launches its release helper from this bundle,
    // and the launcher runs the operator's CLI from it.
    for (const entry of ["release-helper.mjs", "cli.mjs"])
      if (!existsSync(join(cli, entry))) throw new Error(`The CLI bundle lacks ${entry}`);
    return {
      cli,
      dataManager: await build("data-manager", "services/data-manager"),
    };
  })();
  return built;
}
