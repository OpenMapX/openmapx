import {
  existsSync,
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appliedHardlinkEntries,
  applyHardlinkPlan,
  DEFAULT_SENTINEL_DIR,
  hardlinkPlanHasWork,
  refreshSourceIdentity,
} from "../src/index.js";

describe("applyHardlinkPlan", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "openmapx-hl-"));
  });

  afterEach(() => {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  });

  it.each(["tree", "single-file"] as const)(
    "creates safe consumer permissions under umask 002: %s",
    (kind) => {
      mkdirSync(join(root, "src", "nested"), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, "src", "nested", "source.conf"), "fixture", { mode: 0o600 });
      const previous = process.umask(0o002);
      try {
        applyHardlinkPlan(
          [
            {
              source: kind === "tree" ? "src" : "src/nested",
              target: "consumer/config",
              consumerService: "svc",
              dataType: "config",
              ...(kind === "single-file" ? { targetFilename: "default.conf" } : {}),
            },
          ],
          { rootDir: root },
        );
        for (const path of [
          "consumer",
          "consumer/config",
          DEFAULT_SENTINEL_DIR,
          ...(kind === "tree" ? ["consumer/config/nested"] : []),
        ])
          expect(statSync(join(root, path)).mode & 0o022, path).toBe(0);
      } finally {
        process.umask(previous);
      }
    },
  );

  it("links files from source into target and writes a sentinel", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.txt"), "A");
    writeFileSync(join(root, "src", "b.txt"), "B");

    const result = applyHardlinkPlan(
      [
        {
          source: join(root, "src"),
          target: join(root, "tgt"),
          consumerService: "svc",
          dataType: "data",
        },
      ],
      { rootDir: root },
    );

    expect(result.linked).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.pruned).toBe(0);
    expect(readFileSync(join(root, "tgt", "a.txt"), "utf-8")).toBe("A");
    expect(readFileSync(join(root, "tgt", "b.txt"), "utf-8")).toBe("B");
    expect(statSync(join(root, "tgt", "a.txt")).ino).toBe(statSync(join(root, "src", "a.txt")).ino);

    const sentinelPath = join(root, DEFAULT_SENTINEL_DIR, "svc-data.json");
    expect(existsSync(sentinelPath)).toBe(true);
    const sentinel = JSON.parse(readFileSync(sentinelPath, "utf-8"));
    expect(sentinel.linkedPaths).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
  });

  it("skips already-linked files on second apply", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.txt"), "A");

    const plan = [{ source: "src", target: "tgt", consumerService: "svc", dataType: "data" }];
    applyHardlinkPlan(plan, { rootDir: root });
    const second = applyHardlinkPlan(plan, { rootDir: root });

    expect(second.linked).toBe(0);
    expect(second.skipped).toBe(1);
    expect(second.pruned).toBe(0);
  });

  it("preserves container-written files inside the target dir", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "input.pbf"), "pbf");

    const plan = [
      { source: "src", target: "tgt", consumerService: "valhalla", dataType: "osm-pbf" },
    ];
    applyHardlinkPlan(plan, { rootDir: root });

    // Simulate the consumer container writing output alongside the hardlinked input.
    writeFileSync(join(root, "tgt", "valhalla_tiles.tar"), "tiles");
    writeFileSync(join(root, "tgt", "admins.sqlite"), "admins");

    const second = applyHardlinkPlan(plan, { rootDir: root });

    expect(existsSync(join(root, "tgt", "valhalla_tiles.tar"))).toBe(true);
    expect(existsSync(join(root, "tgt", "admins.sqlite"))).toBe(true);
    expect(second.pruned).toBe(0);
  });

  it("prunes files we previously linked when the producer removes them", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "feed-a.zip"), "a");
    writeFileSync(join(root, "src", "feed-b.zip"), "b");

    const plan = [
      { source: "src", target: "tgt", consumerService: "motis", dataType: "motis-data" },
    ];
    applyHardlinkPlan(plan, { rootDir: root });

    rmSync(join(root, "src", "feed-b.zip"));

    // Meanwhile the container wrote a cache file we must not touch.
    writeFileSync(join(root, "tgt", "nigiri.cache"), "cache");

    const second = applyHardlinkPlan(plan, { rootDir: root });

    expect(existsSync(join(root, "tgt", "feed-a.zip"))).toBe(true);
    expect(existsSync(join(root, "tgt", "feed-b.zip"))).toBe(false);
    expect(existsSync(join(root, "tgt", "nigiri.cache"))).toBe(true);
    expect(second.pruned).toBe(1);
  });

  it("rehardlinks when source inode changes", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.txt"), "A1");

    const plan = [{ source: "src", target: "tgt", consumerService: "svc", dataType: "data" }];
    applyHardlinkPlan(plan, { rootDir: root });

    rmSync(join(root, "src", "a.txt"));
    writeFileSync(join(root, "src", "a.txt"), "A2");

    const second = applyHardlinkPlan(plan, { rootDir: root });

    expect(second.linked).toBe(1);
    expect(readFileSync(join(root, "tgt", "a.txt"), "utf-8")).toBe("A2");
  });

  it("handles nested directory layouts", () => {
    mkdirSync(join(root, "src", "sub"), { recursive: true });
    writeFileSync(join(root, "src", "top.txt"), "top");
    writeFileSync(join(root, "src", "sub", "inner.txt"), "inner");
    mkdirSync(join(root, "src", "Noto Sans Regular"), { recursive: true });
    writeFileSync(join(root, "src", "Noto Sans Regular", "inner.txt"), "glyph");

    const plan = [{ source: "src", target: "tgt", consumerService: "svc", dataType: "data" }];
    const result = applyHardlinkPlan(plan, { rootDir: root });

    expect(result.linked).toBe(3);
    expect(result.pruned).toBe(0);
    expect(readFileSync(join(root, "tgt", "sub", "inner.txt"), "utf-8")).toBe("inner");
    expect(readFileSync(join(root, "tgt", "Noto Sans Regular", "inner.txt"), "utf-8")).toBe(
      "glyph",
    );
  });

  it("links a single file under a stable filename when targetFilename is set", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "germany-latest.osm.pbf"), "pbf");

    const plan = [
      {
        source: "src",
        target: "tgt",
        consumerService: "nominatim",
        dataType: "osm-pbf",
        targetFilename: "data.osm.pbf",
      },
    ];
    const result = applyHardlinkPlan(plan, { rootDir: root });

    expect(result.linked).toBe(1);
    expect(result.pruned).toBe(0);
    expect(readFileSync(join(root, "tgt", "data.osm.pbf"), "utf-8")).toBe("pbf");
    expect(statSync(join(root, "tgt", "data.osm.pbf")).ino).toBe(
      statSync(join(root, "src", "germany-latest.osm.pbf")).ino,
    );
  });

  const osmInput = {
    source: "osm",
    target: "tgt",
    consumerService: "svc",
    dataType: "osm-pbf",
    targetFilename: "data.osm.pbf",
  };

  it.each(["data.osm.pbf", undefined])(
    "keeps the previous OSM input when only an interrupted download remains (target %s)",
    (targetFilename) => {
      mkdirSync(join(root, "osm"));
      const source = join(root, "osm/de.osm.pbf");
      writeFileSync(source, "complete");
      const plan = [{ ...osmInput, targetFilename }];
      applyHardlinkPlan(plan, { rootDir: root });
      rmSync(source);
      writeFileSync(`${source}.tmp.abc12345`, "partial");
      expect(() => applyHardlinkPlan(plan, { rootDir: root })).toThrow(/Source missing/);
      expect(readFileSync(join(root, "tgt", targetFilename ?? "de.osm.pbf"), "utf8")).toBe(
        "complete",
      );
      expect(() => refreshSourceIdentity(plan, root)).toThrow(/Missing or ambiguous/);
    },
  );

  it("ignores OSM download artifacts without accepting ambiguous or unrelated inputs", () => {
    mkdirSync(join(root, "osm"));
    const source = join(root, "osm/de.osm.pbf");
    const plan = [osmInput];
    writeFileSync(source, "complete");
    const identity = refreshSourceIdentity(plan, root);
    writeFileSync(`${source}.tmp.abc12345`, "partial");
    writeFileSync(`${source}.openmapx.json`, "evidence");
    // A kill during checksum publication can also strand AnchoredDirectory's temporary.
    writeFileSync(
      join(root, "osm/.write-8ac58223-8c43-4045-8876-0829aee3f166"),
      "partial evidence",
    );
    expect(refreshSourceIdentity(plan, root)).toBe(identity);
    expect(applyHardlinkPlan(plan, { rootDir: root }).linked).toBe(1);
    expect(readFileSync(join(root, "tgt/data.osm.pbf"), "utf8")).toBe("complete");
    for (const other of ["fr.pbf", "unrelated", ".write-unrelated"]) {
      writeFileSync(join(root, "osm", other), "other");
      expect(() => refreshSourceIdentity(plan, root)).toThrow();
      expect(() => applyHardlinkPlan(plan, { rootDir: root })).toThrow();
      rmSync(join(root, "osm", other));
    }
  });

  it("never publishes an unrelated file as the sole OSM extract", () => {
    mkdirSync(join(root, "osm"));
    writeFileSync(join(root, "osm/unrelated"), "other");
    expect(() => applyHardlinkPlan([osmInput], { rootDir: root })).toThrow();
    expect(existsSync(join(root, "tgt/data.osm.pbf"))).toBe(false);
  });

  it("rejects plans whose target is nested inside source", () => {
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "x.txt"), "x");

    expect(() =>
      applyHardlinkPlan(
        [{ source: "a", target: "a/inner", consumerService: "svc", dataType: "data" }],
        { rootDir: root },
      ),
    ).toThrow(/nested inside source/);
  });

  it("rejects plans whose source is nested inside target", () => {
    mkdirSync(join(root, "a", "inner"), { recursive: true });
    writeFileSync(join(root, "a", "inner", "x.txt"), "x");

    expect(() =>
      applyHardlinkPlan(
        [{ source: "a/inner", target: "a", consumerService: "svc", dataType: "data" }],
        { rootDir: root },
      ),
    ).toThrow(/nested inside target/);
  });

  it("rejects plans whose source escapes the root", () => {
    expect(() =>
      applyHardlinkPlan(
        [{ source: "../escape", target: "tgt", consumerService: "svc", dataType: "data" }],
        { rootDir: root },
      ),
    ).toThrow(/escapes the data root/);
  });

  it("rejects plans whose absolute target escapes the root", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "source.pbf"), "pbf");
    expect(() =>
      applyHardlinkPlan(
        [
          {
            source: "src",
            target: join(root, "..", "outside-target"),
            consumerService: "svc",
            dataType: "data",
          },
        ],
        { rootDir: root },
      ),
    ).toThrow(/escapes the data root/);
  });

  it("rejects a targetFilename containing a path separator", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "source.pbf"), "pbf");

    expect(() =>
      applyHardlinkPlan(
        [
          {
            source: "src",
            target: "tgt",
            consumerService: "svc",
            dataType: "data",
            targetFilename: "../../escaped.pbf",
          },
        ],
        { rootDir: root },
      ),
    ).toThrow(/must be a plain name/);
    expect(existsSync(join(root, "..", "escaped.pbf"))).toBe(false);
  });

  it("rejects a dataType containing a path separator", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "source.pbf"), "pbf");

    expect(() =>
      applyHardlinkPlan(
        [{ source: "src", target: "tgt", consumerService: "svc", dataType: "a/../../evil" }],
        { rootDir: root },
      ),
    ).toThrow(/must be a plain name/);
  });

  it("rejects a consumerService containing a path separator", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "source.pbf"), "pbf");

    expect(() =>
      applyHardlinkPlan(
        [{ source: "src", target: "tgt", consumerService: "../evil", dataType: "data" }],
        { rootDir: root },
      ),
    ).toThrow(/must be a plain name/);
  });

  it("rejects an instance containing a path separator", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "source.pbf"), "pbf");

    expect(() =>
      applyHardlinkPlan(
        [
          {
            source: "src",
            target: "tgt",
            consumerService: "svc",
            dataType: "data",
            instance: "../evil",
          },
        ],
        { rootDir: root },
      ),
    ).toThrow(/must be a plain name/);
  });

  it("prunes previously-linked paths when the producer source disappears", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.txt"), "A");

    const plan = [{ source: "src", target: "tgt", consumerService: "svc", dataType: "data" }];
    applyHardlinkPlan(plan, { rootDir: root });

    writeFileSync(join(root, "tgt", "container-made.cache"), "cache");

    rmSync(join(root, "src"), { recursive: true, force: true });

    const second = applyHardlinkPlan(plan, { rootDir: root });

    expect(existsSync(join(root, "tgt", "a.txt"))).toBe(false);
    expect(existsSync(join(root, "tgt", "container-made.cache"))).toBe(true);
    expect(second.pruned).toBe(1);
  });

  it("keeps the emptied target directory when the producer source disappears", () => {
    mkdirSync(join(root, "src", "nested"), { recursive: true });
    writeFileSync(join(root, "src", "nested", "a.txt"), "A");

    const plan = [{ source: "src", target: "tgt", consumerService: "svc", dataType: "data" }];
    applyHardlinkPlan(plan, { rootDir: root });
    rmSync(join(root, "src"), { recursive: true, force: true });

    const second = applyHardlinkPlan(plan, { rootDir: root });

    expect(second.pruned).toBe(1);
    // The consumer still mounts the target: it stays, empty, rather than
    // being left for Docker to recreate as root.
    expect(statSync(join(root, "tgt")).isDirectory()).toBe(true);
    expect(readdirSync(join(root, "tgt"))).toEqual([]);
  });

  it("keeps an empty target directory that nothing was ever linked into", () => {
    mkdirSync(join(root, "tgt"), { recursive: true });

    const plan = [{ source: "src", target: "tgt", consumerService: "svc", dataType: "data" }];
    applyHardlinkPlan(plan, { rootDir: root });

    expect(statSync(join(root, "tgt")).isDirectory()).toBe(true);
  });

  it("does not prune when prune is false", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.txt"), "A");

    const plan = [{ source: "src", target: "tgt", consumerService: "svc", dataType: "data" }];
    applyHardlinkPlan(plan, { rootDir: root });

    rmSync(join(root, "src", "a.txt"));

    const second = applyHardlinkPlan(plan, { rootDir: root, prune: false });

    expect(existsSync(join(root, "tgt", "a.txt"))).toBe(true);
    expect(second.pruned).toBe(0);
  });

  it("ignores sentinel entries that escape the target directory", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.txt"), "A");

    const plan = [{ source: "src", target: "tgt", consumerService: "svc", dataType: "data" }];
    applyHardlinkPlan(plan, { rootDir: root });

    writeFileSync(
      join(root, DEFAULT_SENTINEL_DIR, "svc-data.json"),
      JSON.stringify({ linkedPaths: ["../outside.txt", "a.txt"] }),
    );
    writeFileSync(join(root, "outside.txt"), "outside");
    rmSync(join(root, "src", "a.txt"));

    expect(() => applyHardlinkPlan(plan, { rootDir: root })).not.toThrow();
    expect(existsSync(join(root, "outside.txt"))).toBe(true);
  });

  it("records instance in the sentinel filename", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.txt"), "A");

    applyHardlinkPlan(
      [
        {
          source: "src",
          target: "tgt",
          consumerService: "svc",
          dataType: "data",
          instance: "europe",
        },
      ],
      { rootDir: root },
    );

    expect(existsSync(join(root, DEFAULT_SENTINEL_DIR, "svc-data-europe.json"))).toBe(true);
  });

  it("strips a leading 'data/' segment from plan paths", () => {
    // The compose renderer emits plan paths relative to the compose project
    // directory (e.g. `data/osm`). When the rootDir *is* that `data` dir, the
    // leading segment must be stripped.
    mkdirSync(join(root, "osm"), { recursive: true });
    writeFileSync(join(root, "osm", "germany.pbf"), "pbf");

    const result = applyHardlinkPlan(
      [
        {
          source: "data/osm",
          target: "data/valhalla/osm-input",
          consumerService: "valhalla",
          dataType: "osm-pbf",
        },
      ],
      { rootDir: root },
    );

    expect(result.linked).toBe(1);
    expect(statSync(join(root, "valhalla", "osm-input", "germany.pbf")).ino).toBe(
      statSync(join(root, "osm", "germany.pbf")).ino,
    );
  });

  it("still applies a renderer-shaped plan unchanged", () => {
    mkdirSync(join(root, "osm"), { recursive: true });
    writeFileSync(join(root, "osm", "germany.osm.pbf"), "pbf");

    const result = applyHardlinkPlan(
      [
        {
          source: "data/osm",
          target: "data/nominatim/osm-pbf",
          consumerService: "nominatim",
          dataType: "osm-pbf",
          targetFilename: "data.osm.pbf",
        },
      ],
      { rootDir: root },
    );

    expect(result.linked).toBe(1);
    expect(existsSync(join(root, "nominatim", "osm-pbf", "data.osm.pbf"))).toBe(true);
  });

  it("records applied entries so they can be re-applied without the plan", () => {
    mkdirSync(join(root, "proxy", "conf"), { recursive: true });
    writeFileSync(join(root, "proxy", "conf", "feeds.conf"), "old");
    mkdirSync(join(root, "osm"), { recursive: true });
    writeFileSync(join(root, "osm", "germany.osm.pbf"), "pbf");
    const proxy = {
      source: "data/proxy/conf",
      target: "data/feed-proxy/feed-proxy-config",
      consumerService: "feed-proxy",
      dataType: "feed-proxy-config",
    };
    const osm = {
      source: "data/osm",
      target: "data/nominatim/osm-pbf",
      consumerService: "nominatim",
      dataType: "osm-pbf",
      instance: "de",
      targetFilename: "data.osm.pbf",
    };
    applyHardlinkPlan([proxy, osm], { rootDir: root });
    // A sentinel from before entries were recorded is skipped.
    writeFileSync(
      join(root, DEFAULT_SENTINEL_DIR, "old-data.json"),
      JSON.stringify({ linkedPaths: ["a.txt"] }),
    );

    expect(appliedHardlinkEntries(root)).toEqual([proxy, osm]);

    // Atomically replacing the producer file leaves the consumer on the old inode.
    writeFileSync(join(root, "proxy", "conf", "feeds.conf.tmp"), "new");
    renameSync(
      join(root, "proxy", "conf", "feeds.conf.tmp"),
      join(root, "proxy", "conf", "feeds.conf"),
    );
    const consumer = join(root, "feed-proxy", "feed-proxy-config", "feeds.conf");
    expect(readFileSync(consumer, "utf-8")).toBe("old");

    const entries = appliedHardlinkEntries(root).filter((e) => e.dataType === "feed-proxy-config");
    applyHardlinkPlan(entries, { rootDir: root, prune: false });
    expect(readFileSync(consumer, "utf-8")).toBe("new");
    expect(statSync(consumer).ino).toBe(statSync(join(root, "proxy", "conf", "feeds.conf")).ino);
  });

  it("finds no applied entries before any plan was applied", () => {
    expect(appliedHardlinkEntries(root)).toEqual([]);
  });
});

