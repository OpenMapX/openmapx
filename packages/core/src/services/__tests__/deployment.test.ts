import { describe, expect, it } from "vitest";
import { composeEnvironment, planComposeArgs } from "../deployment";

describe("planComposeArgs", () => {
  const infraDir = "/srv/openmapx/infra/docker";

  it("gives a plan render the project arguments of a committed generation", () => {
    expect(planComposeArgs(infraDir, "/tmp/plan/docker-compose.generated.yml")).toEqual([
      "compose",
      "--project-name",
      "openmapx",
      "--project-directory",
      `${infraDir}/state/ops-agent/configuration/.plan-base`,
      "--env-file",
      `${infraDir}/.env`,
      "-f",
      "/tmp/plan/docker-compose.generated.yml",
    ]);
  });

  it("addresses the same compose contents in two places with the same arguments apart from -f", () => {
    const current = planComposeArgs(
      infraDir,
      `${infraDir}/state/ops-agent/configuration/generations/cfg1_${"a".repeat(43)}/docker-compose.generated.yml`,
    );
    const candidate = planComposeArgs(
      infraDir,
      "/tmp/openmapx-plan-x/docker-compose.generated.yml",
    );
    const withoutFile = (args: string[]) => args.slice(0, args.indexOf("-f"));
    expect(withoutFile(current)).toEqual(withoutFile(candidate));
    expect(current.at(-1)).not.toBe(candidate.at(-1));
  });
});

describe("composeEnvironment", () => {
  it("keeps only the four variables Compose needs from the caller", () => {
    expect(
      composeEnvironment({
        PATH: "/bin",
        HOME: "/h",
        DOCKER_HOST: "unix:///x",
        DOMAIN: "evil.example",
        UID: "0",
      }),
    ).toEqual({
      PATH: "/bin",
      HOME: "/h",
      DOCKER_HOST: "unix:///x",
    });
  });

  it("includes DOCKER_CONFIG when set and preserves optional allowlisted names", () => {
    expect(
      composeEnvironment(
        {
          PATH: "/usr/bin",
          HOME: "/home/openmapx",
          DOCKER_CONFIG: "/tmp/docker",
          DOCKER_HOST: "unix:///var/run/docker.sock",
          OPENMAPX_CRASH_DOCKER_ENGINE: "http://127.0.0.1:4242/",
          OPENMAPX_CRASH_ROLE: "agent",
          POSTGRES_PASSWORD: "secret",
        },
        ["OPENMAPX_CRASH_DOCKER_ENGINE", "OPENMAPX_CRASH_ROLE"],
      ),
    ).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/openmapx",
      DOCKER_CONFIG: "/tmp/docker",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      OPENMAPX_CRASH_DOCKER_ENGINE: "http://127.0.0.1:4242/",
      OPENMAPX_CRASH_ROLE: "agent",
    });
  });

  it("omits unset variables instead of producing undefined entries", () => {
    const result = composeEnvironment({ PATH: "/bin", HOME: undefined }, ["MISSING_EXTRA"]);
    expect(result).toEqual({ PATH: "/bin" });
    expect("HOME" in result).toBe(false);
    expect("DOCKER_CONFIG" in result).toBe(false);
    expect("DOCKER_HOST" in result).toBe(false);
    expect("MISSING_EXTRA" in result).toBe(false);
  });
});
