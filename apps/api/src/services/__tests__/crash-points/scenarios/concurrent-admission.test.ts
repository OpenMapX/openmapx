import { expect } from "vitest";
import { crashScenario } from "../scenario";

// Two operators apply the same update at once; exactly one proceeds.
crashScenario({
  title: "concurrent host update applies",
  name: "lets one apply take the host lease and refuses the other as busy before any record or backup, then admits the next",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    await host.checkUpdate();
    // The winner parks on its pre-update backup's dump, which runs under its lease.
    const dump = host.blockDocker({ command: "any", caller: "operator", contains: "pg_dump" });
    const winner = await host.startApply({ backup: true });
    await dump.entered;
    const [lease] = host.hostReleaseLeases();
    expect(lease).toMatchObject({ ownerKind: "release.apply", state: "held" });
    const backupsBefore = host.backupNames();
    const directoriesBefore = host.updateDirectories();

    const loser = await host.applyUpdate({ backup: true });
    expect(loser.code, `${loser.stdout}\n${loser.stderr}`).not.toBe(0);
    expect(`${loser.stdout}\n${loser.stderr}`).toMatch(/release\.apply/);
    // The loser recorded nothing, took no backup and left the winner's lease alone.
    expect(loser.updateId).toBeNull();
    expect(host.updateDirectories()).toEqual(directoriesBefore);
    expect(host.backupNames()).toEqual(backupsBefore);
    expect(host.hostReleaseLeases().map((held) => held.leaseId)).toEqual([lease?.leaseId]);

    // The winner's dump fails: it ends before its records, and its lease goes.
    dump.fail("pg_dump: error: connection to server was lost");
    const failed = await winner.done;
    expect(failed.code, `${failed.stdout}\n${failed.stderr}`).toBe(1);
    expect(`${failed.stdout}\n${failed.stderr}`).toContain(
      "The pre-update backup failed, so the update did not start",
    );
    expect(host.update()).toBeNull();
    expect(host.hostReleaseLeases()).toEqual([]);

    // The next apply is admitted: it takes a lease of its own and reaches its backup.
    const again = host.blockDocker({ command: "any", caller: "operator", contains: "pg_dump" });
    const retry = await host.startApply({ backup: true });
    await again.entered;
    const [retried] = host.hostReleaseLeases();
    expect(retried).toMatchObject({ ownerKind: "release.apply", state: "held" });
    expect(retried?.leaseId).not.toBe(lease?.leaseId);
    again.fail("pg_dump: error: connection to server was lost");
    expect((await retry.done).code).toBe(1);
    expect(host.hostReleaseLeases()).toEqual([]);
  },
});