describe("hardlinkPlanHasWork", () => {
  let root: string;
  const plan = [
    {
      source: "data/osm",
      target: "data/valhalla/osm-pbf",
      consumerService: "valhalla",
      dataType: "osm-pbf",
    },
  ];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "openmapx-hl-work-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("has none before any producer wrote data or any plan was applied", () => {
    expect(hardlinkPlanHasWork(plan, { rootDir: root })).toBe(false);
    expect(hardlinkPlanHasWork([], { rootDir: root })).toBe(false);
  });

  it("has work once a producer source exists", () => {
    mkdirSync(join(root, "osm"));
    expect(hardlinkPlanHasWork(plan, { rootDir: root })).toBe(true);
  });

  it("has work while a sentinel records links a prune could remove", () => {
    mkdirSync(join(root, "osm"));
    writeFileSync(join(root, "osm", "region.osm.pbf"), "pbf");
    applyHardlinkPlan(plan, { rootDir: root });
    rmSync(join(root, "osm"), { recursive: true });
    expect(hardlinkPlanHasWork(plan, { rootDir: root })).toBe(true);
    expect(hardlinkPlanHasWork([], { rootDir: root })).toBe(true);
  });

  it("only reads", () => {
    hardlinkPlanHasWork(plan, { rootDir: root });
    expect(existsSync(join(root, DEFAULT_SENTINEL_DIR))).toBe(false);
    expect(existsSync(join(root, "valhalla"))).toBe(false);
  });
});
