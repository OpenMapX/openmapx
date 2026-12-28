import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { describe, expect, it, vi } from "vitest";
import {
  buildProbeArgs,
  composeNetworkName,
  DEEP_PROBES,
  deploymentStateErrors,
  deploymentUserProblems,
  dockerComposeAfterDeploymentSecretCheck,
  envFilePermissionWarning,
  PROBE_IMAGE,
  probeFailureDetail,
} from "../src/commands/check";
import { type PsLine, serviceRows } from "../src/lib/check-facts";

describe("check deployment-secret preflight", () => {
  it("rejects before invoking Docker", async () => {
    const docker = vi.fn();

    await expect(
      dockerComposeAfterDeploymentSecretCheck(["ps"], {
        env: {
          POSTGRES_PASSWORD: "change-me",
          BETTER_AUTH_SECRET: "a".repeat(32),
        },
        dockerCompose: docker,
      }),
    ).rejects.toThrow(/known-placeholder/);
    expect(docker).not.toHaveBeenCalled();
  });

  it("continues to Docker for a valid fake deployment value", async () => {
    const result = { stdout: "", stderr: "", exitCode: 0 };
    const docker = vi.fn().mockResolvedValue(result);

    await expect(
      dockerComposeAfterDeploymentSecretCheck(["ps"], {
        env: {
          POSTGRES_PASSWORD: "x".repeat(24),
          POSTGRES_USER: "postgres",
          BETTER_AUTH_SECRET: "a".repeat(32),
        },
        dockerCompose: docker,
      }),
    ).resolves.toEqual(result);
    expect(docker).toHaveBeenCalledOnce();
  });

  it.each(["BETTER_AUTH_SECRET"] as const)(
    "rejects a weak %s before invoking Docker",
    async (name) => {
      const docker = vi.fn();
      const env: Record<string, string> = {
        POSTGRES_PASSWORD: "x".repeat(24),
        BETTER_AUTH_SECRET: "a".repeat(32),
      };
      env[name] = "short";

      await expect(
        dockerComposeAfterDeploymentSecretCheck(["ps"], { env, dockerCompose: docker }),
      ).rejects.toThrow(new RegExp(`${name}.*too-short`));
      expect(docker).not.toHaveBeenCalled();
    },
  );
});

describe("buildProbeArgs", () => {
  it("builds args for a standalone `docker run` curl container on the compose network", () => {
    const args = buildProbeArgs("openmapx_openmapx", "http://valhalla:8002/status");

    // `--network` is rejected by `docker compose run` (cobra: "unknown flag:
    // --network"), so the probe must run via plain `docker run`, which accepts
    // it. The network name is passed straight through.
    const netIdx = args.indexOf("--network");
    expect(netIdx).toBeGreaterThanOrEqual(0);
    expect(args[netIdx + 1]).toBe("openmapx_openmapx");
  });

  it("uses a real, pinned curl image", () => {
    const args = buildProbeArgs("openmapx_openmapx", "http://api:3001/health");
    // The old `alpine/wget:1.27.0` image does not exist on Docker Hub.
    expect(PROBE_IMAGE).toMatch(/^curlimages\/curl:\d+\.\d+\.\d+$/);
    expect(args).toContain(PROBE_IMAGE);
  });

  it("does not pass docker-compose-only flags to `docker run`", () => {
    const args = buildProbeArgs("openmapx_openmapx", "http://api:3001/health");
    // `--no-deps` is a `docker compose run` flag; `docker run` errors on it.
    expect(args).not.toContain("--no-deps");
  });

  it("auto-removes the container and targets the probe url last", () => {
    const url = "http://photon:2322/api?q=test";
    const args = buildProbeArgs("openmapx_openmapx", url);
    expect(args).toContain("--rm");
    expect(args[args.length - 1]).toBe(url);
  });
});

describe("composeNetworkName", () => {
  it("uses the explicit network name from this checkout's compose config", () => {
    expect(
      composeNetworkName(
        JSON.stringify({
          name: "openmapx",
          networks: { openmapx: { name: "production_openmapx" } },
        }),
      ),
    ).toBe("production_openmapx");
  });

  it("falls back to the project-derived network name", () => {
    expect(composeNetworkName(JSON.stringify({ name: "openmapx", networks: {} }))).toBe(
      "openmapx_openmapx",
    );
    expect(composeNetworkName("not json")).toBeNull();
  });
});

