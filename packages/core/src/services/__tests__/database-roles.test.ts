import { describe, expect, it } from "vitest";
import {
  databaseSettingsQuery,
  databaseSwapSql,
  leftoverPreviousDatabaseDropSql,
  MissingRestoreRoleError,
  planOwnerRestore,
  previousDatabaseRevocationSql,
  restoreDatabaseNames,
  restoreIntoScratchDatabase,
  restorePassCommand,
  restorePassPreamble,
} from "../database-roles";

const roles = [
  "1 1 postgres",
  "0 1 openmapx_api",
  "0 1 openmapx_data_manager",
  "0 0 openmapx_tiles_owner",
].join("\n");

const listings = {
  preData: [
    ";",
    "; Archive created at 2026-11-13 12:00:00 UTC",
    ";",
    "16; 2615 21089 SCHEMA - data_manager openmapx_api",
    "5964; 0 0 ACL - SCHEMA data_manager openmapx_api",
    "5; 3079 18937 EXTENSION - postgis ",
    "321; 1259 21090 TABLE data_manager jobs openmapx_api",
    "323; 1259 21118 TABLE data_manager job stages openmapx_api",
    "361; 1259 22460 TABLE osm_search places openmapx_data_manager",
    "442; 1255 18300 FUNCTION tiles segment_flow(integer, integer, integer, json) openmapx_tiles_owner",
    "",
  ].join("\n"),
  data: [
    "5950; 0 21090 TABLE DATA data_manager jobs openmapx_api",
    "5953; 0 22460 TABLE DATA osm_search places openmapx_data_manager",
    "5951; 0 0 TABLE DATA public spatial_ref_sys postgres",
    "5952; 0 21119 SEQUENCE SET data_manager jobs_id_seq openmapx_api",
  ].join("\n"),
  postData: [
    "5673; 1259 22466 INDEX osm_search places_lower_idx openmapx_data_manager",
    "5600; 2606 21120 CONSTRAINT data_manager jobs jobs_pkey openmapx_api",
    "5999; 3466 18301 EVENT TRIGGER - openmapx_guard_check_ddl postgres",
  ].join("\n"),
};

describe("planOwnerRestore", () => {
  it("restores each entry as its owner, in archive order, with the superuser's triggers last", () => {
    expect(planOwnerRestore(listings, roles)).toEqual([
      // Schemas and extensions run no code; a role that cannot log in gets
      // objects only from the superuser.
      { role: null, section: "pre-data", entries: [16] },
      { role: "openmapx_api", section: "pre-data", entries: [5964] },
      { role: null, section: "pre-data", entries: [5] },
      { role: "openmapx_api", section: "pre-data", entries: [321, 323] },
      { role: "openmapx_data_manager", section: "pre-data", entries: [361] },
      { role: null, section: "pre-data", entries: [442] },
      { role: "openmapx_api", section: "data", entries: [5950, 5952] },
      { role: "openmapx_data_manager", section: "data", entries: [5953] },
      { role: null, section: "data", entries: [5951] },
      { role: "openmapx_data_manager", section: "post-data", entries: [5673] },
      { role: "openmapx_api", section: "post-data", entries: [5600] },
      { role: null, section: "post-data", entries: [5999] },
    ]);
  });

  it("refuses entries of a role that cannot log in, except PostGIS's tile function", () => {
    for (const entry of [
      "500; 1259 30000 TABLE public tiles_owner_t openmapx_tiles_owner",
      "501; 1255 30001 FUNCTION tiles segment_flow(integer, integer, integer) openmapx_tiles_owner",
      "502; 2613 30002 BLOB METADATA - 4242 openmapx_tiles_owner",
    ])
      expect(() =>
        planOwnerRestore({ ...listings, preData: `${listings.preData}${entry}\n` }, roles),
      ).toThrow("a role that cannot log in to restore it");
  });

  it("refuses entries of a role the server lacks and lines it cannot read", () => {
    expect(() =>
      planOwnerRestore(
        { ...listings, data: "5950; 0 21090 TABLE DATA public t community_role" },
        roles,
      ),
    ).toThrow("community_role, a role this server lacks");
    let missing: unknown;
    try {
      planOwnerRestore(
        { ...listings, data: "5950; 0 21090 TABLE DATA public t community_role" },
        roles,
      );
    } catch (error) {
      missing = error;
    }
    expect(missing).toBeInstanceOf(MissingRestoreRoleError);
    expect((missing as MissingRestoreRoleError).role).toBe("community_role");
    expect(() => planOwnerRestore({ ...listings, postData: "garbage" }, roles)).toThrow(
      "Unreadable backup entry",
    );
  });

  it("hands pg_restore the entry list before the archive and logs in as the owner", () => {
    const pass = { role: "openmapx_api", section: "data", entries: [5950, 5952] } as const;
    expect(restorePassPreamble(pass)).toBe("5950;\n5952;\n\n");
    expect(restorePassCommand(pass, "postgres", "openmapx").slice(4)).toEqual([
      "--single-transaction",
      "--exit-on-error",
      "-U",
      "openmapx_api",
      "-d",
      "openmapx",
    ]);
    expect(restorePassCommand({ ...pass, role: null }, "postgres", "openmapx")).toContain(
      "postgres",
    );
  });
});

