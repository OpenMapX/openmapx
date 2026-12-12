import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beginControlEffect, verifyControlEffectSettlement } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  candidateAgentImageId,
  fromRevision,
  helperRevision,
} from "./__fixtures__/release-maintenance";
import {
  type RecoveryHost,
  type RecoveryKind,
  recoveryHost,
} from "./__fixtures__/release-recovery";
import {
  agentReleaseRootHeld,
  hostImagePuller,
  RELEASE_RECOVERY_PULL_TIMEOUT_MS,
  startReleaseRecovery,
} from "./release-recovery-runtime";

let host: RecoveryHost;
const logs: string[] = [];
const effects: string[] = [];
afterEach(() => {
  host?.close();
  logs.length = 0;
  effects.length = 0;
});

async function start(kind: RecoveryKind, updateId = host.updateId()) {
  const root = await host.admitRoot(kind);
  const result = await startReleaseRecovery(
    host.recovery,
    { kind, updateId },
    {
      execution: root.execution,
      lease: { leaseId: root.leaseId, serviceIds: host.file.plan.serviceIds },
      signal: AbortSignal.timeout(5000),
      emitLog: (_stream, message) => logs.push(message),
      beginEffect: async () => {
        effects.push(`begin:${services.listReleaseAttempts(host.infraDir, updateId).length}`);
      },
    },
  );
  return { ...result, root };
}
const finish = (updateId?: string) => start("release.finish", updateId);
const revert = (updateId?: string) => start("release.revert", updateId);
const runs = () => host.docker.calls.filter((call) => call[0] === "run");

