import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("execa", () => ({ execa: vi.fn() }));

import { execa } from "execa";
import {
  demoteUserFromAdmin,
  execPsql,
  listUsers,
  markEmailVerified,
  promoteUserToAdmin,
  resetTwoFactor,
} from "../src/commands/users";

const mockExeca = vi.mocked(execa);

let tmp: string;

function writePostgisManifest() {
  const dir = join(tmp, "services", "postgis");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "service.json"),
    JSON.stringify({
      id: "postgis",
      name: "PostGIS",
      version: "1.0.0",
      quality: "built-in",
      container: {
        image: "t/x",
        tag: "latest",
        expose: [5432],
        environment: { POSTGRES_USER: "omx", POSTGRES_DB: "openmapx" },
      },
    }),
    "utf-8",
  );
}

function lastArgs(): string[] {
  const call = mockExeca.mock.calls.at(-1);
  return (call?.[1] as string[]) ?? [];
}

function lastSql(): string {
  const args = lastArgs();
  return args[args.length - 1] ?? "";
}

beforeEach(() => {
  delete process.env.OPENMAPX_ROOT_DIR;
  tmp = mkdtempSync(join(tmpdir(), "openmapx-cli-users-"));
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  writePostgisManifest();
  mockExeca.mockResolvedValue({ exitCode: 0, stdout: "user-id-1\n", stderr: "" } as never);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("user mutation commands", () => {
  it("promotes a user as the API's database role", async () => {
    await promoteUserToAdmin("a@b.test", tmp);

    expect(mockExeca).toHaveBeenCalledTimes(1);
    const call = mockExeca.mock.calls[0];
    assert.isDefined(call);
    expect(call[0]).toBe("docker");
    const args = call[1] as string[];
    for (const token of [
      "compose",
      "-f",
      "exec",
      "-T",
      "postgis",
      "psql",
      "-U",
      "openmapx_api",
      "-d",
      "openmapx",
      "-c",
    ]) {
      expect(args).toContain(token);
    }
    // The account tables' owner, so their triggers never run as the superuser.
    expect(args.indexOf("-U")).toBeLessThan(args.indexOf("openmapx_api"));
    expect(args).not.toContain("omx");
    expect(args.indexOf("-d")).toBeLessThan(args.indexOf("openmapx"));
    const sql = lastSql();
    expect(sql).toBe(
      `UPDATE "user" SET role = 'admin' WHERE email = 'a@b.test'; SELECT id FROM "user" WHERE email = 'a@b.test';`,
    );
    // Otherwise psql prints "UPDATE 1", which would count as another matching user.
    expect(args).toContain("-q");
  });

  it("demotes with role = 'user'", async () => {
    await demoteUserFromAdmin("a@b.test", tmp);
    expect(lastSql()).toContain("role = 'user'");
  });

  it("ends the demoted user's sessions and the ones they impersonate, and no others", async () => {
    await demoteUserFromAdmin("a@b.test", tmp);
    const theirs = `(SELECT id FROM "user" WHERE email = 'a@b.test')`;
    const ending = `WHERE user_id IN ${theirs} OR impersonated_by IN ${theirs}`;
    expect(lastSql().split("; ")).toEqual([
      `UPDATE "user" SET role = 'user' WHERE email = 'a@b.test'`,
      `SELECT FROM session WHERE user_id IN ${theirs} ORDER BY id FOR UPDATE`,
      `SELECT FROM session WHERE impersonated_by IN ${theirs} ORDER BY id FOR UPDATE`,
      `UPDATE oauth_access_token SET revoked = now() WHERE session_id IN (SELECT id FROM session ${ending}) AND revoked IS NULL`,
      `UPDATE oauth_refresh_token SET revoked = now() WHERE session_id IN (SELECT id FROM session ${ending}) AND revoked IS NULL AND NOT scopes @> ARRAY['offline_access']`,
      `DELETE FROM session ${ending}`,
      `SELECT id FROM "user" WHERE email = 'a@b.test';`,
    ]);
    await promoteUserToAdmin("a@b.test", tmp);
    expect(lastSql()).not.toContain("DELETE");
  });

  it("removes the second factor and ends the sessions of that user only", async () => {
    await resetTwoFactor("a@b.test", tmp);
    const sql = lastSql();
    const theirs = `(SELECT id FROM "user" WHERE email = 'a@b.test')`;
    expect(sql).toContain("SET two_factor_enabled = false WHERE email = 'a@b.test'");
    expect(sql).toContain(`DELETE FROM session WHERE user_id IN ${theirs}`);
    expect(sql).toContain(`DELETE FROM two_factor WHERE user_id IN ${theirs}`);
    expect(sql).toContain(`DELETE FROM verification WHERE value IN ${theirs}`);
    await demoteUserFromAdmin("a@b.test", tmp);
    expect(lastSql()).not.toContain("two_factor");
    expect(lastSql()).not.toContain("verification");
  });

  it("marks email verified", async () => {
    await markEmailVerified("a@b.test", tmp);
    expect(lastSql()).toContain("email_verified = true");
  });

  it("escapes single quotes in the SQL literal", async () => {
    await promoteUserToAdmin("o'brien@b.test", tmp);
    const sql = lastSql();
    expect(sql).toContain("'o''brien@b.test'");
    expect(sql).not.toContain("'o'brien@b.test'");
  });

  it("rejects an invalid email before touching docker", async () => {
    await expect(promoteUserToAdmin("not-an-email", tmp)).rejects.toThrow(
      /does not look like an email address/,
    );
    expect(mockExeca).not.toHaveBeenCalled();
  });

  it("rejects when no user matched", async () => {
    mockExeca.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as never);
    await expect(promoteUserToAdmin("a@b.test", tmp)).rejects.toThrow(/No user found with email/);
  });

  it("proceeds with a warning when multiple users match", async () => {
    mockExeca.mockResolvedValue({ exitCode: 0, stdout: "id-1\nid-2\n", stderr: "" } as never);
    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(promoteUserToAdmin("a@b.test", tmp)).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe("execPsql / listUsers", () => {
  it("throws with the exit code and stderr when psql fails", async () => {
    mockExeca.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "connection refused",
    } as never);
    await expect(
      execPsql({ serviceId: "postgis", user: "omx", db: "openmapx" }, "SELECT 1;", tmp),
    ).rejects.toThrow(/psql failed \(exit 1\)/);
    await expect(
      execPsql({ serviceId: "postgis", user: "omx", db: "openmapx" }, "SELECT 1;", tmp),
    ).rejects.toThrow(/connection refused/);
  });

  it("parses pipe-delimited user rows", async () => {
    mockExeca.mockResolvedValue({
      exitCode: 0,
      stdout: "id-1|a@b.test|Alice|admin\nid-2|c@d.test||\n",
      stderr: "",
    } as never);
    const rows = await listUsers(tmp);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: "id-1", email: "a@b.test", name: "Alice", role: "admin" });
    expect(rows[1]).toEqual({ id: "id-2", email: "c@d.test", name: "", role: "" });
  });
});
