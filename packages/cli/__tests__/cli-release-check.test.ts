import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../core/src/services/__fixtures__/release-provenance";
import { registerComposeCommands } from "../src/commands/compose";
import { registerUpdateCommands } from "../src/commands/update";
import { withLocalDeadline } from "../src/lib/execution-deadline";
import * as release from "../src/lib/release";
import { runUpdateCheck } from "../src/lib/system-update";
import { candidateOf, releaseWith } from "./helpers/release-helper-instance";

let commandDocker: release.ReleaseDockerRunner | undefined;
vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn(async (name: string, args: string[]) => {
    if (name !== "docker" || !commandDocker) throw Error("Unexpected external process");
    return commandDocker(args);
  }),
}));
const roots: string[] = [];
function manifest(id: string): services.ReleaseManifest {
  return {
    schemaVersion: 1,
    release: id,
    images: Object.fromEntries(
      services.RELEASE_IMAGE_NAMES.map((name) => [
        name,
        `ghcr.io/openmapx/${name}@sha256:${(id === "running" ? "a" : "b").repeat(64)}`,
      ]),
    ) as services.ReleaseManifest["images"],
    ...releaseProvenance(),
  };
}
async function fixture(onCopy?: (path: string) => void, options: { pinned?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "openmapx-cli-check-"));
  roots.push(root);
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  const infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { recursive: true });
  await services.commitConfigurationGeneration({
    infraDir,
    services: [],
    input: {
      domain: "maps.example.test",
      selectedRoots: [],
      serviceConfigs: [],
      serviceSecrets: [],
    },
    release: options.pinned === false ? null : manifest("running"),
  });
  const before = services.currentConfigurationGeneration(infraDir);
  const candidate = { ...manifest("candidate") };
  const docker: release.ReleaseDockerRunner = vi.fn(async (args) => {
    const ok = (stdout = "") => ({ stdout, exitCode: 0, stderr: "" });
    if (args.join(" ") === "image pull ghcr.io/openmapx/release-manifest:main")
      return ok(`Digest: sha256:${"d".repeat(64)}`);
    if (
      args.join(" ") ===
      `image inspect --format {{.Id}} ghcr.io/openmapx/release-manifest@sha256:${"d".repeat(64)}`
    )
      return ok(`sha256:${"e".repeat(64)}`);
    if (args.join(" ") === `image inspect sha256:${"e".repeat(64)}`) return ok("[]\n");
    if (args.join(" ") === `create --pull=never sha256:${"e".repeat(64)} true`)
      return ok("f".repeat(64));
    if (args[0] === "cp" && args[1] === `${"f".repeat(64)}:/release-manifest.json` && args[2]) {
      writeFileSync(args[2], JSON.stringify(candidate), { mode: 0o600 });
      onCopy?.(args[2]);
      return ok();
    }
    if (args.join(" ") === `rm -f ${"f".repeat(64)}`) return ok();
    throw Error(`Unexpected Docker command in metadata-only check: ${JSON.stringify(args)}`);
  });
  return { root, infraDir, before, candidate, docker };
}
beforeEach(() => vi.stubEnv("OPENMAPX_RELEASE", "main"));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  commandDocker = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("still removes the manifest container when the check deadline expires during copy", async () => {
  const f = await fixture();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  commandDocker = async (args) => {
    if (args[0] === "cp") {
      clock.mockReturnValue(now + 20_000);
      throw Error("copy timed out");
    }
    return f.docker(args);
  };
  await expect(
    withLocalDeadline(20_000, () => release.checkRelease({ infraDir: f.infraDir })),
  ).rejects.toThrow("copy timed out");
  expect(f.docker).toHaveBeenLastCalledWith(["rm", "-f", "f".repeat(64)]);
});

/** The pins stay those of the applied generation, which a check never replaces. */
function expectPinsUnchanged(f: Awaited<ReturnType<typeof fixture>>) {
  expect(services.currentConfigurationGeneration(f.infraDir)).toBe(f.before);
  expect(services.readAppliedRelease(f.infraDir)?.manifest.release).toBe("running");
}