describe("restoring into a scratch database", () => {
  it("names the scratch and replaced databases beside the live one", () => {
    expect(restoreDatabaseNames("openmapx")).toEqual({
      scratch: "openmapx__restore",
      previous: "openmapx__previous",
    });
    expect(() => restoreDatabaseNames("a".repeat(60))).toThrow("Unsafe database name");
    expect(() => restoreDatabaseNames("bad name")).toThrow("Unsafe database name");
  });

  it("copies the live database's settings to the scratch one and swaps both in one go", () => {
    const settings = databaseSettingsQuery("openmapx", "openmapx__restore");
    expect(settings).toContain("WHERE d.datname = 'openmapx'");
    expect(settings).toContain("'openmapx__restore'");
    // Client sessions still on the live database are ended first; the
    // renames wait for them and for autovacuum to leave.
    expect(databaseSwapSql("openmapx")).toBe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
  WHERE datname = 'openmapx' AND backend_type = 'client backend' AND pid <> pg_backend_pid();
SELECT format('ALTER DATABASE %I RENAME TO %I', 'openmapx', 'openmapx__previous')
  WHERE EXISTS (SELECT FROM pg_database WHERE datname = 'openmapx')
\\gexec
SELECT format('ALTER DATABASE %I RENAME TO %I', 'openmapx__restore', 'openmapx')
\\gexec
`);
  });

  it("closes a replaced database it could not drop to everyone but the superuser", async () => {
    const commands: Array<{ command: readonly string[]; input?: string }> = [];
    const container = {
      run: async (
        command: readonly string[],
        stdin?: { readonly input: string } | { readonly preamble: string },
      ) => {
        commands.push({ command, ...(stdin && "input" in stdin ? { input: stdin.input } : {}) });
        const failed = command[0] === "dropdb" && command.includes("openmapx__previous");
        return { exitCode: failed ? 1 : 0, stdout: "", stderr: failed ? "in use" : "" };
      },
    };
    await expect(
      restoreIntoScratchDatabase(container, {
        superuser: "postgres",
        db: "openmapx",
        load: async () => {},
      }),
    ).resolves.toBe(true);
    const last = commands.at(-1);
    expect(last?.command).toEqual(expect.arrayContaining(["psql", "-d", "postgres"]));
    expect(last?.input).toBe(previousDatabaseRevocationSql("openmapx"));
    expect(previousDatabaseRevocationSql("openmapx")).toBe(
      `SELECT format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', 'openmapx__previous')
  WHERE EXISTS (SELECT FROM pg_database WHERE datname = 'openmapx__previous')
\\gexec
`,
    );
  });

  it("runs no revocation when the replaced database was dropped", async () => {
    const commands: string[] = [];
    await restoreIntoScratchDatabase(
      {
        run: async (_command, stdin) => {
          if (stdin && "input" in stdin) commands.push(stdin.input);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      { superuser: "postgres", db: "openmapx", load: async () => {} },
    );
    expect(commands.some((input) => input.includes("REVOKE"))).toBe(false);
  });
});

describe("leftoverPreviousDatabaseDropSql", () => {
  it("drops the replaced database only while the live one exists, and says so", () => {
    expect(leftoverPreviousDatabaseDropSql("openmapx")).toBe(
      `SELECT EXISTS (SELECT FROM pg_database WHERE datname = 'openmapx')
  AND EXISTS (SELECT FROM pg_database WHERE datname = 'openmapx__previous') AS drop_previous \\gset
\\if :drop_previous
\\echo dropped
DROP DATABASE "openmapx__previous" WITH (FORCE);
\\endif
`,
    );
  });

  it("refuses an unsafe database name", () => {
    expect(() => leftoverPreviousDatabaseDropSql('x"; DROP')).toThrow("Unsafe database name");
  });
});
