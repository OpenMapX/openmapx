import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { prepareReleaseRecord } from "./prepare-product-release.mjs";
import { fixture } from "./product-release.fixtures";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

const MIGRATIONS = "apps/api/src/db/migrations";

function writeMigrations(root: string): void {
  mkdirSync(join(root, MIGRATIONS, "meta"), { recursive: true });
  writeFileSync(join(root, MIGRATIONS, "0000_baseline.sql"), "baseline");
  writeFileSync(join(root, MIGRATIONS, "0001_database_objects.sql"), "objects");
  writeFileSync(
    join(root, MIGRATIONS, "meta/_journal.json"),
    JSON.stringify({
      entries: [
        { tag: "0000_baseline", when: 1 },
        { tag: "0001_database_objects", when: 2 },
      ],
    }),
  );
  writeFileSync(
    join(root, MIGRATIONS, "released-migrations.json"),
    JSON.stringify({ version: 1, migrations: [] }),
  );
}

it("prepares only local metadata and deliberately selected notes without publication", () => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-prepare-fixture-"));
  try {
    execFileSync("git", ["init", "--quiet", root]);
    execFileSync("git", ["remote", "add", "origin", root], { cwd: root });
    writeMigrations(root);
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "release-notes"));
    writeFileSync(
      join(root, "scripts/product-release.json"),
      JSON.stringify(fixture().configuration),
    );
    writeFileSync(
      join(root, "release-notes/migration.md"),
      "---\nimpacts: [migration]\n---\n\nExplicit synthetic migration instruction.\n",
    );
    const next = prepareReleaseRecord(root, "2027.1.0-beta.2", ["release-notes/migration.md"]);
    const notes = readFileSync(join(root, next.notesPath), "utf8");
    expect(notes).not.toMatch(/preparation|not published|rehearse/i);
    expect(notes).toContain("title: OpenMapX 2027.1.0");
    expect(notes).toContain("Explicit synthetic migration instruction.");
    expect(
      JSON.parse(readFileSync(join(root, MIGRATIONS, "released-migrations.json"), "utf8"))
        .migrations,
    ).toEqual([
      {
        tag: "0000_baseline",
        when: 1,
        sha256: createHash("sha256").update("baseline").digest("hex"),
      },
      {
        tag: "0001_database_objects",
        when: 2,
        sha256: createHash("sha256").update("objects").digest("hex"),
      },
    ]);
    expect(execFileSync("git", ["tag"], { cwd: root, encoding: "utf8" })).toBe("");
    expect(() => prepareReleaseRecord(root, "2027.1.0-beta.3", ["../secret"])).toThrow();
    expect(
      JSON.parse(readFileSync(join(root, "scripts/product-release.json"), "utf8")).version,
    ).toBe("2027.1.0-beta.2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "preserves notes created concurrently (selected fragments: %s)",
  async (withFragment) => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-prepare-race-"));
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    try {
      execFileSync("git", ["init", "--quiet", root]);
      execFileSync("git", ["remote", "add", "origin", root], { cwd: root });
      writeMigrations(root);
      mkdirSync(join(root, "scripts"));
      mkdirSync(join(root, "release-notes"));
      const configPath = join(root, "scripts/product-release.json");
      const original = JSON.stringify(fixture().configuration);
      writeFileSync(configPath, original);
      writeFileSync(
        join(root, "release-notes/migration.md"),
        "---\nimpacts: [migration]\n---\n\nExplicit selected fragment.\n",
      );
      const notesPath = join(root, "docs/docs/releases/2027.1.0-beta.2.md");
      const authored = "Concurrent authored notes must survive.\n";
      let collided = false;
      vi.mocked(writeFileSync).mockImplementation((file, data, options) => {
        if (String(file) === notesPath && !collided) {
          collided = true;
          actual.writeFileSync(file, authored);
        }
        actual.writeFileSync(file, data, options);
      });
      const prepare = () =>
        prepareReleaseRecord(
          root,
          "2027.1.0-beta.2",
          withFragment ? ["release-notes/migration.md"] : [],
        );
      expect(prepare).toThrow("Notes already exist");
      expect(readFileSync(configPath, "utf8")).toBe(original);
      expect(collided).toBe(true);
      expect(readFileSync(notesPath, "utf8")).toBe(authored);
    } finally {
      vi.mocked(writeFileSync).mockImplementation(actual.writeFileSync);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("writes the sorted union of the fragments' impacts and refuses unknown values", () => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-prepare-impacts-"));
  try {
    execFileSync("git", ["init", "--quiet", root]);
    execFileSync("git", ["remote", "add", "origin", root], { cwd: root });
    writeMigrations(root);
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "release-notes"));
    writeFileSync(
      join(root, "scripts/product-release.json"),
      JSON.stringify(fixture().configuration),
    );
    writeFileSync(
      join(root, "release-notes/first.md"),
      "---\nimpacts: [migration]\n---\n\nFirst fragment.\n",
    );
    writeFileSync(
      join(root, "release-notes/second.md"),
      "---\nimpacts: [security, migration]\n---\n\nSecond fragment.\n",
    );
    writeFileSync(
      join(root, "release-notes/unknown.md"),
      "---\nimpacts: [unsupported]\n---\n\nUnknown impact fragment.\n",
    );
    expect(() =>
      prepareReleaseRecord(root, "2027.1.0-beta.2", ["release-notes/unknown.md"]),
    ).toThrow(/impacts/i);
    const next = prepareReleaseRecord(root, "2027.1.0-beta.2", [
      "release-notes/first.md",
      "release-notes/second.md",
    ]);
    expect(next.impacts).toEqual(["migration", "security"]);
    const authored = "Curated release instructions.\n";
    writeFileSync(join(root, next.notesPath), authored);
    expect(prepareReleaseRecord(root, next.version).impacts).toEqual(["migration", "security"]);
    expect(readFileSync(join(root, next.notesPath), "utf8")).toBe(authored);
    writeFileSync(join(root, "docs/docs/releases/2027.1.0-beta.3.md"), authored);
    expect(() => prepareReleaseRecord(root, "2027.1.0-beta.3")).toThrow("Notes already exist");
    expect(
      JSON.parse(readFileSync(join(root, "scripts/product-release.json"), "utf8")).impacts,
    ).toEqual(["migration", "security"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
