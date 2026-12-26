import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { scramSha256Verifier } from "../packages/core/src/services/extension-database-provisioning";
import { QUOTED_POSTGRESQL_KEYWORDS } from "../packages/extension-contracts/src/database-requests";
import {
  DATABASE_ROLE_NAME_PATTERN,
  DATABASE_SCHEMA_NAME_PATTERN,
  isReservedDatabaseName,
} from "../packages/extension-contracts/src/grants";
import {
  COMPONENT_ID_PATTERN,
  EXTENSION_SCHEMA_PATTERN,
} from "../packages/extension-contracts/src/identifiers";

const stub = `#!/usr/bin/env python3
import os, pathlib, signal, sys, time
root = pathlib.Path(os.environ["FIXTURE_ROOT"])
name = pathlib.Path(sys.argv[0]).name
def mark(name, value=""):
    (root / name).write_text(value)
def wait_for(name):
    while not (root / name).exists():
        time.sleep(0.005)
if name == "rm":
    (root / "synced").unlink(missing_ok=True)
elif name == "touch":
    mark("synced")
elif name == "docker-entrypoint.sh":
    stopping = False
    def stop(sig, frame):
        global stopping
        with (root / "signals").open("a") as output:
            output.write(str(sig) + "\\n")
        if not stopping:
            stopping = True
            mark("shutdown-started")
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    mark("child-ready")
    while not stopping and not (root / "exit-now").exists():
        time.sleep(0.005)
    if stopping:
        wait_for("finish-shutdown")
    mark("child-exited")
    sys.exit(int(os.environ["FIXTURE_EXIT"]))
elif name == "pg_isready":
    wait_for("child-ready")
    mark("readiness-started")
    sys.exit(0 if (root / "ready").exists() else 1)
elif name == "sleep":
    if (root / "retry-phase").exists():
        mark((root / "retry-phase").read_text() + "-retry-sleep")
        wait_for("finish-retry")
    else:
        mark("readiness-sleep")
    time.sleep(0.05)
elif name == "psql":
    sql = sys.argv[sys.argv.index("-c") + 1] if "-c" in sys.argv else sys.stdin.read()
    phase = "tile-sync" if "tiles.segment_flow" in sql else "role-sync" if "openmapx_api" in sql else "sync"
    mark(phase + "-sql", sql)
    if "-c" not in sys.argv:
        assert sql and "--single-transaction" in sys.argv
        assert os.environ.get("PGOPTIONS") == "-c log_statement=none -c search_path=pg_catalog,pg_temp"
    counter = root / (phase + "-attempts")
    attempts = int(counter.read_text()) + 1 if counter.exists() else 1
    mark(phase + "-attempts", str(attempts))
    mark(phase + "-started")
    if os.environ["FIXTURE_RETRY_PHASE"] == phase and attempts <= 2:
        mark("retry-phase", phase)
        sys.exit(1)
    wait_for("finish-" + phase)
    mark(phase + "-finished")
`;

function killProcessGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function fixture(
  exitCode: number,
  phase:
    | "ready"
    | "readiness"
    | "sync"
    | "role-sync"
    | "tile-sync"
    | "password-retry"
    | "tile-retry"
    | "retry-success",
  run: (fixture: {
    mark: (name: string) => void;
    wait: (name: string) => Promise<void>;
    signal: (signal: "SIGTERM" | "SIGINT") => void;
    finished: Promise<{ code: number | null; childExited: boolean; synced: boolean }>;
    has: (name: string) => boolean;
    signals: () => string[];
    read: (name: string) => string;
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "openmapx-postgis-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const name of ["rm", "touch", "pg_isready", "docker-entrypoint.sh", "psql", "sleep"]) {
    writeFileSync(join(bin, name), stub, { mode: 0o755 });
  }
  const mark = (name: string) => writeFileSync(join(root, name), "");
  const has = (name: string) => existsSync(join(root, name));
  if (phase !== "readiness") mark("ready");
  if (phase !== "sync") mark("finish-sync");
  if (phase !== "role-sync") mark("finish-role-sync");
  if (phase !== "tile-sync") mark("finish-tile-sync");
  if (phase !== "password-retry" && phase !== "tile-retry") mark("finish-retry");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("POSTGRES_") && !key.startsWith("MARTIN_") && !key.startsWith("OPENMAPX_"),
    ),
  );
  writeFileSync(join(root, "api-password"), "synthetic-api'password");
  writeFileSync(join(root, "data-manager-password"), "synthetic-data-manager'password");
  const child = spawn("bash", [resolve("services/postgis/scripts/sync-password.sh"), "fixture"], {
    detached: true,
    stdio: "ignore",
    env: {
      ...env,
      PATH: `${bin}:${process.env.PATH}`,
      FIXTURE_ROOT: root,
      FIXTURE_EXIT: String(exitCode),
      FIXTURE_RETRY_PHASE:
        phase === "password-retry" || phase === "retry-success"
          ? "sync"
          : phase === "tile-retry"
            ? "tile-sync"
            : "",
      POSTGRES_PASSWORD: "synthetic-test'password",
      MARTIN_DB_PASSWORD: "synthetic-tile'password",
      OPENMAPX_API_DB_PASSWORD_FILE: join(root, "api-password"),
      OPENMAPX_DATA_MANAGER_DB_PASSWORD_FILE: join(root, "data-manager-password"),
    },
  });
  const finished = new Promise<{ code: number | null; childExited: boolean; synced: boolean }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) =>
        resolve({ code, childExited: has("child-exited"), synced: has("synced") }),
      );
    },
  );
  const watchdog = setTimeout(() => {
    killProcessGroup(child.pid);
  }, 5_000);
  try {
    const wait = async (name: string) => {
      const deadline = Date.now() + 4_000;
      while (!has(name) && Date.now() < deadline) await delay(5);
      expect(has(name), `missing fixture marker ${name}`).toBe(true);
    };
    await wait("child-ready");
    await run({
      mark,
      wait,
      signal: (signal) => child.kill(signal),
      finished,
      has,
      read: (name) => readFileSync(join(root, name), "utf8"),
      signals: () =>
        has("signals") ? readFileSync(join(root, "signals"), "utf8").trim().split("\n") : [],
    });
  } finally {
    clearTimeout(watchdog);
    killProcessGroup(child.pid);
    await finished;
    rmSync(root, { recursive: true, force: true });
  }
}