describe("CLI checked candidates without selection", () => {
  it("caches exact metadata by digest while preserving the applied pins", async () => {
    const f = await fixture();
    const result = await release.checkRelease({ infraDir: f.infraDir, docker: f.docker });
    const digest = services.releaseManifestDigest(f.candidate);
    expect(result).toMatchObject({
      manifest: f.candidate,
      ociDigest: `sha256:${"d".repeat(64)}`,
      releaseId: "candidate",
      manifestDigest: digest,
      configuredSelector: "main",
    });
    expect(
      readFileSync(join(services.releaseCacheDirectory(f.infraDir), `${digest}.json`), "utf8"),
    ).toBe(services.canonicalReleaseManifest(f.candidate));
    expectPinsUnchanged(f);
  });

  it.each(["oversized", "symlink"])(
    "rejects %s copied metadata without caching it",
    async (kind) => {
      const f = await fixture((path) => {
        if (kind === "oversized") writeFileSync(path, "x".repeat(32 * 1024 + 1));
        else {
          rmSync(path);
          symlinkSync(join(f.root, "pnpm-workspace.yaml"), path);
        }
      });
      await expect(
        release.checkRelease({ infraDir: f.infraDir, docker: f.docker }),
      ).rejects.toThrow();
      expect(services.cachedReleases(f.infraDir, "ghcr.io/openmapx")).toEqual([]);
      expectPinsUnchanged(f);
      expect(f.docker).toHaveBeenLastCalledWith(["rm", "-f", "f".repeat(64)]);
    },
  );

  it("refuses a candidate of another state epoch without caching it", async () => {
    const f = await fixture();
    f.candidate.stateEpoch = services.RELEASE_STATE_EPOCH + 1;
    await expect(release.checkRelease({ infraDir: f.infraDir, docker: f.docker })).rejects.toThrow(
      "Release candidate uses installation state epoch 2, and this installation uses epoch 1. It cannot be applied in place",
    );
    expect(services.cachedReleases(f.infraDir, "ghcr.io/openmapx")).toEqual([]);
    expectPinsUnchanged(f);
  });

  it("refuses a disabled channel before any registry call", async () => {
    const f = await fixture();
    vi.stubEnv("OPENMAPX_RELEASE", "local");
    await expect(release.checkRelease({ infraDir: f.infraDir, docker: f.docker })).rejects.toThrow(
      /disabled/,
    );
    expect(f.docker).not.toHaveBeenCalled();
  });

  it("reports a checked candidate from the command without pinning it", async () => {
    const f = await fixture();
    commandDocker = f.docker;
    vi.stubEnv("OPENMAPX_ROOT_DIR", f.root);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw Error(`exit:${code}`);
    });
    const program = new Command();
    registerComposeCommands(program);
    await program.parseAsync(["compose", "release", "--check"], { from: "user" });
    expect(log.mock.calls.flat().join("\n")).toContain("Checked release: candidate");
    expect(log.mock.calls.flat().join("\n")).not.toContain("Pinned release candidate");
    expectPinsUnchanged(f);
  });

  it.each(["--status", "--clear"])(
    "rejects mixing --check with %s before taking action",
    async (other) => {
      const program = new Command().exitOverride().configureOutput({ writeErr() {} });
      registerComposeCommands(program);
      await expect(
        program.parseAsync(["compose", "release", "--check", other], { from: "user" }),
      ).rejects.toThrow(/cannot be used with/i);
    },
  );
});

