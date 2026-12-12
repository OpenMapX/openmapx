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

function runHarness(secrets: Partial<Record<(typeof secretNames)[number], string>>) {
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
  return spawnSync("/bin/sh", [harness, "bin/rails", "server"], { encoding: "utf-8" });
}

describe("Dawarich app secret-file entrypoint", () => {
  it("loads only the three declared secrets and execs the stock web entrypoint with original args", () => {
    const result = runHarness({
      DATABASE_PASSWORD: "db-secret-123",
      SECRET_KEY_BASE: "rails-secret-456",
      OIDC_CLIENT_SECRET: "oidc-secret-789",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("loaded:13:16:15 args:bin/rails server\n");
    expect(result.stdout + result.stderr).not.toContain("db-secret-123");
    expect(result.stdout + result.stderr).not.toContain("rails-secret-456");
    expect(result.stdout + result.stderr).not.toContain("oidc-secret-789");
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

describe.skipIf(spawnSync("ruby", ["--version"]).status !== 0)(
  "Dawarich subject export limits",
  () => {
    it("accepts a verified address digest without accepting a raw address", () => {
      const script = join(__dirname, "scripts", "openmapx-subject-export.rb");
      const parse = (verifiedEmailDigest: string | undefined) =>
        spawnSync("ruby", ["-r", script, "-e", "OpenMapxSubjectExport.parse_request"], {
          input: JSON.stringify({
            version: 1,
            requestId: "00000000-0000-4000-8000-000000000001",
            openmapxSubjectId: "a",
            expectedDawarichUserId: 1,
            cutoff: "2026-03-01T00:00:00Z",
            rights: ["access"],
            verifiedEmailDigest,
          }),
        }).status;
      expect(parse(undefined)).toBe(0);
      expect(parse("a".repeat(64))).toBe(0);
      expect(parse("a@example.test")).not.toBe(0);
    });

    it("exports every vertex of a track longer than 10,000 points", () => {
      const script = join(__dirname, "scripts", "openmapx-subject-export.rb");
      const result = spawnSync(
        "ruby",
        [
          "-r",
          script,
          "-e",
          `
        module ActiveModel
          class MissingAttributeError < StandardError; end
        end
        points = Array.new(10_001) { |i| [i / 1000.0, 52.0] }
        track = Struct.new(:original_path).new(Struct.new(:coordinates).new(points))
        line = OpenMapxSubjectExport.serialized_row(track, "Track")
        abort "changed coordinates" unless JSON.parse(line)["original_path"] == points
      `,
        ],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
    });

    it.each([
      ['"é" * 65536', '"é" * 65537'],
      ["Array.new(10000, 1)", "Array.new(10001, 1)"],
      ['{"x" * 128 => 1}', '{"x" * 129 => 1}'],
    ])("preserves %s and refuses larger values", (boundary, oversized) => {
      const script = join(__dirname, "scripts", "openmapx-subject-export.rb");
      const result = spawnSync(
        "ruby",
        [
          "-r",
          script,
          "-e",
          `
      value = ${boundary}
      abort "changed at boundary" unless OpenMapxSubjectExport.normalize_value(value) == value
      begin
        OpenMapxSubjectExport.normalize_value(${oversized})
        abort "oversized value accepted"
      rescue OpenMapxSubjectExport::CollectorError => error
        abort "unexpected code" unless error.code == "limit_exceeded"
      end
    `,
        ],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
    });
  },
);
