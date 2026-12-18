// Build the same three examples a developer gets. Only this disposable overlay
// has seed data, a shorter cleanup interval and a switch to refuse startup.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = process.argv[2];
const cli = fileURLToPath(new URL("../../packages/extension-cli/dist/cli.js", import.meta.url));
function run(...args) {
  execFileSync(process.execPath, [cli, ...args], { stdio: "inherit" });
}

const integrations = [];
for (const [id, domain] of [
  ["sample-search", "geocoding"],
  ["sample-facts", "knowledge"],
  ["sample-overlay", null],
]) {
  const source = join(dir, id);
  const archive = join(dir, `${id}.tar.gz`);
  if (domain) {
    run("scaffold", "provider", id, "--domain", domain, "--out", dir);
  } else {
    run("scaffold", "overlay", id, "--out", dir);
    const entry = join(source, "src/backend/index.ts");
    const backend = readFileSync(entry, "utf8");
    writeFileSync(
      join(source, "src/backend/overlay.ts"),
      backend.replace("15 * 60 * 1000", "60_000"),
    );
    writeFileSync(
      entry,
      `
import type { IntegrationContext } from "@openmapx/integration-sdk";
import { setup as setupOverlay } from "./overlay.js";
export async function setup(ctx: IntegrationContext) {
  const failed = await ctx.db!.execute<{ id: string }[]>(
    "select id from ext_sample_overlay.item where id = 'fail-load'"
  );
  if (failed.length) throw Error("packed example refused startup");
  setupOverlay(ctx);
}
`,
    );
    writeFileSync(
      join(source, "migrations/0002_seed.sql"),
      `
insert into ext_sample_overlay.item (id, title, lng, lat, updated_at) values
  ('observatory', 'Sample Observatory', 13.405, 52.52, now()),
  ('expired', 'Expired', 0, 0, now() - interval '31 days');
`,
    );
  }
  run("build", source);
  run("package", source, "--out", archive);
  run("check-install", archive);
  integrations.push({
    id,
    artifact: `https://packed.invalid/${id}.tar.gz`,
    sha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
  });
}

writeFileSync(
  join(dir, "entry.json"),
  JSON.stringify({
    id: "packed-examples",
    name: "Packed examples",
    version: "1.0.0",
    minPlatform: "1.0",
    catalogUrl: "https://packed.invalid/catalog.json",
    trust: "community",
    integrations,
  }),
);
