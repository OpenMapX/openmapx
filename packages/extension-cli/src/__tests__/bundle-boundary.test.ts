import { resolve } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("keeps remote installation transports out of the standalone CLI bundle", async () => {
  const result = await build({
    entryPoints: [resolve(import.meta.dirname, "../cli.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["commander", "esbuild", "typescript"],
    write: false,
    metafile: true,
  });
  const delivered = Object.values(result.metafile.outputs).flatMap((output) =>
    Object.entries(output.inputs)
      .filter(([, value]) => value.bytesInOutput > 0)
      .map(([path]) => path),
  );
  expect(
    delivered.filter((path) => /(?:\/undici\/|\/safe-download\.ts$|\/git-clone\.ts$)/.test(path)),
  ).toEqual([]);
});