describe("probeFailureDetail", () => {
  it("keeps the actionable Docker error instead of the generic help footer", () => {
    expect(
      probeFailureDetail(
        "docker: Error response from daemon: network deploy_openmapx not found.\n\nRun 'docker run --help' for more information",
        125,
      ),
    ).toBe("docker: Error response from daemon: network deploy_openmapx not found.");
  });

  it("falls back to the exit code when stderr is empty", () => {
    expect(probeFailureDetail("", 125)).toBe("exit 125");
  });
});

describe("envFilePermissionWarning", () => {
  it("warns when the env file is readable beyond its owner", () => {
    expect(envFilePermissionWarning("infra/docker/.env", 0o644)).toContain("chmod 600");
  });

  it("accepts owner-only read/write permissions", () => {
    expect(envFilePermissionWarning("infra/docker/.env", 0o600)).toBeNull();
    expect(envFilePermissionWarning("infra/docker/.env", 0o400)).toBeNull();
  });

  it("warns for group-readable permissions", () => {
    expect(envFilePermissionWarning("infra/docker/.env", 0o660)).toContain("mode 0660");
  });

  it("ignores an absent env file", () => {
    expect(envFilePermissionWarning("infra/docker/.env", null)).toBeNull();
  });
});

describe("DEEP_PROBES", () => {
  it("checks the regol status text on the internal port", () => {
    expect(DEEP_PROBES["regol-server"]).toEqual({
      port: 8080,
      path: "/api/status",
      expect: "slots available",
    });
  });

  it("bounds the overpass query with an explicit timeout", () => {
    // A timeout-less Overpass query reaped under load can orphan its
    // query-hash-keyed shm segment, after which that exact string returns
    // `duplicate_query` forever (`%5Btimeout%3A` is the URL-encoded `[timeout:`).
    const overpass = DEEP_PROBES.overpass;
    expect(overpass).not.toBeNull();
    expect(overpass?.path).toContain("%5Btimeout%3A");
    expect(overpass?.expect).toBe("elements");
  });

  it("names only built-in services, so no probe is skipped as an unknown service", () => {
    for (const id of Object.keys(DEEP_PROBES))
      expect(services.RELEASE_BUILT_IN_SERVICE_IDS).toContain(id);
  });
});

describe("deploymentStateErrors", () => {
  it("reports an unsafe .env", () => {
    const infraDir = mkdtempSync(join(tmpdir(), "openmapx-check-state-"));
    try {
      expect(deploymentStateErrors(infraDir)).toEqual([]);
      writeFileSync(join(infraDir, ".env"), "DOMAIN=example.test\n", { mode: 0o600 });
      chmodSync(join(infraDir, ".env"), 0o664);
      const errors = deploymentStateErrors(infraDir);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("no group or other write");
    } finally {
      rmSync(infraDir, { recursive: true, force: true });
    }
  });
});

