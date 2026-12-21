import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { applyHardlinkPlan } from "./index";

const beforeLink = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    linkSync: (from: string, to: string) => {
      beforeLink();
      fs.linkSync(from, to);
    },
  };
});

it("keeps the previous complete file visible to readers until replacement succeeds", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "link-replace-"));
  const source = join(rootDir, "source/input.pbf"),
    target = join(rootDir, "target/data.osm.pbf");
  const apply = () =>
    applyHardlinkPlan(
      [
        {
          source: "source",
          target: "target",
          targetFilename: "data.osm.pbf",
          consumerService: "regol-server",
          dataType: "osm-pbf",
        },
      ],
      { rootDir },
    );
  try {
    mkdirSync(join(rootDir, "source"));
    writeFileSync(source, "A");
    apply();
    writeFileSync(source + ".new", "B");
    renameSync(source + ".new", source);
    beforeLink.mockImplementationOnce(() => {
      throw Error("disk full");
    });
    expect(apply).toThrow("disk full");
    expect(readFileSync(target, "utf8")).toBe("A");
    beforeLink.mockImplementationOnce(() => expect(readFileSync(target, "utf8")).toBe("A"));
    expect(apply().linked).toBe(1);
    expect(statSync(target).ino).toBe(statSync(source).ino);
    expect(apply().skipped).toBe(1);
    expect(readdirSync(join(rootDir, "target"))).toEqual(["data.osm.pbf"]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

it("retains the owned paths through a no-prune refresh and never prunes a missing street producer", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "refresh-ownership-"));
  const plan = [
    {
      source: "data/osm",
      target: "data/valhalla/osm-pbf",
      dataType: "osm-pbf",
      consumerService: "valhalla",
    },
  ];
  const apply = (prune: boolean) => applyHardlinkPlan(plan, { rootDir, prune });
  const source = join(rootDir, "osm"),
    target = join(rootDir, "valhalla/osm-pbf");
  try {
    mkdirSync(source);
    for (const file of ["a.osm.pbf", "b.osm.pbf"]) writeFileSync(join(source, file), file);
    apply(true);
    writeFileSync(join(target, "valhalla_tiles.tar"), "kept");
    rmSync(join(source, "a.osm.pbf"));
    apply(false);
    expect(apply(true).pruned).toBe(1);
    rmSync(source, { recursive: true });
    expect(() => apply(true)).toThrow();
    expect(readdirSync(target).sort()).toEqual(["b.osm.pbf", "valhalla_tiles.tar"]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
