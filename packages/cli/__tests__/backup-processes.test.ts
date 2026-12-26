import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  WriteStream,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBackup } from "../src/commands/backup";
import {
  BackupWriterUnresolvedError,
  pgDumpToFile,
  tarVolumeToFile,
} from "../src/commands/backup-processes";
import { withCliExecutionDeadline } from "../src/lib/execution-deadline";
import { ARCHIVE_VOLUME_SCRIPT } from "../src/lib/volume-restore";
import { writeRecoveryKitSources } from "./helpers/recovery-kit-sources";

vi.mock("@openmapx/core/storage", async (original) => ({
  ...(await original<typeof import("@openmapx/core/storage")>()),
  measureStorage: (await import("./helpers/backup-storage")).roomyBackupsStorage,
}));

let root: string;
const REF = `ghcr.io/openmapx/cli@sha256:${"a".repeat(64)}`;
const signal = new AbortController().signal;

/** Every `docker` invocation the fixture saw. */
function dockerCommands(): string[][] {
  return readFileSync(join(root, "commands"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
}

/** The arguments of the archive helper's `docker run`. */
function runArgs(): string[] {
  const run = dockerCommands().find((args) => args[0] === "run");
  if (!run) throw Error("No archive helper ran");
  return run;
}

/** The fixture's behaviour, read by its `docker` from beside itself. */
function fixtureMode(mode: string) {
  writeFileSync(join(root, "mode"), mode);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-backup-transport-"));
  mkdirSync(join(root, "services/postgis"), { recursive: true });
  writeRecoveryKitSources(join(root, "infra/docker"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(root, "apps/api/src/db/migrations/meta"), { recursive: true });
  writeFileSync(
    join(root, "apps/api/src/db/migrations/meta/_journal.json"),
    JSON.stringify({ entries: [{ tag: "0000_baseline", when: 1000 }] }),
  );
  writeFileSync(
    join(root, "services/postgis/service.json"),
    JSON.stringify({
      id: "postgis",
      name: "Synthetic database",
      version: "1.0.0",
      quality: "built-in",
      container: {
        image: "synthetic/postgres",
        tag: "fixture",
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [{ name: "openmapx-pgdata", mountAt: "/db", backup: true, backupMode: "pg_dump" }],
    }),
  );
  // Only these fixed transport calls are accepted. Nothing can reach real Docker.
  writeFileSync(
    join(root, "bin/docker"),
    `#!${process.execPath}
const args = process.argv.slice(2);
const fs = require('node:fs');
const path = require('node:path');
// Compose runs with a reduced environment, so the fixture finds its state
// beside itself rather than in variables.
const file = name => path.join(path.dirname(__dirname), name);
const mode = fs.readFileSync(file('mode'), 'utf8');
fs.appendFileSync(file('commands'), JSON.stringify(args) + '\\n');
if (args[0] === 'compose' && args.includes('ps')) {
  process.stdout.write(JSON.stringify([{Service:'postgis',State:'running',Name:'openmapx-postgis'}]));
  process.exit(0);
}
if (args[0] === 'compose' && args.includes('config')) {
  process.stdout.write(JSON.stringify({name:'fixture',volumes:{'openmapx-pgdata':{name:'fixture_pgdata'}}}));
  process.exit(0);
}
if (args[0] === 'compose' && args.some(arg => arg.includes('drizzle.__drizzle_migrations'))) {
  process.stdout.write('1000|f|f|\\n');
  process.exit(0);
}
if (args[0] === 'compose' && (args.includes('start') || args.includes('stop'))) process.exit(0);
if (args[0] === 'image' && args[1] === 'inspect' && args.length === 3) {
  if (mode === 'helper-missing') { console.error('Error: No such image: ' + args[2]); process.exit(1); }
  process.stdout.write('[{}]');
  process.exit(0);
}
if (args[0] === 'image' && args[1] === 'pull') { console.error('manifest unknown'); process.exit(1); }
if (args[0] === 'rm') {
  if (!args[2].startsWith('openmapx-backup-tar-') || args.includes('-v')) process.exit(73);
  if (fs.existsSync(file('container'))) {
    const state = JSON.parse(fs.readFileSync(file('container')));
    if (state.name !== args[2]) process.exit(74);
    let alive = false;
    try { process.kill(state.pid, 0); alive = true; } catch {}
    if (alive) { console.error('client not reaped'); process.exit(76); }
    if (mode === 'tar-unresolved') process.exit(1);
    fs.unlinkSync(file('container'));
  }
  process.exit(0);
}
if (args[0] === 'ps') {
  if (fs.existsSync(file('container'))) {
    const state = JSON.parse(fs.readFileSync(file('container')));
    if (!args.includes('label=' + state.label)) process.exit(75);
    process.stdout.write('a'.repeat(64) + '\\n');
  }
  process.exit(0);
}
if (args[0] === 'run') {
  if (mode === 'tar-init-missing') { console.error('docker-init not found'); process.exit(125); }
  // Like the helper's tar: the archive goes to standard output only.
  if (!args[args.length - 1].includes('exec tar -czf - ')) { console.error('Unexpected archive output'); process.exit(72); }
  const zlib = require('node:zlib');
  if (mode.startsWith('tar-hold') || mode === 'tar-unresolved') {
    process.stdout.write(zlib.gzipSync('synthetic archive').subarray(0, 8));
    fs.writeFileSync(file('container'),JSON.stringify({name:args[args.indexOf('--name')+1],label:args[args.indexOf('--label')+1],pid:process.pid}));
    process.on('SIGTERM', () => {
      fs.writeFileSync(file('finished'),'client ended');
      process.exit(130);
    });
    fs.writeFileSync(file('started.partial'),String(process.pid));
    fs.renameSync(file('started.partial'),file('started'));
    setInterval(() => {},1000);
  } else if (mode === 'tar-corrupt') {
    process.stdout.write('not gzip');
    process.exitCode = 0;
  } else {
    if (mode === 'tar-chatty') {
      process.stdout.write(zlib.gzipSync('progress'.repeat(150000)));
      process.stderr.write('warning'.repeat(15000));
    } else process.stdout.write(zlib.gzipSync('synthetic archive'));
    process.exitCode = 0;
  }
} else if (args[0] !== 'compose' || !args.includes('exec') || !args.includes('pg_dump')) {
  console.error('Unexpected fixture command'); process.exit(71);
} else if (mode === 'docker-refused') {
  process.stderr.write('service postgis is not running');
  process.exitCode = 1;
} else {
const marker = args.indexOf('openmapx-backup-pg-dump');
const token = marker >= 0 ? args[marker + 1] : 'unconfirmed';
if (mode.startsWith('hold')) {
  process.stdout.on('error', () => {});
  let ending = false;
  const finish = () => {
    if (ending) return;
    ending = true;
    setTimeout(() => {
      fs.writeFileSync(file('finished'), 'settled');
      process.stderr.write('\\n' + token + ' DONE 130\\n');
      process.exit(130);
    }, 100);
  };
  process.stdin.on('end', () => { if (mode !== 'hold-ignore') finish(); });
  process.stdin.resume();
  process.on('SIGTERM', () => { if (mode !== 'hold-ignore') finish(); });
  process.on('SIGINT', () => { if (mode !== 'hold-ignore') finish(); });
  fs.writeFileSync(file('started.partial'), String(process.pid));
  fs.renameSync(file('started.partial'), file('started'));
  setInterval(() => process.stdout.write('SELECT 1;\\n'), 20);
} else {
  process.stdout.write('SELECT 1;\\n');
  if (mode === 'bash-missing') process.exit(127);
  if (mode !== 'unconfirmed') {
    if (mode === 'diagnostics') process.stderr.write('x'.repeat(100000) + '\\nno trailing newline');
    const actual = mode === 'wrong-token' ? 'another-token' : token;
    const record = '\\n' + actual + ' DONE ' + (mode === 'failed-dump' ? 7 : 0) + '\\n';
    process.stderr.write(record);
    if (mode === 'duplicate') process.stderr.write(record);
  }
  process.exitCode = 0;
}
}
`,
    { mode: 0o700 },
  );
  vi.stubEnv("PATH", `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`);
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis");
  vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
  vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", REF);
  fixtureMode("complete");
});

it.each(["wrong-token", "duplicate"])("refuses a %s completion record", async (mode) => {
  fixtureMode(mode);
  await expect(createBackup({ rootDir: root, name: "malformed" })).rejects.toThrow(
    /dump completion.*unconfirmed/i,
  );
});

it("refuses a failed dump even when its Docker client exits zero", async () => {
  fixtureMode("failed-dump");
  await expect(createBackup({ rootDir: root, name: "failed" })).rejects.toThrow(/pg_dump failed/);
});

it("recovers a completion line after oversized diagnostics and a missing newline", async () => {
  fixtureMode("diagnostics");
  await expect(createBackup({ rootDir: root, name: "diagnostics" })).resolves.toMatchObject({
    name: "diagnostics",
  });
});

it("reports a missing Bash prerequisite distinctly", async () => {
  fixtureMode("bash-missing");
  await expect(createBackup({ rootDir: root, name: "missing" })).rejects.toThrow(
    "Bash unavailable in postgis image",
  );
});

it("keeps Docker diagnostics and exit status when the dump has no completion record", async () => {
  fixtureMode("docker-refused");
  await expect(createBackup({ rootDir: root, name: "refused" })).rejects.toThrow(
    "pg_dump completion is unconfirmed for postgis (exit 1): service postgis is not running",
  );
});

it.each(["hold", "hold-ignore"])(
  "drains the %s client before cancellation returns",
  async (mode) => {
    fixtureMode(mode);
    const controller = new AbortController();
    const run = pgDumpToFile(
      { cwd: root, composeArgs: ["compose"] },
      "postgis",
      "postgres",
      "synthetic",
      join(root, "partial.gz"),
      "manual",
      controller.signal,
    );
    const observed = run.catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(existsSync(join(root, "started"))).toBe(true), {
        timeout: 5000,
      });
      const pid = Number(readFileSync(join(root, "started"), "utf8"));
      controller.abort(Error("Operator cancelled"));
      expect(await observed).toEqual(Error("Operator cancelled"));
      expect(() => process.kill(pid, 0)).toThrow();
      expect(existsSync(join(root, "finished"))).toBe(mode === "hold");
    } finally {
      controller.abort();
      await observed;
    }
  },
);

it("waits for the client when the output file fails", async () => {
  fixtureMode("hold");
  // An immediate open failure can kill the child before it installs its
  // handlers. Fail the first write from the running dump instead.
  const failure = new Error("disk full");
  const write = vi.spyOn(WriteStream.prototype, "write").mockImplementationOnce(function (
    this: WriteStream,
  ) {
    this.destroy(failure);
    return false;
  });
  try {
    await expect(
      pgDumpToFile(
        { cwd: root, composeArgs: ["compose"] },
        "postgis",
        "postgres",
        "synthetic",
        join(root, "partial.gz"),
        "manual",
      ),
    ).rejects.toBe(failure);
  } finally {
    write.mockRestore();
  }
  expect(existsSync(join(root, "finished"))).toBe(true);
});

it("does not launch an already cancelled dump", async () => {
  const controller = new AbortController();
  controller.abort(Error("Already cancelled"));
  await expect(
    pgDumpToFile(
      { cwd: root, composeArgs: ["compose"] },
      "postgis",
      "postgres",
      "synthetic",
      join(root, "absent.gz"),
      "manual",
      controller.signal,
    ),
  ).rejects.toThrow("Already cancelled");
  expect(existsSync(join(root, "absent.gz"))).toBe(false);
});

it("spends the existing CLI deadline and drains the client before refusing completion", async () => {
  fixtureMode("hold");
  vi.stubEnv("OPENMAPX_CLI_DEADLINE_AT", String(Date.now() + 1000));
  await expect(
    withCliExecutionDeadline(["backup", "create"], () =>
      pgDumpToFile(
        { cwd: root, composeArgs: ["compose"] },
        "postgis",
        "postgres",
        "synthetic",
        join(root, "deadline.gz"),
        "manual",
      ),
    ),
  ).rejects.toThrow("Execution deadline elapsed");
  expect(existsSync(join(root, "finished"))).toBe(true);
  const pid = Number(readFileSync(join(root, "started"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("refuses a clean Docker exit without a dump completion record", async () => {
  fixtureMode("unconfirmed");
  await expect(createBackup({ rootDir: root, name: "incomplete" })).rejects.toThrow(
    /dump completion.*unconfirmed/i,
  );
});

it("writes pg_dump's custom-format archive unchanged after confirmed completion", async () => {
  const result = await createBackup({ rootDir: root, name: "complete" });
  const volume = result.manifest.components[0];
  if (!volume) throw Error("Missing fixture backup component");
  expect(result.manifest.formatVersion).toBe(1);
  expect(volume).toMatchObject({
    kind: "database",
    postgresUser: "postgres",
    postgresDb: "openmapx",
  });
  expect(volume?.file).toBe("postgis__openmapx-pgdata.dump");
  expect(readFileSync(join(result.directory, volume.file)).toString()).toBe("SELECT 1;\n");
  const commands = readFileSync(join(root, "commands"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(commands.find((args) => args.includes("pg_dump"))).toContain("--format=custom");
});

it.each([
  { name: "manual", services: undefined, labels: undefined },
  { name: "pre-update-manual", services: ["postgis"], labels: undefined },
  { name: "scheduled", services: undefined, labels: { "openmapx.purpose": "scheduled" } },
])(
  "omits derived schemas and publication state from a $name backup",
  async ({ name, services, labels }) => {
    await createBackup({ rootDir: root, name, serviceIds: services, labels });
    const command = readFileSync(join(root, "commands"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
      .find((args) => args.includes("pg_dump"));
    const exclusions = command?.filter((arg) => arg.startsWith("--exclude-"));
    expect(exclusions?.sort()).toEqual(
      [
        ...[
          "osm_search",
          "notable_places",
          "overture_places",
          "ambient_places",
          "overture_embeddings",
        ].flatMap((schema) =>
          ["", "__staging", "__previous"].map((suffix) => `--exclude-schema=${schema}${suffix}`),
        ),
        ...[
          "data_manager.feed_state",
          "data_manager.overture_release",
          "data_manager.offline_package_job",
          "data_manager.offline_package_job_owner",
          "data_manager.offline_package_artifact_reference",
          "public.session",
          "public.session_auth_assurance",
          "public.verification",
          "public.mobile_auth_handoff",
          "public.oauth_access_token",
          "public.oauth_refresh_token",
          "public.jwks",
        ].map((table) => `--exclude-table-data=${table}`),
      ].sort(),
    );
  },
);

it.each(["pre-update", "pre-extension-update"])(
  "keeps the published data for %s rollback and leaves Dawarich intact",
  async (purpose) => {
    await createBackup({
      rootDir: root,
      name: "scope",
      serviceIds: ["postgis"],
      labels: { "openmapx.purpose": purpose },
    });
    await pgDumpToFile(
      { cwd: root, composeArgs: ["compose"] },
      "dawarich-postgis",
      "postgres",
      "dawarich",
      join(root, "timeline.dump"),
      "manual",
    );
    const dumps = readFileSync(join(root, "commands"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
      .filter((args) => args.includes("pg_dump"))
      .map((args) => args.slice(args.indexOf("pg_dump")));
    expect(dumps).toEqual([
      [
        "pg_dump",
        "--format=custom",
        "--exclude-schema=osm_search__staging",
        "--exclude-schema=osm_search__previous",
        "--exclude-schema=notable_places__staging",
        "--exclude-schema=notable_places__previous",
        "--exclude-schema=overture_places__staging",
        "--exclude-schema=overture_places__previous",
        "--exclude-table=overture_places.osm_pois__staging",
        "--exclude-table=overture_places.osm_pois__previous",
        "--exclude-table=overture_places.poi_conflation_link__previous",
        "--exclude-table=overture_places.poi_conflation_proposal",
        "--exclude-table=ambient_places.candidate_*",
        "--exclude-table-data=overture_places.poi_conflation_candidate",
        "--exclude-table-data=overture_places.poi_conflation_component",
        "--exclude-table-data=overture_places.poi_conflation_link_next",
        "--exclude-table-data=overture_embeddings.*",
        "--exclude-table-data=public.session",
        "--exclude-table-data=public.session_auth_assurance",
        "--exclude-table-data=public.verification",
        "--exclude-table-data=public.mobile_auth_handoff",
        "--exclude-table-data=public.oauth_access_token",
        "--exclude-table-data=public.oauth_refresh_token",
        "--exclude-table-data=public.jwks",
        "-U",
        "postgres",
        "openmapx",
      ],
      ["pg_dump", "--format=custom", "-U", "postgres", "dawarich"],
    ]);
  },
);

it("leaves the bearer tables' rows out of the platform dump", async () => {
  await pgDumpToFile(
    { cwd: root, composeArgs: ["compose"] },
    "postgis",
    "postgres",
    "openmapx",
    join(root, "platform.dump"),
    "manual",
  );
  const args = readFileSync(join(root, "commands"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .find((command) => command.includes("pg_dump"));
  for (const table of [
    "session",
    "session_auth_assurance",
    "verification",
    "mobile_auth_handoff",
    "oauth_access_token",
    "oauth_refresh_token",
    "jwks",
  ]) {
    expect(args).toContain(`--exclude-table-data=public.${table}`);
  }
});

/** Archives the one postgis volume with tar instead of dumping it. */
function archivedWithTar() {
  const manifestPath = join(root, "services/postgis/service.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.volumes[0].backupMode = "tar";
  writeFileSync(manifestPath, JSON.stringify(manifest));
}

it("archives to standard output with the pinned helper as root without network or pull", async () => {
  await tarVolumeToFile("openmapx_traefik-acme", root, "traefik__traefik-acme.tar.gz", signal, {
    helperImage: REF,
  });
  const args = runArgs();
  // Its presence is checked first; the run itself never pulls.
  expect(dockerCommands().slice(0, 1)).toEqual([["image", "inspect", REF]]);
  expect(args).toEqual([
    "run",
    "--pull=never",
    "--rm",
    "--init",
    "--user",
    "0:0",
    "--network",
    "none",
    "--name",
    expect.stringMatching(/^openmapx-backup-tar-[0-9a-f-]{36}$/),
    "--label",
    expect.stringMatching(/^openmapx\.backup-writer=[0-9a-f-]{36}$/),
    "--entrypoint",
    "sh",
    "-v",
    "openmapx_traefik-acme:/source:ro",
    REF,
    "-c",
    ARCHIVE_VOLUME_SCRIPT,
  ]);
  expect(args.join(" ")).not.toContain("/backup");
  expect(args).not.toContain("alpine");
});

it("archives nothing and creates no file when the helper image is missing and cannot be pulled", async () => {
  fixtureMode("helper-missing");
  await expect(
    tarVolumeToFile("v", root, "s__v.tar.gz", signal, { helperImage: REF }),
  ).rejects.toThrow(`The image ${REF} could not be pulled: manifest unknown`);
  expect(existsSync(join(root, "s__v.tar.gz"))).toBe(false);
  expect(dockerCommands()).toEqual([
    ["image", "inspect", REF],
    ["image", "pull", REF],
  ]);
});

it("refuses a helper image that is not pinned before creating the file", async () => {
  await expect(
    tarVolumeToFile("v", root, "s__v.tar.gz", signal, { helperImage: "alpine" }),
  ).rejects.toThrow("The archive helper image is not pinned");
  expect(existsSync(join(root, "s__v.tar.gz"))).toBe(false);
  expect(existsSync(join(root, "commands"))).toBe(false);
});

it("writes the archive as the CLI's own user, mode 0600, and returns its size and digest", async () => {
  const result = await tarVolumeToFile(
    "openmapx_traefik-acme",
    root,
    "traefik__traefik-acme.tar.gz",
    signal,
    { helperImage: REF },
  );
  const path = join(root, "traefik__traefik-acme.tar.gz");
  const stat = statSync(path);
  expect(stat.uid).toBe(process.getuid?.());
  expect(stat.mode & 0o777).toBe(0o600);
  const bytes = readFileSync(path);
  expect(gunzipSync(bytes).toString()).toBe("synthetic archive");
  expect(result).toEqual({
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
});

it("never writes through an existing file or link at the archive's name", async () => {
  writeFileSync(join(root, "elsewhere"), "kept");
  symlinkSync(join(root, "elsewhere"), join(root, "s__v.tar.gz"));
  await expect(
    tarVolumeToFile("v", root, "s__v.tar.gz", signal, { helperImage: REF }),
  ).rejects.toMatchObject({ code: "EEXIST" });
  expect(readFileSync(join(root, "elsewhere"), "utf8")).toBe("kept");
  // Only the helper image's presence was read; no helper ran.
  expect(dockerCommands()).toEqual([["image", "inspect", REF]]);
});

it("fails an archive whose gzip stream is corrupt and removes it", async () => {
  fixtureMode("tar-corrupt");
  await expect(
    tarVolumeToFile("v", root, "s__v.tar.gz", signal, { helperImage: REF }),
  ).rejects.toThrow("Archive s__v.tar.gz failed its gzip check");
  expect(existsSync(join(root, "s__v.tar.gz"))).toBe(false);
});

it("records the archive's own size and digest in the manifest", async () => {
  archivedWithTar();
  const result = await createBackup({ rootDir: root, name: "archive", serviceIds: ["postgis"] });
  const component = result.manifest.components[0];
  if (!component) throw Error("Missing archive component");
  const bytes = readFileSync(join(result.directory, component.file));
  expect(component).toMatchObject({
    kind: "volume",
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(runArgs()).toContain(REF);
});

it("writes archives the agent's prune inventory accepts", async () => {
  archivedWithTar();
  await createBackup({ rootDir: root, name: "b1", serviceIds: ["postgis"] });
  const infraDir = join(root, "infra/docker");
  expect(() => coreServices.backupPruneInventory(infraDir, 30)).not.toThrow();
  expect(coreServices.backupPruneInventory(infraDir, 30).corruptBackups).toEqual([]);
});

it("resolves no helper image for a backup that archives no volume", async () => {
  vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", undefined);
  await expect(createBackup({ rootDir: root, name: "dump-only" })).resolves.toMatchObject({
    name: "dump-only",
  });
  expect(dockerCommands().some((args) => args[0] === "run" || args[0] === "container")).toBe(false);
});

it("refuses a backup that archives a volume when no helper image is pinned, before stopping anything", async () => {
  vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", undefined);
  archivedWithTar();
  await expect(createBackup({ rootDir: root, name: "unpinned" })).rejects.toThrow(
    "No pinned helper image is available; render the stack first",
  );
  expect(existsSync(join(root, "infra/docker/backups/unpinned"))).toBe(false);
  expect(dockerCommands().some((args) => args.includes("stop"))).toBe(false);
});

it("drains chatty archive output without terminating a successful writer", async () => {
  fixtureMode("tar-chatty");
  await expect(
    tarVolumeToFile("fixture_volume", root, "archive.gz", signal, { helperImage: REF }),
  ).resolves.toMatchObject({ sizeBytes: expect.any(Number) });
  expect(gunzipSync(readFileSync(join(root, "archive.gz"))).toString()).toBe(
    "progress".repeat(150000),
  );
});

it("archives into a backups path with a comma, which no longer needs a bind", async () => {
  const oldRoot = root;
  root = `${root},comma`;
  renameSync(oldRoot, root);
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.stubEnv("PATH", `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`);
  archivedWithTar();
  await expect(
    createBackup({ rootDir: root, name: "comma", serviceIds: ["postgis"] }),
  ).resolves.toMatchObject({
    name: "comma",
  });
});

it("reaps the tar client before removing only its named and labelled helper", async () => {
  fixtureMode("tar-hold");
  const controller = new AbortController();
  const observed = tarVolumeToFile("fixture_volume", root, "archive.gz", controller.signal, {
    helperImage: REF,
  }).catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(existsSync(join(root, "started"))).toBe(true), { timeout: 5000 });
    controller.abort(Error("Cancel archive"));
    expect(await observed).toEqual(Error("Cancel archive"));
    expect(existsSync(join(root, "container"))).toBe(false);
    expect(existsSync(join(root, "archive.gz"))).toBe(false);
    const commands: string[][] = readFileSync(join(root, "commands"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const removal = commands.find((args) => args[0] === "rm");
    expect(removal).toHaveLength(3);
    expect(removal?.[1]).toBe("--force");
    expect(removal?.[2]).toMatch(/^openmapx-backup-tar-[0-9a-f-]{36}$/);
    expect(
      commands.some(
        (args) =>
          args[0] === "ps" &&
          args.includes("-aq") &&
          args.some((arg) => arg.startsWith("label=openmapx.backup-writer=")),
      ),
    ).toBe(true);
  } finally {
    controller.abort();
    await observed;
  }
});

it("reports an unresolved archive writer instead of assuming a failed removal succeeded", async () => {
  fixtureMode("tar-unresolved");
  const controller = new AbortController();
  const observed = tarVolumeToFile("fixture_volume", root, "archive.gz", controller.signal, {
    helperImage: REF,
  }).catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(existsSync(join(root, "started"))).toBe(true), { timeout: 5000 });
    controller.abort(Error("Cancel archive"));
    expect(await observed).toBeInstanceOf(BackupWriterUnresolvedError);
    expect(existsSync(join(root, "container"))).toBe(true);
    expect(existsSync(join(root, "archive.gz"))).toBe(true);
  } finally {
    controller.abort();
    await observed;
  }
});

it("can quiesce its owned helper after the existing CLI deadline expires", async () => {
  fixtureMode("tar-hold");
  vi.stubEnv("OPENMAPX_CLI_DEADLINE_AT", String(Date.now() + 1000));
  await expect(
    withCliExecutionDeadline(["backup", "create"], () =>
      tarVolumeToFile("fixture_volume", root, "archive.gz", signal, { helperImage: REF }),
    ),
  ).rejects.toThrow("Execution deadline elapsed");
  expect(existsSync(join(root, "container"))).toBe(false);
  expect(existsSync(join(root, "archive.gz"))).toBe(false);
});

it("reports the engine init prerequisite clearly and removes the empty file", async () => {
  fixtureMode("tar-init-missing");
  await expect(
    tarVolumeToFile("fixture_volume", root, "archive.gz", signal, { helperImage: REF }),
  ).rejects.toThrow("Docker init is unavailable");
  expect(existsSync(join(root, "archive.gz"))).toBe(false);
});

import { fork } from "node:child_process";

it.each([
  { signal: "SIGTERM" as const, group: false },
  { signal: "SIGINT" as const, group: false },
  { signal: "SIGTERM" as const, group: true },
  { signal: "SIGINT" as const, group: true },
])(
  "actual CLI drains its writer on $signal (group=$group)",
  { timeout: 40000 },
  async ({ signal, group }) => {
    fixtureMode("hold-ignore");
    const child = fork(
      resolve(import.meta.dirname, "../src/index.ts"),
      ["backup", "create", "--name", "interrupted"],
      {
        execArgv: ["--import", createRequire(import.meta.url).resolve("tsx/esm")],
        detached: true,
        cwd: root,
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output = (output + chunk).slice(-4096);
    });
    child.stderr?.on("data", (chunk) => {
      output = (output + chunk).slice(-4096);
    });
    const exited = new Promise<unknown>((resolveExit, reject) => {
      child.once("exit", (code, exitSignal) => resolveExit({ code, signal: exitSignal }));
      child.once("error", reject);
    }).catch((error: unknown) => error);
    try {
      // The writer starts after the forked CLI transpiles and loads the CLI and
      // core sources, which takes about 2 s cold locally and over 5 s on a busy
      // runner: only the drain below is bounded tightly.
      await vi.waitFor(() => expect(existsSync(join(root, "started")), output).toBe(true), {
        timeout: 20000,
      });
      const writer = Number(readFileSync(join(root, "started"), "utf8"));
      if (!child.pid) throw Error("Missing owned CLI fixture PID");
      if (group) process.kill(-child.pid, signal);
      else {
        child.kill(signal);
        child.kill(signal); // Repeat Node-only signals must not bypass draining.
      }
      await vi.waitFor(
        () => expect(child.exitCode !== null || child.signalCode !== null, output).toBe(true),
        { timeout: 5000 },
      );
      expect(await exited, output).toEqual({ code: 130, signal: null });
      expect(() => process.kill(writer, 0)).toThrow();
      expect(existsSync(join(root, "infra/docker/backups/interrupted"))).toBe(false);
    } finally {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
      await exited;
    }
  },
);