describe("update check from the host", () => {
  const HEAD = releaseProvenance().databaseMigrationHead.when;
  const fingerprint = (newestMigrationAt: number | null) => async () => ({
    newestMigrationAt,
    extensionMigrations: { count: 0, newestAppliedAt: null },
  });
  /** Runs the check with the API unreachable: any request to it fails the test. */
  async function check(
    f: Awaited<ReturnType<typeof fixture>>,
    readFingerprint: () => Promise<services.DatabaseFingerprint> = fingerprint(HEAD),
  ) {
    const api = vi.fn(async () => {
      throw Error("The administrative API was called");
    });
    vi.stubGlobal("fetch", api);
    const printed: string[] = [];
    const result = await runUpdateCheck({
      infraDir: f.infraDir,
      docker: f.docker,
      readFingerprint,
      print: (line) => printed.push(line),
    });
    expect(api).not.toHaveBeenCalled();
    return { result, printed, digest: services.releaseManifestDigest(f.candidate) };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("checks a newer release without the API, records it for apply and keeps the pins", async () => {
    const f = await fixture();
    f.candidate.sourceSequence = 1001;
    const { result, printed, digest } = await check(f);
    expect(printed).toEqual([
      "Checked release: candidate",
      `Manifest digest: ${digest}`,
      "Running release: running",
      "This check found no reason to refuse it.",
      "The update repeats these checks before making changes.",
      "`openmapx update apply` reports extension compatibility before it starts.",
      `Apply it: openmapx update apply --release-id candidate --digest ${digest}`,
    ]);
    expect(result).toEqual({ releaseId: "candidate", manifestDigest: digest, refusal: null });
    // The apply reads the same record the check wrote.
    expect(services.checkedRelease(f.infraDir, "main")?.manifestDigest).toBe(digest);
    expect(
      services.readCheckedConfigurationRelease(
        f.infraDir,
        { releaseId: "candidate", manifestDigest: digest },
        services.releaseSelection(),
      ).manifestDigest,
    ).toBe(digest);
    expectPinsUnchanged(f);
  });

  it("prints the refusal of an older release, with no apply command and no database read", async () => {
    const f = await fixture();
    f.candidate.sourceSequence = 999;
    const read = vi.fn(fingerprint(HEAD));
    const { result, printed } = await check(f, read);
    expect(printed.at(-1)).toBe(
      "This release cannot be applied: build aaaaaaaaaaaa is older than the running build aaaaaaaaaaaa. To return to an older release, restore a backup taken on it.",
    );
    expect(printed.join("\n")).not.toContain("update apply");
    expect(result.refusal?.code).toBe("older");
    expect(read).not.toHaveBeenCalled();
    expectPinsUnchanged(f);
  });

  it("keeps a legacy baseline out of the proposed update path", async () => {
    const f = await fixture();
    f.candidate.sourceSequence = 1001;
    const { result, printed } = await check(f, fingerprint(1797807026266));
    expect(result.refusal?.message).toContain("provider policy baseline");
    expect(printed.join("\n")).not.toContain("Apply it");
  });
  it("refuses a release that does not know the database's schema", async () => {
    const f = await fixture();
    f.candidate.sourceSequence = 1001;
    const { result, printed } = await check(f, fingerprint(HEAD + 1));
    expect(result.refusal?.code).toBe("schema_older");
    expect(printed.at(-1)).toBe(
      `This release cannot be applied: build aaaaaaaaaaaa does not know this database's schema (${HEAD + 1}).`,
    );
    expect(printed.join("\n")).not.toContain("update apply");
  });

  it("says the schema went unchecked when the database does not answer", async () => {
    const f = await fixture();
    f.candidate.sourceSequence = 1001;
    const { result, printed, digest } = await check(f, async () => {
      throw Error("Database fingerprint unavailable");
    });
    expect(result.refusal).toBeNull();
    expect(printed.slice(3)).toEqual([
      "The database could not be read, so this check did not compare its schema with this release. The update compares it and refuses the release while PostgreSQL does not answer.",
      "The update repeats these checks before making changes.",
      "`openmapx update apply` reports extension compatibility before it starts.",
      `Apply it: openmapx update apply --release-id candidate --digest ${digest}`,
    ]);
  });

  it("does not offer an update without a running release to update", async () => {
    const f = await fixture(undefined, { pinned: false });
    const read = vi.fn(fingerprint(HEAD));
    const { result, printed, digest } = await check(f, read);
    expect(result.refusal).toBeNull();
    expect(printed).toEqual([
      "Checked release: candidate",
      `Manifest digest: ${digest}`,
      "The configuration pins no release. Finish the initial installation before using update apply.",
    ]);
    expect(read).not.toHaveBeenCalled();
    expect(services.readAppliedRelease(f.infraDir)).toBeNull();
  });

  it("offers nothing to apply when the check finds the running release", async () => {
    const f = await fixture();
    Object.assign(f.candidate, manifest("running"));
    const read = vi.fn(fingerprint(HEAD));
    const { result, printed } = await check(f, read);
    expect(result.releaseId).toBe("running");
    expect(printed.at(-1)).toBe("This release is already running.");
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["newer", "same", "older"])(
    "gives recovery priority when update records are unreadable and the candidate is %s",
    async (relation) => {
      const f = await fixture();
      if (relation === "same") Object.assign(f.candidate, manifest("running"));
      else f.candidate.sourceSequence = relation === "newer" ? 1001 : 999;
      const directory = services.releaseUpdateDirectory(
        f.infraDir,
        "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b",
      );
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "update.json"), "{");
      const { printed } = await check(f);
      expect(printed.at(-1)).toMatch(
        /^openmapx update apply is refused: the release update records cannot be read .* Run openmapx update status/,
      );
      expect(printed.join("\n")).not.toContain("Apply it:");
    },
  );

  it("names only update revert while a revert of the open update was interrupted", async () => {
    const f = await fixture();
    f.candidate.sourceSequence = 1001;
    const updateId = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
    const attemptId = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";
    const record = (name: string, value: unknown) =>
      services.writeReleaseRecordAtomically(
        join(services.releaseUpdateDirectory(f.infraDir, updateId), name),
        value,
      );
    record("update.json", {
      version: 1,
      updateId,
      from: {
        releaseId: "running",
        manifestDigest: `sha256:${"2".repeat(64)}`,
        ociDigest: null,
        revisionId: String(f.before),
      },
      to: candidateOf(releaseWith({}, "v1.0.2")),
      backupId: "pre-update-0193",
      createdAt: new Date().toISOString(),
    } satisfies ReleaseUpdateRecord);
    record("attempt-1.json", {
      version: 1,
      updateId,
      attemptId,
      mode: "revert",
      leaseId: "5f0c2e7b-3a8d-4e1f-9b6c-2d7a8e9f0a1b",
      deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
      launchedBy: "host-cli",
      launcherContainerId: null,
    });
    record("progress.json", {
      version: 1,
      updateId,
      attemptId,
      outcome: null,
      phase: "revert-restored",
      fingerprintBefore: null,
      committedRevisionId: null,
      failedService: null,
      message: null,
      services: [],
      updatedAt: new Date().toISOString(),
    });
    const { printed } = await check(f);
    expect(printed.at(-1)).toBe(
      `openmapx update apply is refused: update ${updateId} to v1.0.2 is open and its revert was interrupted. Run openmapx update status, then continue the return to running with openmapx update revert.`,
    );
    expect(printed.join("\n")).not.toContain("update finish");
  });

  it("refuses a disabled channel before any registry call", async () => {
    const f = await fixture();
    vi.stubEnv("OPENMAPX_RELEASE", "local");
    await expect(check(f)).rejects.toThrow(/disabled/);
    expect(f.docker).not.toHaveBeenCalled();
  });

  it("runs from the command without session options or the API", async () => {
    const f = await fixture();
    f.candidate.sourceSequence = 1001;
    // The database read goes through Docker Compose, which this fixture does not answer.
    commandDocker = f.docker;
    vi.stubEnv("OPENMAPX_ROOT_DIR", f.root);
    const api = vi.fn(async () => {
      throw Error("The administrative API was called");
    });
    vi.stubGlobal("fetch", api);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = new Command().exitOverride();
    registerUpdateCommands(program);
    process.exitCode = undefined;
    await program.parseAsync(["update", "check"], { from: "user" });
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("Checked release: candidate");
    expect(output).toContain("The database could not be read");
    expect(output).toContain("Apply it: openmapx update apply --release-id candidate");
    expect(api).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
    expectPinsUnchanged(f);
  });

  it("no longer accepts session options", async () => {
    const program = new Command().exitOverride().configureOutput({ writeErr() {} });
    registerUpdateCommands(program);
    await expect(
      program.parseAsync(["update", "check", "--session-file", "session"], { from: "user" }),
    ).rejects.toThrow(/unknown option/i);
  });
});