describe("finishing and reverting an open update", () => {
  it("refuses a backup-free revert under the lease without consuming verification", async () => {
    host = await recoveryHost("unknown", { noBackup: true });
    host.helperExits({ outcome: "unknown", phase: "verifying" });
    const updateId = host.updateId();
    const attempts = services.listReleaseAttempts(host.infraDir, updateId);
    const progress = services.readReleaseProgress(host.infraDir, updateId);
    await expect(revert()).rejects.toMatchObject({ errorClass: "conflict" });
    expect(logs.join(" ")).toContain("openmapx update finish");
    expect(effects).toEqual([]);
    expect(services.listReleaseAttempts(host.infraDir, updateId)).toEqual(attempts);
    expect(services.readReleaseProgress(host.infraDir, updateId)).toEqual(progress);
  });

  it("refuses revert for an update that is not open", async () => {
    host = await recoveryHost("committed");
    await expect(revert()).rejects.toMatchObject({ errorClass: "conflict" });
    expect(runs()).toHaveLength(1);
    expect(effects).toEqual([]);
  });

  it("refuses an update other than the open one", async () => {
    host = await recoveryHost();
    await expect(finish(crypto.randomUUID())).rejects.toMatchObject({ errorClass: "conflict" });
    expect(services.listReleaseAttempts(host.infraDir, host.updateId())).toHaveLength(1);
  });

  it.each(["revert-engines", "revert-restore", "revert-restored", "soaking"])(
    "refuses finish before any effect after a revert reached %s",
    async (phase) => {
      host = await recoveryHost();
      host.writeAttempt({ mode: "revert" });
      if (phase === "soaking") host.writeAttempt({ mode: "resolve" });
      host.helperExits({ outcome: "unknown", phase });
      await expect(finish()).rejects.toMatchObject({ errorClass: "conflict" });
      expect(effects).toEqual([]);
      expect(services.readReleaseProgress(host.infraDir, host.updateId())?.phase).toBe(phase);
    },
  );

  it("refuses while a helper of the update runs", async () => {
    host = await recoveryHost();
    // The host CLI's attempt, whose helper still runs.
    const running = host.writeAttempt({ mode: "finish" });
    host.docker.containers.set(running.attemptId, { id: "c".repeat(64), state: "running" });
    await expect(revert()).rejects.toMatchObject({ errorClass: "busy" });
    expect(runs()).toHaveLength(1);
  });

  it("refuses as needing recovery when an update record cannot be read", async () => {
    host = await recoveryHost();
    const unreadable = services.releaseUpdateDirectory(host.infraDir, crypto.randomUUID());
    mkdirSync(unreadable, { mode: 0o700 });
    writeFileSync(join(unreadable, "update.json"), "{", { mode: 0o600 });
    await expect(revert()).rejects.toMatchObject({ errorClass: "recovery_required" });
    expect(runs()).toHaveLength(1);
  });

  it("pulls every missing G0 image, engines included, before launching the revert", async () => {
    host = await recoveryHost();
    const [apiG0Image, martinG0Image] = host.images[fromRevision] ?? [];
    host.docker.missingImages.add(martinG0Image as string);
    host.docker.missingImages.add(apiG0Image as string);
    await revert();
    expect(host.docker.pulls()).toEqual([apiG0Image, martinG0Image]);
    const lastPull = host.docker.calls.findLastIndex((call) => call[1] === "pull");
    const run = host.docker.calls.findLastIndex((call) => call[0] === "run");
    expect(lastPull).toBeLessThan(run);
    // For the host's platform, as the release's own pulls are.
    expect(host.docker.calls.filter((call) => call[1] === "pull")).toEqual([
      ["image", "pull", "--platform", "linux/amd64", apiG0Image],
      ["image", "pull", "--platform", "linux/amd64", martinG0Image],
    ]);
  });

  it("refuses the launch with a readable message when a pulled image is still not on the host", async () => {
    host = await recoveryHost();
    const [, martinG0Image] = host.images[fromRevision] ?? [];
    host.docker.missingImages.add(martinG0Image as string);
    host.recovery.pullImage = async () => {};
    await expect(revert()).rejects.toMatchObject({ errorClass: "runtime" });
    expect(logs.at(-1)).toBe(
      `The image ${martinG0Image} is not on the host after its pull, so the update was left as it is`,
    );
    expect(runs()).toHaveLength(1);
    expect(effects).toEqual([]);
  });

  it("gives each pull the whole pull bound, not a command's two minutes", async () => {
    const calls: { args: readonly string[]; timeout: number | undefined }[] = [];
    const pull = hostImagePuller(async (_file, args, options) => {
      calls.push({ args, timeout: (options as { timeout?: number }).timeout });
      return { stdout: "", stderr: "" };
    });
    await pull("postgis/postgis:17", "linux/arm64", AbortSignal.timeout(1000));
    expect(calls).toEqual([
      {
        args: ["image", "pull", "--platform", "linux/arm64", "postgis/postgis:17"],
        timeout: RELEASE_RECOVERY_PULL_TIMEOUT_MS,
      },
    ]);
    expect(RELEASE_RECOVERY_PULL_TIMEOUT_MS).toBe(30 * 60_000);
  });

  it("does not give a community recovery pull the host's Docker configuration", async () => {
    host = await recoveryHost();
    let config: string | undefined;
    const pull = hostImagePuller(async (_file, _args, options) => {
      config = options.env?.DOCKER_CONFIG;
      return { stdout: "", stderr: "" };
    }, host.infraDir);
    await pull("registry.test/demo:1", "linux/amd64", AbortSignal.timeout(1000), {
      image: "registry.test/demo:1",
      credentials: "anonymous",
      extensionId: "demo",
    });
    expect(config).toBe(`${host.infraDir}/state/ops-agent/registry-anonymous`);
  });

  it("refuses a missing image id without trying a registry pull or starting recovery", async () => {
    host = await recoveryHost();
    const image = `sha256:${"a".repeat(64)}`;
    host.images[fromRevision] = [image];
    host.docker.missingImages.add(image);
    await expect(revert()).rejects.toMatchObject({ errorClass: "runtime" });
    expect(host.docker.pulls()).toEqual([]);
    expect(logs.join("\n")).toContain("an image id cannot be pulled");
    expect(effects).toEqual([]);
  });

  it("pulls the committed generation's missing images before a finish", async () => {
    host = await recoveryHost();
    const [, martinG1Image] = host.images[helperRevision] ?? [];
    host.docker.missingImages.add(martinG1Image as string);
    await finish();
    expect(host.docker.pulls()).toEqual([martinG1Image]);
  });

  it("refuses the launch with a readable message when a pull fails", async () => {
    host = await recoveryHost();
    const [, martinG0Image] = host.images[fromRevision] ?? [];
    host.docker.missingImages.add(martinG0Image as string);
    host.docker.unpullable.add(martinG0Image as string);
    await expect(revert()).rejects.toMatchObject({ errorClass: "runtime" });
    expect(logs.at(-1)).toContain(`The image ${martinG0Image} could not be pulled`);
    expect(runs()).toHaveLength(1);
    expect(services.listReleaseAttempts(host.infraDir, host.updateId())).toHaveLength(1);
    expect(effects).toEqual([]);
  });

  it("launches the attempt from the candidate's image under a release-handoff step and returns its id", async () => {
    host = await recoveryHost();
    const update = services.readReleaseUpdate(host.infraDir, host.updateId());
    const { attemptId, root } = await finish();
    expect(runs().at(-1)).toContain(update.to.helperImageId);
    expect(update.to.helperImageId).toBe(candidateAgentImageId);
    expect(services.newestReleaseAttempt(host.infraDir, update.updateId)).toMatchObject({
      attemptId,
      mode: "finish",
      launchedBy: "ops-agent",
      leaseId: root.leaseId,
      leaseChild: attemptId,
    });
    expect(host.leases.readSync(root.leaseId)?.children.map((child) => child.phase)).toEqual([
      "release-handoff",
      "release-helper",
    ]);
    // The effect begins after every check, immediately before the attempt is written.
    expect(effects).toEqual(["begin:1"]);
  });

  it("keeps the operation's root held after the operation ends", async () => {
    host = await recoveryHost();
    const { root } = await finish();
    expect(host.leases.readSync(root.leaseId)?.state).toBe("held");
    expect(agentReleaseRootHeld({ list: () => host.leases.listSync() })).toBe(true);
  });

  it.each(["release.finish", "release.revert"] as const)(
    "keeps both generations protected when %s cannot start",
    async (kind) => {
      host = await recoveryHost();
      host.docker.failRun = true;
      const { attemptId } = await start(kind);
      expect(services.openReleaseUpdate(host.infraDir)?.reason).toBe("unknown");
      expect(services.releaseUpdateGenerations(host.infraDir)).toEqual([
        fromRevision,
        helperRevision,
      ]);
      expect(services.readReleaseProgress(host.infraDir, host.updateId())).toMatchObject({
        attemptId,
        outcome: "unknown",
        phase: "launcher",
      });
    },
  );

  it("counts only finish and revert roots as an agent-launched attempt", async () => {
    host = await recoveryHost();
    expect(agentReleaseRootHeld({ list: () => host.leases.listSync() })).toBe(false);
    expect(agentReleaseRootHeld({ list: () => [{ ownerKind: "release.revert" }] })).toBe(true);
    expect(
      agentReleaseRootHeld({ list: () => [{ ownerKind: "configurationMaintenance.prepare" }] }),
    ).toBe(false);
  });

  it("records a root whose attempt was never written only once its effect began, for its own update", async () => {
    host = await recoveryHost();
    const root = await host.admitRoot("release.revert");
    const unwritten = (updateId: string) =>
      host.recovery.settleRoot(root.execution, {
        kind: "release-attempt-not-written",
        updateId,
        leaseId: root.leaseId,
      });
    await beginControlEffect(root.authority);
    await expect(host.recovery.settleRoot(root.execution, { kind: "not-started" })).rejects.toThrow(
      "Started effects require containment evidence",
    );
    await expect(unwritten(crypto.randomUUID())).rejects.toThrow("writes no attempt");
    await unwritten(host.updateId());
    expect(await verifyControlEffectSettlement(host.installation, root.execution)).toMatchObject({
      outcome: "failed_without_effect",
      publication: "not_started",
    });
  });

  it("no longer counts a root whose attempt is concluded and that only awaits its data links", () => {
    const root = (...states: string[]) => ({
      list: () => [{ ownerKind: "release.finish", children: states.map((state) => ({ state })) }],
    });
    // Its operation runs, or ended before any attempt under it was written.
    expect(agentReleaseRootHeld(root())).toBe(true);
    expect(agentReleaseRootHeld(root("settled", "held"))).toBe(true);
    expect(agentReleaseRootHeld(root("settled", "settled"))).toBe(false);
    expect(agentReleaseRootHeld(root("settled", "settled", "held"))).toBe(true);
  });
});
