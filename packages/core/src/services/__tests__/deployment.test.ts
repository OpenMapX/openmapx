import { describe, expect, it } from "vitest";
import { composeEnvironment } from "../deployment";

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
