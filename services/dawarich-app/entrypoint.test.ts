import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const wrapperPath = join(__dirname, "scripts", "openmapx-entrypoint.sh");
const secretNames = ["DATABASE_PASSWORD", "SECRET_KEY_BASE", "OIDC_CLIENT_SECRET"];
let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "openmapx-dawarich-app-entrypoint-"));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/** Puts a recording `psql` and a `pg_isready` that succeeds on its second call on the PATH. */
function databaseClients(psqlExit: number) {
  const bin = join(sandbox, "bin");
  mkdirSync(bin);
  const script = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  script("pg_isready", `[ -e "${sandbox}/asked" ] || { : >"${sandbox}/asked"; exit 2; }`);
  script("sleep", ":");
  script(
    "psql",
    `printf '%s\\n' "$*" >"${sandbox}/psql-args"
printf '%s' "$PGPASSWORD" >"${sandbox}/psql-password"
cat >"${sandbox}/psql-sql"
exit ${psqlExit}`,
  );
  return bin;
}

function runHarness(
  secrets: Partial<Record<(typeof secretNames)[number], string>>,
  { psqlExit = 0 }: { psqlExit?: number } = {},
) {
  const bin = databaseClients(psqlExit);
  const secretDir = join(sandbox, "secrets");
  mkdirSync(secretDir);
  for (const [name, value] of Object.entries(secrets)) {
    if (value !== undefined) writeFileSync(join(secretDir, name), value, { mode: 0o400 });
  }

  const stockEntrypoint = join(sandbox, "stock-entrypoint.sh");
  writeFileSync(
    stockEntrypoint,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion in the synthetic script
    '#!/bin/sh\nprintf "loaded:%s:%s:%s args:%s\\n" "${#DATABASE_PASSWORD}" "${#SECRET_KEY_BASE}" "${#OIDC_CLIENT_SECRET}" "$*"\n',
    { mode: 0o700 },
  );

  const source = readFileSync(wrapperPath, "utf-8")
    .replaceAll("/run/secrets", secretDir)
    .replace("/usr/local/bin/web-entrypoint.sh", stockEntrypoint);
  const harness = join(sandbox, "openmapx-entrypoint.sh");
  writeFileSync(harness, source, { mode: 0o700 });
  chmodSync(harness, 0o700);
  return spawnSync("/bin/sh", [harness, "bin/rails", "server"], {
    encoding: "utf-8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      DATABASE_HOST: "openmapx-dawarich-postgis",
      DATABASE_PORT: "5432",
      DATABASE_USERNAME: "postgres",
      DATABASE_NAME: "dawarich_production",
    },
  });
}

const allSecrets = {
  DATABASE_PASSWORD: "db-secret-123",
  SECRET_KEY_BASE: "rails-secret-456",
  OIDC_CLIENT_SECRET: "oidc-secret-789",
};

describe("Dawarich app secret-file entrypoint", () => {
  it("loads only the three declared secrets and execs the stock web entrypoint with original args", () => {
    const result = runHarness(allSecrets);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("loaded:13:16:15 args:bin/rails server\n");
    expect(result.stdout + result.stderr).not.toContain("db-secret-123");
    expect(result.stdout + result.stderr).not.toContain("rails-secret-456");
    expect(result.stdout + result.stderr).not.toContain("oidc-secret-789");
  });

  it("updates PostGIS before starting without dropping extensions", () => {
    const result = runHarness(allSecrets);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("Waiting for the Dawarich database\n");
    const args = readFileSync(join(sandbox, "psql-args"), "utf-8");
    expect(args).toContain("-h openmapx-dawarich-postgis -p 5432 -U postgres");
    expect(args).toContain("-d dawarich_production");
    expect(args).not.toContain("db-secret-123");
    expect(readFileSync(join(sandbox, "psql-password"), "utf-8")).toBe("db-secret-123");
    const sql = readFileSync(join(sandbox, "psql-sql"), "utf-8");
    expect(sql).not.toMatch(/DROP\s+EXTENSION/i);
    expect(sql).toContain("ALTER EXTENSION %I UPDATE");
    expect(sql).toContain("e.extname IN ('postgis', 'postgis_topology')");
  });

  it("starts Dawarich and reports it when the extensions cannot be updated", () => {
    const result = runHarness(allSecrets, { psqlExit: 3 });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("loaded:13:16:15 args:bin/rails server\n");
    expect(result.stderr).toContain("Could not update the PostGIS extensions");
  });

  it("fails closed on an empty secret without revealing its value", () => {
    const result = runHarness({
      DATABASE_PASSWORD: "db-secret-123",
      SECRET_KEY_BASE: "",
      OIDC_CLIENT_SECRET: "oidc-secret-789",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("SECRET_KEY_BASE");
    expect(result.stdout + result.stderr).not.toContain("db-secret-123");
    expect(result.stdout + result.stderr).not.toContain("oidc-secret-789");
  });

  it("has valid POSIX shell syntax and a narrow static security boundary", () => {
    const syntax = spawnSync("/bin/sh", ["-n", wrapperPath], { encoding: "utf-8" });
    expect(syntax.status).toBe(0);

    const source = readFileSync(wrapperPath, "utf-8");
    expect([...source.matchAll(/^load_secret ([A-Z_]+)$/gm)].map((match) => match[1])).toEqual(
      secretNames,
    );
    expect(source).toContain('exec /usr/local/bin/web-entrypoint.sh "$@"');
    expect(source).not.toMatch(/\beval\b/);
    expect(source).not.toMatch(/set\s+-[^\n]*x/);
    expect(source).not.toContain("echo");
  });
});
