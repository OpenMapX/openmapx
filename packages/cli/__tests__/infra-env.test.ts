import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadInfraEnv } from "../src/lib/infra-env";

const names = ["OPENMAPX_TEST_SHELL_DIFFERS", "OPENMAPX_TEST_SHELL_SAME", "OPENMAPX_TEST_ENV_ONLY"];
let tmp: string;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-cli-infra-env-"));
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(tmp, "infra", "docker"), { recursive: true });
  mkdirSync(join(tmp, "services"));
  for (const name of names) delete process.env[name];
  stderr = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  stderr.mockRestore();
  for (const name of names) delete process.env[name];
  rmSync(tmp, { recursive: true, force: true });
});

const writeEnv = (contents: string) =>
  writeFileSync(join(tmp, "infra", "docker", ".env"), contents, { mode: 0o600 });

describe("loadInfraEnv", () => {
  it("warns once, without values, about each shell variable that differs from .env", () => {
    writeEnv(
      "OPENMAPX_TEST_SHELL_DIFFERS=from-env-file\nOPENMAPX_TEST_SHELL_SAME=same\nOPENMAPX_TEST_ENV_ONLY=env-only\n",
    );
    process.env.OPENMAPX_TEST_SHELL_DIFFERS = "from-shell";
    process.env.OPENMAPX_TEST_SHELL_SAME = "same";

    loadInfraEnv(tmp);

    expect(process.env.OPENMAPX_TEST_SHELL_DIFFERS).toBe("from-shell");
    expect(process.env.OPENMAPX_TEST_ENV_ONLY).toBe("env-only");
    expect(stderr).toHaveBeenCalledTimes(1);
    const message = String(stderr.mock.calls[0]?.[0]);
    expect(message).toContain("OPENMAPX_TEST_SHELL_DIFFERS");
    expect(message).toContain("infra/docker/.env");
    expect(message).toContain("Compose uses the .env value");
    expect(message).not.toContain("OPENMAPX_TEST_SHELL_SAME");
    expect(message).not.toContain("OPENMAPX_TEST_ENV_ONLY");
    expect(message).not.toContain("from-shell");
    expect(message).not.toContain("from-env-file");
  });

  it("does not claim the shell can override the host's backup keys or maximum age", () => {
    writeEnv(
      "BACKUP_RECIPIENTS=from-host\nRETENTION_BACKUP_DAYS=7\nOPENMAPX_TEST_SHELL_DIFFERS=from-file\n",
    );
    vi.stubEnv("BACKUP_RECIPIENTS", "from-shell");
    vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
    process.env.OPENMAPX_TEST_SHELL_DIFFERS = "overridden";
    loadInfraEnv(tmp);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]?.[0])).toContain("OPENMAPX_TEST_SHELL_DIFFERS");
    expect(String(stderr.mock.calls[0]?.[0])).not.toContain("BACKUP_RECIPIENTS");
    expect(String(stderr.mock.calls[0]?.[0])).not.toContain("RETENTION_BACKUP_DAYS");
  });

  it("stays quiet when the shell agrees with .env", () => {
    writeEnv("OPENMAPX_TEST_SHELL_SAME=same\nOPENMAPX_TEST_ENV_ONLY=env-only\n");
    process.env.OPENMAPX_TEST_SHELL_SAME = "same";

    loadInfraEnv(tmp);

    expect(process.env.OPENMAPX_TEST_ENV_ONLY).toBe("env-only");
    expect(stderr).not.toHaveBeenCalled();
  });
});