describe("deploymentUserProblems", () => {
  function deployment(env: string | null) {
    const root = mkdtempSync(join(tmpdir(), "openmapx-check-user-"));
    const infraDir = join(root, "infra", "docker");
    mkdirSync(infraDir, { recursive: true });
    mkdirSync(join(root, "services"));
    if (env !== null) writeFileSync(join(infraDir, ".env"), env, { mode: 0o600 });
    return { root, infraDir, owner: statSync(root) };
  }

  it("without the checkout compares no owner, and points a missing UID/GID to the host render", () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-check-user-"));
    const infraDir = join(root, "infra", "docker");
    mkdirSync(infraDir, { recursive: true });
    try {
      const owner = statSync(root);
      writeFileSync(join(infraDir, ".env"), "DOMAIN=x\n", { mode: 0o600 });
      expect(
        deploymentUserProblems({
          infraDir,
          processUid: owner.uid,
          composeServices: {},
          runningUsers: new Map(),
        }),
      ).toEqual([
        "infra/docker/.env sets no UID: run `openmapx compose render` on the host, as the instance directory's owner, which writes UID and GID from that owner.",
      ]);
      // A UID other than the owner of the directory Docker made in the
      // checkout's place is no problem.
      writeFileSync(join(infraDir, ".env"), `UID=${owner.uid + 1}\nGID=${owner.gid}\n`, {
        mode: 0o600,
      });
      expect(
        deploymentUserProblems({
          infraDir,
          processUid: owner.uid + 1,
          composeServices: {},
          runningUsers: new Map(),
        }),
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says the next render writes a missing UID/GID from the checkout's owner", () => {
    const { root, infraDir, owner } = deployment("DOMAIN=x\n");
    try {
      expect(
        deploymentUserProblems({
          infraDir,
          processUid: owner.uid,
          composeServices: {},
          runningUsers: new Map(),
        }),
      ).toEqual([
        expect.stringContaining(
          `from the instance directory's owner (uid ${owner.uid}, gid ${owner.gid}). Run \`openmapx compose render\`.`,
        ),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports .env, the checkout, this process and containers that disagree", () => {
    const { root, infraDir, owner } = deployment("UID=4321\nGID=4321\n");
    try {
      const problems = deploymentUserProblems({
        infraDir,
        processUid: owner.uid,
        composeServices: {
          api: { user: "4321:4321" },
          "data-manager": { user: "4321:4321" },
          postgis: {},
        },
        runningUsers: new Map([
          ["api", ""],
          ["data-manager", "4321:4321"],
          ["postgis", ""],
        ]),
      });
      expect(problems).toEqual([
        expect.stringContaining(
          `UID in infra/docker/.env is 4321, but the instance directory belongs to uid ${owner.uid}`,
        ),
        expect.stringContaining(
          `This check runs as uid ${owner.uid}, not as the deployment's user (UID=4321)`,
        ),
        expect.stringContaining('api runs as its image\'s default user, not "4321:4321"'),
      ]);
      // postgis runs as its image's own user, which is not compared.
      expect(problems.join("\n")).not.toContain("postgis");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is quiet when everything is the deployment's user", () => {
    const { root, infraDir, owner: checkoutOwner } = deployment("");
    try {
      writeFileSync(
        join(infraDir, ".env"),
        `UID=${checkoutOwner.uid}\nGID=${checkoutOwner.gid}\n`,
        { mode: 0o600 },
      );
      const user = `${checkoutOwner.uid}:${checkoutOwner.gid}`;
      expect(
        deploymentUserProblems({
          infraDir,
          processUid: checkoutOwner.uid,
          composeServices: { api: { user } },
          runningUsers: new Map([["api", user]]),
        }),
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the rows the check judges", () => {
  // Compose prints a container's labels as one comma-separated string.
  const oneOff = "com.docker.compose.service=api,com.docker.compose.oneoff=True";
  const rows = (
    listed: PsLine[],
    selected: Parameters<typeof serviceRows>[1],
    leased: string[] = [],
  ) => serviceRows(listed, selected, new Set(leased));

  it("lists the selected services without a running container", () => {
    expect(
      rows(
        [
          { Service: "api", Name: "api-1", State: "running", Health: "healthy" },
          { Service: "web", Name: "web-1", State: "exited", ExitCode: 1 },
        ],
        { api: {}, web: { restart: "unless-stopped" }, postgis: {} },
      ),
    ).toEqual([
      { Service: "api", Name: "api-1", State: "running", Health: "healthy" },
      { Service: "web", Name: "web-1", State: "exited", ExitCode: 1 },
      { Service: "postgis", State: "not created" },
    ]);
  });

  it("does not take a one-off container for its service", () => {
    expect(
      rows([{ Service: "api", Name: "api-run-1", State: "running", Labels: oneOff }], { api: {} }),
    ).toEqual([{ Service: "api", State: "not created" }]);
  });

  it("keeps a running container of a deselected service and drops a stopped one", () => {
    expect(
      rows(
        [
          { Service: "photon", State: "running" },
          { Service: "osrm", State: "exited", ExitCode: 0 },
        ],
        {},
      ),
    ).toEqual([{ Service: "photon", State: "running" }]);
  });

  it("drops a stopped container left beside its service's running one", () => {
    expect(
      rows(
        [
          { Service: "api", Name: "old", State: "dead" },
          { Service: "api", Name: "new", State: "running" },
        ],
        { api: {} },
      ),
    ).toEqual([{ Service: "api", Name: "new", State: "running" }]);
  });

  it("says why a service may be stopped", () => {
    const reasons = rows(
      [
        { Service: "motis-staging", State: "exited", ExitCode: 0 },
        { Service: "redis", State: "exited", ExitCode: 0 },
        { Service: "import", State: "exited", ExitCode: 0 },
        { Service: "failed-import", State: "exited", ExitCode: 2 },
        { Service: "web", State: "exited", ExitCode: 0 },
      ],
      {
        "motis-staging": { restart: "unless-stopped" },
        redis: { restart: "unless-stopped" },
        import: { restart: "on-failure" },
        "failed-import": { restart: "no" },
        web: { restart: "unless-stopped" },
      },
      ["redis"],
    ).map((row) => [row.Service, row.stoppedReason]);
    expect(reasons).toEqual([
      ["motis-staging", "runs only when needed"],
      ["redis", "an operation holds it"],
      ["import", "finished"],
      ["failed-import", undefined],
      ["web", undefined],
    ]);
  });
});
