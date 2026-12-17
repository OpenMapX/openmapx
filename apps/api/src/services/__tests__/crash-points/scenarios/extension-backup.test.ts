import { expect } from "vitest";
import { crashScenario } from "../scenario";

crashScenario({
  title: "extension update killed at backup intent and integration rename",
  name: "retains the lease and restores the previous decision exactly once after operator resolution",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 180000,
  run: async (host) => {
    for (const step of ["prepare", "publish"] as const) {
      const since = host.mark();
      const killed = await host.extensionInterruption(step);
      expect(killed.code, killed.stderr).toBe(137);
      const parent = host.extensionRecord();
      expect(parent?.pending?.phase).toBe("prepared");
      if (step === "prepare") {
        expect(parent?.pending?.backup).toMatchObject({ complete: false, services: ["traefik"] });
        expect(parent?.pending?.runningBefore).toContain("traefik");
        // Model the archive writer stopping its target after recording intent.
        await host.stopService("traefik");
        expect(host.serviceContainer("traefik")?.status).toBe("exited");
      }
      const held = host.heldLeases().find((lease) => lease.ownerKind === "extension.update");
      if (!held) throw Error("The killed writer lost its lease");
      const resolved = await host.cli([
        "control",
        "resolve",
        "--op",
        held.operationKey,
        "--as",
        "failed",
      ]);
      expect(resolved.code, resolved.stderr).toBe(0);
      // The fixture died on the host. A launcher in another PID namespace
      // cannot prove that host PID is gone. Resolve the separate store lock too.
      const cleared = await host.cli(["control", "clear", "--lock", "backups"]);
      expect(cleared.code, cleared.stderr).toBe(0);
      for (let i = 0; i < 2; i++) {
        const recovered = await host.operator(["ext", "recover", "test-interruption"]);
        if (i === 0) {
          expect(recovered.code).not.toBe(0);
          expect(recovered.stderr + recovered.stdout).toContain("run the change again");
        } else expect(recovered.code, recovered.stderr).toBe(0);
        const verified = await host.extensionInterruption("verify");
        expect(verified.code, verified.stderr).toBe(0);
        expect(verified.stdout).toContain("Restored 1.0.0");
        expect(host.extensionRecord()?.next).toEqual(parent?.previous);
        expect(host.serviceContainer("traefik")?.status).toBe("running");
        expect(
          host.dockerCalls({ command: "compose start", service: "traefik", since }),
        ).toHaveLength(step === "prepare" ? 1 : 0);
      }
      expect(host.heldLeases().filter((lease) => lease.ownerKind.startsWith("extension."))).toEqual(
        [],
      );
    }
  },
});