describe("PostGIS entrypoint child ownership", () => {
  it.each([0, 23])("waits for delayed SIGTERM shutdown, preserving exit %i", async (code) => {
    await fixture(code, "ready", async (f) => {
      await f.wait("synced");
      // Let the sentinel command return so the signal interrupts the child wait.
      await delay(50);
      f.signal("SIGTERM");
      await f.wait("shutdown-started");
      expect(await Promise.race([f.finished, delay(100).then(() => "waiting")])).toBe("waiting");
      f.mark("finish-shutdown");
      expect(await f.finished).toEqual({ code, childExited: true, synced: true });
    });
  });

  it("forwards SIGINT during readiness without declaring sync success", async () => {
    await fixture(0, "readiness", async (f) => {
      await f.wait("readiness-sleep");
      f.signal("SIGINT");
      await f.wait("shutdown-started");
      expect(await Promise.race([f.finished, delay(100).then(() => "waiting")])).toBe("waiting");
      f.mark("finish-shutdown");
      expect(await f.finished).toEqual({ code: 0, childExited: true, synced: false });
    });
  });

  for (const phase of [
    "readiness",
    "sync",
    "role-sync",
    "tile-sync",
    "password-retry",
    "tile-retry",
  ] as const) {
    it(`waits for SIGTERM during ${phase} without declaring sync success`, async () => {
      await fixture(23, phase, async (f) => {
        await f.wait(
          phase === "readiness"
            ? "readiness-sleep"
            : phase === "password-retry"
              ? "sync-retry-sleep"
              : phase === "tile-retry"
                ? "tile-sync-retry-sleep"
                : `${phase}-started`,
        );
        f.signal("SIGTERM");
        await f.wait("shutdown-started");
        expect(await Promise.race([f.finished, delay(100).then(() => "waiting")])).toBe("waiting");
        expect(f.has(phase === "sync" ? "sync-finished" : "tile-sync-finished")).toBe(false);
        if (phase === "role-sync") expect(f.has("role-sync-finished")).toBe(false);
        f.mark("finish-shutdown");
        expect(await f.finished).toEqual({ code: 23, childExited: true, synced: false });
      });
    });
  }

  it("keeps waiting after repeated signals without forwarding another graceful request", async () => {
    await fixture(23, "ready", async (f) => {
      await f.wait("synced");
      f.signal("SIGTERM");
      await f.wait("shutdown-started");
      f.signal("SIGINT");
      await delay(50);
      f.mark("finish-shutdown");
      expect(await f.finished).toEqual({ code: 23, childExited: true, synced: true });
      expect(f.signals()).toEqual(["15"]);
    });
  });

  it.each([0, 23, 130, 143])(
    "preserves an ordinary child exit %i without a wrapper signal",
    async (code) => {
      await fixture(code, "ready", async (f) => {
        await f.wait("synced");
        f.mark("exit-now");
        expect(await f.finished).toEqual({ code, childExited: true, synced: true });
      });
    },
  );

  it("fails readiness when the child crashes without declaring sync success", async () => {
    await fixture(23, "readiness", async (f) => {
      await f.wait("readiness-sleep");
      f.mark("exit-now");
      expect(await f.finished).toEqual({ code: 1, childExited: true, synced: false });
    });
  });

  it("retries transient startup SQL failures and initializes the tile role before declaring success", async () => {
    await fixture(0, "retry-success", async (f) => {
      await f.wait("synced");
      expect(f.read("sync-attempts")).toBe("3");
      expect(f.has("tile-sync-finished")).toBe(true);
      expect(f.read("sync-sql")).toContain("PASSWORD 'synthetic-test''password'");
      expect(f.has("role-sync-finished")).toBe(true);
      const roles = f.read("role-sync-sql");
      expect(roles).toContain("LOGIN PASSWORD 'synthetic-api''password'");
      expect(roles).toContain("LOGIN PASSWORD 'synthetic-data-manager''password'");
      expect(roles).toContain("GRANT CREATE ON DATABASE %I TO openmapx_api, openmapx_data_manager");
      expect(roles).toContain("ALTER SCHEMA public OWNER TO openmapx_api;");
      expect(roles).not.toContain("ALTER DATABASE");
      expect(roles).toContain(
        "ALTER DEFAULT PRIVILEGES FOR ROLE openmapx_data_manager GRANT SELECT ON TABLES TO openmapx_api;",
      );
      expect(roles).toContain("ALTER ROLE openmapx_api RESET ALL;");
      expect(roles).toContain("ALTER ROLE openmapx_data_manager RESET ALL;");
      expect(roles).toContain("REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC");
      expect(roles).toContain("WHERE datallowconn AND datname <> current_database()");
      expect(f.read("tile-sync-sql")).toContain("ALTER ROLE openmapx_tiles_owner RESET ALL;");
      expect(roles).toContain("ALTER ROLE openmapx_api SET search_path = public, extensions;");
      expect(roles).toContain("ALTER ROLE openmapx_data_manager SET search_path = extensions;");
      expect(roles).toContain(
        "ALTER ROLE openmapx_data_manager SET idle_in_transaction_session_timeout = '10min';",
      );
      // Role settings are set after they are reset, or the reset would undo them.
      expect(roles.indexOf("ALTER ROLE openmapx_data_manager RESET ALL;")).toBeLessThan(
        roles.indexOf("ALTER ROLE openmapx_data_manager SET search_path"),
      );
      expect(roles).toContain("CREATE SCHEMA IF NOT EXISTS extensions AUTHORIZATION CURRENT_USER;");
      expect(roles).toContain("REVOKE ALL ON SCHEMA extensions FROM %s CASCADE");
      expect(roles).toContain("GRANT USAGE ON SCHEMA extensions TO PUBLIC;");
      for (const extension of ["postgis", "pg_trgm", "fuzzystrmatch", "btree_gist"])
        expect(roles).toContain(
          `CREATE EXTENSION IF NOT EXISTS ${extension} WITH SCHEMA extensions;`,
        );
      // An existing database follows the image's PostGIS version, but only when
      // the image ships an update path from the installed one.
      expect(roles).toMatch(
        /ALTER EXTENSION postgis UPDATE TO %L'[^;]+pg_extension_update_paths\('postgis'\)[^;]+p\.path IS NOT NULL\n\\gexec/,
      );
      expect(roles).not.toContain("WITH SCHEMA public");
      expect(roles).toContain(
        "CREATE EVENT TRIGGER openmapx_guard_refuse_code ON ddl_command_start",
      );
      expect(roles).toContain("CREATE EVENT TRIGGER openmapx_guard_check_ddl ON ddl_command_end");
      expect(roles).toContain("command_tag FROM pg_event_trigger_ddl_commands()");
      expect(roles).toContain("command.command_tag NOT IN");
      expect(roles).toContain(
        "CREATE EVENT TRIGGER openmapx_guard_refuse_code ON ddl_command_start EXECUTE FUNCTION",
      );
      expect(roles).toContain("OR current_user IN ('openmapx_tiles', 'openmapx_tiles_owner')");
      expect(roles).toContain(
        "AND p.proname IN ('lo_create', 'lo_creat', 'lo_from_bytea', 'lo_import')",
      );
      expect(roles).toContain("tg_tag IN ('CREATE EXTENSION', 'ALTER EXTENSION')");
      // The guard admits exactly the schema names an integration id maps to.
      const extensionSchema = EXTENSION_SCHEMA_PATTERN.source.replace(/^\^|\$$/g, "");
      expect(roles).toContain(
        `api_schemas constant text := '^(data_manager|drizzle|${extensionSchema})$';`,
      );
      expect(roles).toContain("AS $$");
      expect(roles).toContain(
        "'^((osm_search|notable_places|overture_places)(__staging|__previous)?|ambient_places|overture_embeddings)$'",
      );
      expect(roles).not.toContain("'DROP VIEW'");
      expect(f.read("tile-sync-sql")).toContain(
        "NOINHERIT LOGIN PASSWORD 'synthetic-tile''password'",
      );
      expect(f.read("tile-sync-sql")).toContain(
        "GRANT EXECUTE ON FUNCTION tiles.segment_flow(integer, integer, integer, json) TO openmapx_tiles;",
      );
      expect(f.read("tile-sync-sql")).toContain(
        "ALTER FUNCTION tiles.segment_flow(integer, integer, integer, json) OWNER TO openmapx_tiles_owner;",
      );
      expect(f.read("tile-sync-sql")).toContain(
        "SET search_path = pg_catalog, extensions, pg_temp",
      );
      expect(f.read("tile-sync-sql")).toContain(
        "ALTER ROLE openmapx_tiles RESET ALL;\nALTER ROLE openmapx_tiles_owner RESET ALL;",
      );
      expect(f.read("tile-sync-sql")).toContain(
        "\\gexec\nALTER ROLE openmapx_tiles SET search_path = extensions;",
      );
      // The tile function calls whichever provider the tile owner was granted.
      const script = f.read("tile-sync-sql");
      expect(script).not.toMatch(/\bconditions\./);
      expect(script).toContain("ERRCODE = 'undefined_function'");
      // The shell renders the escaped dollars of the function body literally.
      expect(script).toContain("format('SELECT %s($1, $2, $3, $4)', provider::regproc)");
      expect(script).toContain(
        "LANGUAGE plpgsql STABLE STRICT SECURITY DEFINER\n  SET search_path = pg_catalog, extensions, pg_temp\nAS $$\nDECLARE",
      );
      f.mark("exit-now");
      expect(await f.finished).toEqual({ code: 0, childExited: true, synced: true });
    });
  });

  it.each([
    ["a missing API password file", { api: undefined, dataManager: "data-manager-secret" }],
    ["an empty data-manager password file", { api: "api-secret", dataManager: "" }],
    ["equal passwords", { api: "same-secret", dataManager: "same-secret" }],
  ])("refuses %s before starting the server", async (_name, passwords) => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-postgis-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      for (const name of ["rm", "touch", "pg_isready", "docker-entrypoint.sh", "psql", "sleep"])
        writeFileSync(join(bin, name), stub, { mode: 0o755 });
      if (passwords.api !== undefined) writeFileSync(join(root, "api"), passwords.api);
      writeFileSync(join(root, "data-manager"), passwords.dataManager);
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !key.startsWith("POSTGRES_") &&
            !key.startsWith("MARTIN_") &&
            !key.startsWith("OPENMAPX_"),
        ),
      );
      const child = spawn(
        "bash",
        [resolve("services/postgis/scripts/sync-password.sh"), "fixture"],
        {
          stdio: ["ignore", "ignore", "pipe"],
          env: {
            ...env,
            PATH: `${bin}:${process.env.PATH}`,
            FIXTURE_ROOT: root,
            FIXTURE_EXIT: "0",
            FIXTURE_RETRY_PHASE: "",
            POSTGRES_PASSWORD: "synthetic-test-password",
            OPENMAPX_API_DB_PASSWORD_FILE: join(root, "api"),
            OPENMAPX_DATA_MANAGER_DB_PASSWORD_FILE: join(root, "data-manager"),
          },
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const code = await new Promise<number | null>((done) => child.once("exit", done));
      expect(code).toBe(1);
      expect(stderr).toMatch(/password file is missing|passwords must differ/);
      expect(existsSync(join(root, "child-ready"))).toBe(false);
      expect(existsSync(join(root, "synced"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("PostGIS image initialisation", () => {
  it("replaces the image's initdb script, which would install PostGIS into public, with a no-op", async () => {
    const manifest = JSON.parse(readFileSync(resolve("services/postgis/service.json"), "utf8")) as {
      bindMounts: { source: string; target: string; readOnly?: boolean }[];
    };
    expect(manifest.bindMounts).toContainEqual({
      source: "scripts/initdb-extensions.sh",
      target: "/docker-entrypoint-initdb.d/10_postgis.sh",
      readOnly: true,
    });
    // The image's entrypoint executes the script when it looks executable,
    // and sources it inside its own shell otherwise.
    const script = resolve("services/postgis/scripts/initdb-extensions.sh");
    expect(statSync(script).mode & 0o111).toBe(0o111);
    for (const command of ['"$1"; echo still-running', 'source "$1"; echo still-running']) {
      const child = spawn("bash", ["-euc", command, "initdb", script], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const code = await new Promise<number | null>((done) => child.once("exit", done));
      expect({ command, code, output }).toEqual({ command, code: 0, output: "still-running\n" });
    }
  });
});

const HELPER = "services/postgis/scripts/extension-roles.sh";
const postgisManifest = JSON.parse(
  readFileSync(resolve("services/postgis/service.json"), "utf8"),
) as {
  bindMounts: { source: string; target: string; readOnly?: boolean }[];
};

/** The bodies of the script's heredocs, which is where its SQL lives. */
function sqlHeredocs(script: string): string[] {
  return [...script.matchAll(/<<'?(\w+)'?\n([\s\S]*?)\n\1\n/g)].map((match) => match[2] ?? "");
}

/** One guard function's source, as written in the entrypoint. */
function guardFunction(name: string): string {
  const script = readFileSync(resolve("services/postgis/scripts/sync-password.sh"), "utf8");
  const start = script.indexOf(`CREATE OR REPLACE FUNCTION openmapx_guard.${name}()`);
  expect(start).toBeGreaterThan(-1);
  const body = script.indexOf("AS \\$\\$", start);
  return script.slice(start, script.indexOf("\\$\\$;", body + 1));
}

const PASSWORD = "0123456789abcdef".repeat(4);
/** What the agent sends the helper in place of the password. */
const VERIFIER = scramSha256Verifier(PASSWORD, Buffer.alloc(16, 7));

/**
 * Runs the helper with a psql that records how it was called. With `failure`,
 * that psql prints a verdict, then `failure` on stderr, and exits 3, as psql
 * does when a statement of its single transaction failed.
 */
async function runHelper(
  args: string[],
  stdin = "",
  failure?: string,
): Promise<{
  code: number | null;
  stdout: string;
  psql: { args: string[]; stdin: string; pgoptions: string } | null;
}> {
  const root = mkdtempSync(join(tmpdir(), "openmapx-extension-roles-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "psql"),
      [
        "#!/usr/bin/env bash",
        'printf "%s\\0" "$@" > "$FIXTURE_ROOT/args"',
        'printf "%s" "$PGOPTIONS" > "$FIXTURE_ROOT/pgoptions"',
        'cat > "$FIXTURE_ROOT/stdin"',
        'printf "verdict-from-psql\\n"',
        'if [ -n "$FIXTURE_FAILURE" ]; then printf "%s\\n" "$FIXTURE_FAILURE" >&2; exit 3; fi',
      ].join("\n"),
      { mode: 0o755 },
    );
    const child = spawn("bash", [resolve(HELPER), ...args], {
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        FIXTURE_ROOT: root,
        POSTGRES_USER: "postgres",
        POSTGRES_DB: "openmapx",
        ...(failure ? { FIXTURE_FAILURE: failure } : {}),
      },
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
    const code = await new Promise<number | null>((done) => child.once("exit", done));
    const read = (name: string) => readFileSync(join(root, name), "utf8");
    return {
      code,
      stdout,
      psql: existsSync(join(root, "args"))
        ? {
            args: read("args").split("\0").slice(0, -1),
            stdin: read("stdin"),
            pgoptions: read("pgoptions"),
          }
        : null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the extension role helper", () => {
  it("ships the extension role helper with a fixed, parameterised shape", () => {
    const helper = readFileSync(HELPER, "utf8");
    for (const fragment of [
      "ON_ERROR_STOP=1",
      "--single-transaction",
      "log_statement=none",
      "search_path=pg_catalog,pg_temp",
      "format('%I'",
      "\\gexec",
    ])
      expect(helper).toContain(fragment);
    expect(helper).not.toMatch(/\beval\b/);
    expect(sqlHeredocs(helper).join("\n")).not.toMatch(/\$[1-9]|\$\{[1-9]/);
    expect(helper).toContain(DATABASE_ROLE_NAME_PATTERN.source);
    expect(helper).toContain(DATABASE_SCHEMA_NAME_PATTERN.source);
    for (const name of [
      "public",
      "tiles",
      "data_manager",
      "drizzle",
      "extensions",
      "information_schema",
      "postgres",
      "pg_",
      "ext_",
      "openmapx_",
      "osm_search",
      "notable_places",
      "overture_places",
      "ambient_places",
      "overture_embeddings",
      "__staging",
      "__previous",
    ])
      expect(helper).toContain(name);
    for (const verdict of [
      "created",
      "updated",
      "foreign",
      "invalid",
      "removed",
      "absent",
      "untagged",
      "tagged",
    ])
      expect(helper).toContain(verdict);
  });

  it("checks extension ids as the contracts do, without the lookahead Bash cannot read", () => {
    const helper = readFileSync(HELPER, "utf8");
    expect(COMPONENT_ID_PATTERN.source).toBe("^(?=.{1,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$");
    expect(helper).toContain("EXTENSION_ID_PATTERN='^[a-z0-9]+(-[a-z0-9]+)*$'");
    expect(helper).toContain("EXTENSION_ID_MAX_LENGTH=48");
  });

  it("guards schemas and extensions for tagged roles", () => {
    expect(guardFunction("check_ddl")).toContain("extension_tag LIKE 'openmapx:extension=%'");
    expect(guardFunction("check_ddl")).toContain("schemas=([a-z0-9_,]*)\\$'");
    expect(guardFunction("refuse_code")).toMatch(
      /'CREATE EXTENSION', 'ALTER EXTENSION'\) AND pg_catalog\.shobj_description/,
    );
  });

  it("mounts the helper into the database container", () => {
    expect(postgisManifest.bindMounts).toContainEqual({
      source: "scripts/extension-roles.sh",
      target: "/usr/local/bin/openmapx-extension-roles",
      readOnly: true,
    });
    expect(statSync(resolve(HELPER)).mode & 0o111).toBe(0o111);
  });

  it.each([
    ["no verb", [], ""],
    ["an unknown verb", ["grant", "demo_role"], ""],
    ["a missing argument", ["provision", "demo_role", "demo", "demo"], `${PASSWORD}\n`],
    ["an extra argument", ["inspect", "demo_role", "more"], ""],
    ["an upper-case role", ["inspect", "Demo_role"], ""],
    ["a short role", ["inspect", "ab"], ""],
    ["a role with a newline", ["inspect", "demo_role\nx"], ""],
    ["a quoted role", ["inspect", 'demo"role'], ""],
    ["the superuser", ["inspect", "postgres"], ""],
    ["a platform role", ["remove", "openmapx_api", "demo"], ""],
    ["a catalog role", ["remove", "pg_monitor", "demo"], ""],
    ["an integration's schema as a role", ["remove", "ext_demo", "demo"], ""],
    ["an upper-case extension id", ["remove", "demo_role", "Demo"], ""],
    ["an extension id with a double hyphen", ["remove", "demo_role", "a--b"], ""],
    ["an overlong extension id", ["remove", "demo_role", "a".repeat(49)], ""],
    [
      "a reserved schema",
      ["provision", "demo_role", "demo", "public", "public,extensions"],
      `${PASSWORD}\n`,
    ],
    [
      "a data-manager schema",
      ["provision", "demo_role", "demo", "osm_search__staging", "extensions"],
      `${PASSWORD}\n`,
    ],
    [
      "a schema list with an empty entry",
      ["provision", "demo_role", "demo", "a,,b", "extensions"],
      `${PASSWORD}\n`,
    ],
    [
      "a schema list with a newline",
      ["provision", "demo_role", "demo", "demo\npublic", "extensions"],
      `${PASSWORD}\n`,
    ],
    [
      "a quoted search path",
      ["provision", "demo_role", "demo", "demo", 'demo,"$user"'],
      `${PASSWORD}\n`,
    ],
    ["an empty search path", ["provision", "demo_role", "demo", "demo", ""], `${PASSWORD}\n`],
    ["no verifier", ["provision", "demo_role", "demo", "demo", "demo,extensions"], ""],
    [
      "the password itself",
      ["provision", "demo_role", "demo", "demo", "demo,extensions"],
      `${PASSWORD}\n`,
    ],
    [
      "a short verifier",
      ["provision", "demo_role", "demo", "demo", "demo,extensions"],
      `${VERIFIER.slice(0, -2)}=\n`,
    ],
    [
      "a verifier with a quote",
      ["provision", "demo_role", "demo", "demo", "demo,extensions"],
      `${VERIFIER.slice(0, -2)}'=\n`,
    ],
    [
      "a verifier with fewer iterations",
      ["provision", "demo_role", "demo", "demo", "demo,extensions"],
      `${VERIFIER.replace("$4096:", "$1:")}\n`,
    ],
    ["the role name none", ["inspect", "none"], ""],
    ["a keyword as role name", ["remove", "user", "demo"], ""],
  ])("answers invalid for %s without reaching the database", async (_name, args, stdin) => {
    expect(await runHelper(args, stdin)).toEqual({ code: 0, stdout: "invalid\n", psql: null });
  });

  it("reserves exactly what the contracts reserve", async () => {
    for (const name of ["tiles", "drizzle", "extensions", "information_schema", "ambient_places"]) {
      expect(isReservedDatabaseName(name)).toBe(true);
      expect((await runHelper(["inspect", `${name}`])).stdout).toBe("invalid\n");
    }
    for (const name of ["conditions", "ambient_placesx", "osm_searching"]) {
      expect(isReservedDatabaseName(name)).toBe(false);
      expect((await runHelper(["inspect", name])).stdout).toBe("verdict-from-psql\n");
    }
  });

  it("refuses every keyword the contracts refuse as a role name", async () => {
    const roleShaped = [...QUOTED_POSTGRESQL_KEYWORDS].filter((name) =>
      DATABASE_ROLE_NAME_PATTERN.test(name),
    );
    expect(roleShaped).toContain("none");
    for (const name of roleShaped)
      expect((await runHelper(["inspect", name])).stdout, name).toBe("invalid\n");
    for (const name of ["abort", "conditions", "users"])
      expect((await runHelper(["inspect", name])).stdout).toBe("verdict-from-psql\n");
  }, 60_000);

  it("passes names as psql variables and the verifier only on psql's stdin", async () => {
    const result = await runHelper(
      ["provision", "demo_role", "demo-ext", "demo_data,demo_cache", "demo_data,extensions"],
      `${VERIFIER}\nignored-second-line\n`,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("verdict-from-psql\n");
    const psql = result.psql;
    expect(psql).not.toBeNull();
    if (!psql) return;
    expect(psql.args).toEqual(
      expect.arrayContaining([
        "-U",
        "postgres",
        "-d",
        "openmapx",
        "-h",
        "/var/run/postgresql",
        "ON_ERROR_STOP=1",
        "--no-psqlrc",
        "--single-transaction",
        "ext_role=demo_role",
        "ext_id=demo-ext",
        "ext_schemas=demo_data,demo_cache",
        "ext_search_path=demo_data,extensions",
      ]),
    );
    expect(psql.args.slice(-2)).toEqual(["-f", "-"]);
    expect(psql.args.join(" ")).not.toContain(VERIFIER);
    for (const option of [
      "log_statement=none",
      "log_min_error_statement=panic",
      "log_min_duration_statement=-1",
      "log_min_duration_sample=-1",
      "log_transaction_sample_rate=0",
      "pg_stat_statements.track=none",
      "lock_timeout=10s",
      "transaction_timeout=20s",
      "search_path=pg_catalog,pg_temp",
    ])
      expect(` ${psql.pgoptions}`.split(" -c ")).toContain(option);
    expect(psql.args).toContain("ext_connection_limit=20");
    expect(psql.stdin.startsWith(`\\set ext_verifier '${VERIFIER}'\n`)).toBe(true);
    expect(psql.stdin.split(VERIFIER)).toHaveLength(2);
    expect(psql.stdin).not.toContain("ignored-second-line");
    for (const name of ["demo_role", "demo-ext", "demo_data", "demo_cache"])
      expect(psql.stdin).not.toContain(name);
  });

  it("revokes CREATE on the database for a role that asks for no schema", async () => {
    const result = await runHelper(
      ["provision", "demo_role", "demo-ext", "-", "extensions"],
      `${VERIFIER}\n`,
    );
    expect(result.psql?.args).toContain("ext_schemas=");
    expect(result.psql?.stdin).toContain("REVOKE CREATE ON DATABASE %I FROM %I");
  });

  it("reads no stdin when removing or inspecting", async () => {
    for (const args of [
      ["remove", "demo_role", "demo-ext"],
      ["inspect", "demo_role"],
    ]) {
      const result = await runHelper(args, `${VERIFIER}\n`);
      expect(result.stdout).toBe("verdict-from-psql\n");
      expect(result.psql?.stdin).not.toContain(VERIFIER);
      expect(result.psql?.args).toContain("ext_role=demo_role");
      expect(` ${result.psql?.pgoptions}`.split(" -c ")).toContain(
        args[0] === "remove" ? "transaction_timeout=480s" : "transaction_timeout=20s",
      );
    }
  });

  it("waits two minutes for locks when removing and ten seconds otherwise", async () => {
    const remove = await runHelper(["remove", "demo_role", "demo-ext"]);
    expect(` ${remove.psql?.pgoptions}`.split(" -c ")).toContain("lock_timeout=120s");
    expect(remove.psql?.stdin.startsWith("\\set VERBOSITY sqlstate\n")).toBe(true);
    const inspect = await runHelper(["inspect", "demo_role"]);
    expect(` ${inspect.psql?.pgoptions}`.split(" -c ")).toContain("lock_timeout=10s");
  });

  it("answers busy when a removal ran out of lock wait, and reports nothing it rolled back", async () => {
    expect(
      await runHelper(["remove", "demo_role", "demo-ext"], "", "psql:<stdin>:24: ERROR:  55P03"),
    ).toMatchObject({ code: 0, stdout: "busy\n" });
  });

  it("answers busy when a removal ran past its deadline", async () => {
    expect(await runHelper(["remove", "demo_role", "demo-ext"], "", "FATAL:  25P04")).toMatchObject(
      { code: 0, stdout: "busy\n" },
    );
  });

  it("checks the role's dependencies in other databases before it changes anything", async () => {
    const remove = await runHelper(["remove", "demo_role", "demo-ext"]);
    const stdin = remove.psql?.stdin ?? "";
    expect(stdin.indexOf("'elsewhere'")).toBeGreaterThan(0);
    expect(stdin.indexOf("'elsewhere'")).toBeLessThan(stdin.indexOf("NOLOGIN"));
  });

  it("fails a removal that broke for any other reason, printing no verdict", async () => {
    expect(
      await runHelper(["remove", "demo_role", "demo-ext"], "", "psql:<stdin>:24: ERROR:  2BP01"),
    ).toMatchObject({ code: 3, stdout: "" });
  });

  it("refuses exactly the keywords the contracts refuse, in both directions", () => {
    const helper = readFileSync(HELPER, "utf8");
    const body = /is_keyword\(\) \{\n\s*case "\$1" in\n([\s\S]*?)\) return 0 ;;/.exec(helper)?.[1];
    expect(body).toBeDefined();
    const listed = (body ?? "")
      .replace(/\\\n/g, " ")
      .split("|")
      .map((word) => word.trim())
      .filter((word) => word !== "");
    const roleShaped = [...QUOTED_POSTGRESQL_KEYWORDS].filter((name) =>
      DATABASE_ROLE_NAME_PATTERN.test(name),
    );
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...roleShaped].sort());
  });
});

describe("data-manager DDL guard", () => {
  it("allows the same commands at the top level and inside CREATE SCHEMA", () => {
    const script = readFileSync(resolve("services/postgis/scripts/sync-password.sh"), "utf8");
    const lists = [
      ...script.matchAll(
        /'\$\{DATA_MANAGER_ROLE\}' AND (?:tg_tag|command\.command_tag) NOT IN \(([^)]*)\)/g,
      ),
    ].map((match) => (match[1] ?? "").replace(/\s+/g, " ").trim());
    expect(lists).toHaveLength(2);
    expect(lists[0]).toContain("'CREATE TABLE'");
    expect(lists[1]).toBe(lists[0]);
  });
});
