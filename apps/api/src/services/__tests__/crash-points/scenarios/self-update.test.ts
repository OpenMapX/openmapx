import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The reference run every failure scenario is compared with: an operator
// updates from the host with the API stopped, through the installed launcher.
crashScenario({
  title: "a host update with the API stopped",
  name: "applies the checked release from the launcher in the candidate's image, recreates the agent last and releases every service",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    await host.stopService("api");
    const operatorStart = host.mark();
    const checked = await host.checkUpdate();
    expect(checked.releaseId).toBe(host.release.next);
    const start = host.mark();
    const applied = await host.applyUpdate({ backup: true });
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(0);
    expect(applied.outcome).toBe("committed");
    expect(applied.stdout).toContain(`Running the update in release ${host.release.next}.`);

    // Release N's launcher ran the CLI again in N+1's image, naming N+1's release.
    const launches = host.operatorLaunches(start);
    expect(launches.map(({ caller, image }) => ({ caller, image }))).toEqual([
      { caller: "host-cli", image: host.releaseImageReference("current", "ops-agent") },
      { caller: "launcher", image: host.releaseImageReference("next", "ops-agent") },
    ]);
    expect(launches[1]?.release).toBe(`sha256:${checked.digest}`);
    // Both levels ran for this one command, each in its own container, as the
    // instance's owner with the group of the host's Docker socket added.
    const [outer, candidate] = launches;
    expect(outer?.commandId).toMatch(/^operator-\d{3}$/);
    expect(candidate?.commandId).toBe(outer?.commandId);
    expect(outer?.containerId).toMatch(/^[a-f0-9]{64}$/);
    expect(candidate?.containerId).toMatch(/^[a-f0-9]{64}$/);
    expect(candidate?.containerId).not.toBe(outer?.containerId);
    const identity = host.launcherIdentity();
    expect(outer?.identity).toEqual(identity);
    expect(candidate?.identity).toEqual(identity);

    const update = host.update();
    expect(update).toMatchObject({ open: false, outcome: "committed" });
    expect(update?.updateId).toBe(applied.updateId);
    expect(update?.attempts).toEqual([
      expect.objectContaining({ mode: "apply", launchedBy: "host-cli" }),
    ]);
    // The attempt names the candidate's launcher container, which is gone.
    expect(update?.attempts[0]?.launcherContainerId).toBe(candidate?.containerId);
    expect(host.updateRecord()).toMatchObject({
      apiJobId: null,
      maintenanceId: null,
      backupId: `pre-update-${applied.updateId}`,
      to: {
        releaseId: host.release.next,
        manifestDigest: `sha256:${checked.digest}`,
        helperImageId: host.releaseImageId("next", "ops-agent"),
      },
    });
    expect(host.backupNames()).toContain(`pre-update-${applied.updateId}`);

    // No helper container: the candidate's helper ran in the operator's process.
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "launcher", since: start })
      .map((call) => call.args.at(-1));
    expect(recreated).toContain("api");
    expect(recreated.at(-1)).toBe("ops-agent");
    expect(new Set(recreated).size).toBe(recreated.length);
    const images = host.runningImages();
    expect(images.api).toBe(host.releaseImageId("next", "api"));
    expect(images["data-manager"]).toBe(host.releaseImageId("next", "data-manager"));
    expect(images["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));

    // The host lease is released and the operator's audit holds the start and the end.
    expect(host.hostReleaseLeases()).toEqual([]);
    const audit = host
      .controlAudit()
      .filter(
        (entry) =>
          entry.updateId === applied.updateId &&
          (entry.action === "update.apply" || entry.action === "update.apply.ended"),
      )
      .map(({ action, outcome }) => ({ action, outcome }));
    expect(audit).toEqual([
      { action: "update.apply", outcome: undefined },
      { action: "update.apply.ended", outcome: "committed" },
    ]);

    // The installation is usable afterwards: the API answers and data jobs are admitted again.
    await host.waitUntil(() => host.answers("api"), 180_000, "release N+1's API to answer");
    const ended = Date.now();
    await host.waitUntil(
      async () => (await host.submitDataJob()).status === 200,
      180_000,
      "the data-manager to admit a data job",
    );
    process.stderr.write(
      `[crash-points] data admission reopened ${Date.now() - ended} ms after the API answered\n`,
    );
    // Every Docker command the check and the update sent is one the engine models.
    expect(
      host
        .dockerCalls({ caller: "operator", since: operatorStart })
        .filter((call) => call.unsupported)
        .map((call) => call.args.join(" ")),
    ).toEqual([]);
  },
});
