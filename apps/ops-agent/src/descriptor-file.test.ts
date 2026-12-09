import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { itemAt } from "@openmapx/core/item-at";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DescriptorReadOptions,
  hashDescriptorAnchoredFileAsync,
  listDescriptorAnchoredDirectory,
  readDescriptorAnchoredUtf8 as readProductionDescriptorAnchoredUtf8,
} from "./descriptor-file";

const roots: string[] = [];

function fixture(contents = "trusted"): { root: string; file: string } {
  const root = mkdtempSync(join(tmpdir(), "openmapx-descriptor-file-"));
  roots.push(root);
  mkdirSync(join(root, "one", "two"), { recursive: true, mode: 0o700 });
  const file = join(root, "one", "two", "value.json");
  writeFileSync(file, contents, { mode: 0o600 });
  return { root, file };
}

function listTestDirectory(
  root: string,
  components: readonly string[],
  maximumEntries: number,
  skip?: Parameters<typeof listDescriptorAnchoredDirectory>[2]["skip"],
) {
  if (process.platform === "linux") {
    return listDescriptorAnchoredDirectory(root, components, { maximumEntries, skip });
  }
  // Outside the listed directory, so the listing never meets it.
  const anchor = mkdtempSync(join(tmpdir(), "openmapx-test-list-anchor-"));
  roots.push(anchor);
  const targets = [
    root,
    ...components.map((_component, index) => join(root, ...components.slice(0, index + 1))),
  ];
  let opened = 0;
  return listDescriptorAnchoredDirectory(root, components, {
    maximumEntries,
    skip,
    descriptorAnchorRoot: anchor,
    hooks: {
      descriptorOpened: (descriptor) => {
        symlinkSync(itemAt(targets, opened), join(anchor, String(descriptor)));
        opened += 1;
      },
    },
  });
}

function readDescriptorAnchoredUtf8(
  root: string,
  components: readonly string[],
  options: DescriptorReadOptions,
): string {
  if (process.platform === "linux" || options.descriptorAnchorRoot) {
    return readProductionDescriptorAnchoredUtf8(root, components, options);
  }
  const anchor = mkdtempSync(join(root, ".test-fd-anchor-"));
  const targets = [
    root,
    ...components
      .slice(0, -1)
      .map((_component, index) => join(root, ...components.slice(0, index + 1))),
    join(root, ...components),
  ];
  let opened = 0;
  const original = options.hooks?.descriptorOpened;
  return readProductionDescriptorAnchoredUtf8(root, components, {
    ...options,
    descriptorAnchorRoot: anchor,
    hooks: {
      ...options.hooks,
      descriptorOpened: (descriptor) => {
        symlinkSync(itemAt(targets, opened), join(anchor, String(descriptor)));
        opened += 1;
        original?.(descriptor);
      },
    },
  });
}

/** The asynchronous hash, through `/dev/fd`-like anchors outside Linux. */
function hashTestFile(
  root: string,
  components: readonly string[],
  options: Parameters<typeof hashDescriptorAnchoredFileAsync>[2],
) {
  if (process.platform === "linux")
    return hashDescriptorAnchoredFileAsync(root, components, options);
  const anchor = mkdtempSync(join(tmpdir(), "openmapx-test-hash-anchor-"));
  roots.push(anchor);
  const targets = components.map((_component, index) =>
    join(root, ...components.slice(0, index + 1)),
  );
  targets.unshift(root);
  let opened = 0;
  const original = options.hooks?.descriptorOpened;
  return hashDescriptorAnchoredFileAsync(root, components, {
    ...options,
    descriptorAnchorRoot: anchor,
    hooks: {
      ...options.hooks,
      descriptorOpened: (descriptor) => {
        symlinkSync(itemAt(targets, opened), join(anchor, String(descriptor)));
        opened += 1;
        original?.(descriptor);
      },
    },
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("descriptor-anchored asynchronous hashing", () => {
  const sha256 = (contents: Buffer | string) => createHash("sha256").update(contents).digest("hex");

  it("hashes a file of several chunks with the size and digest checks of the reader", async () => {
    const contents = Buffer.alloc(3 * 1024 * 1024 + 7, 7);
    const { root, file } = fixture();
    writeFileSync(file, contents, { mode: 0o600 });
    const components = ["one", "two", "value.json"];
    await expect(
      hashTestFile(root, components, {
        maximumBytes: Number.MAX_SAFE_INTEGER,
        expectedBytes: contents.byteLength,
        expectedSha256: sha256(contents),
      }),
    ).resolves.toEqual({ sizeBytes: contents.byteLength, sha256: sha256(contents) });
    await expect(
      hashTestFile(root, components, {
        maximumBytes: Number.MAX_SAFE_INTEGER,
        expectedSha256: sha256("other"),
      }),
    ).rejects.toThrow("Trusted file hash rejected");
    await expect(
      hashTestFile(root, components, {
        maximumBytes: Number.MAX_SAFE_INTEGER,
        expectedBytes: 1,
      }),
    ).rejects.toThrow("Trusted file hash rejected");
    await expect(
      hashTestFile(root, components, {
        maximumBytes: Number.MAX_SAFE_INTEGER,
        hooks: { afterRead: () => writeFileSync(file, contents, { mode: 0o600, flag: "a" }) },
      }),
    ).rejects.toThrow("Trusted file hash rejected");
  });

  it("lets other work run between its chunks", async () => {
    const { root, file } = fixture();
    writeFileSync(file, Buffer.alloc(4 * 1024 * 1024), { mode: 0o600 });
    const order: string[] = [];
    setImmediate(() => order.push("other work"));
    await hashTestFile(root, ["one", "two", "value.json"], {
      maximumBytes: Number.MAX_SAFE_INTEGER,
    });
    order.push("hashed");
    expect(order).toEqual(["other work", "hashed"]);
  });

  it("ends mid-hash with the signal's reason and closes every descriptor", async () => {
    const { root, file } = fixture();
    writeFileSync(file, Buffer.alloc(4 * 1024 * 1024), { mode: 0o600 });
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const seen: number[] = [];
    let chunks = 0;
    await expect(
      hashTestFile(root, ["one", "two", "value.json"], {
        maximumBytes: Number.MAX_SAFE_INTEGER,
        signal: controller.signal,
        hooks: {
          descriptorOpened: (descriptor) => seen.push(descriptor),
          afterRead: () => {
            chunks += 1;
            controller.abort(reason);
          },
        },
      }),
    ).rejects.toBe(reason);
    expect(chunks).toBe(1);
    expect(seen).toHaveLength(4);
    for (const descriptor of seen) expect(() => fstatSync(descriptor)).toThrow();
    await expect(
      hashTestFile(root, ["one", "two", "value.json"], {
        maximumBytes: Number.MAX_SAFE_INTEGER,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
  });
});

describe("descriptor-anchored bounded reads", () => {
  it("enumerates exact bounded directory entries through the same descriptor chain", () => {
    const { root } = fixture();
    writeFileSync(join(root, "one", "two", "second.json"), "second", { mode: 0o600 });
    expect(listTestDirectory(root, ["one", "two"], 2)).toEqual([
      { name: "second.json", type: "file" },
      { name: "value.json", type: "file" },
    ]);
    expect(() => listTestDirectory(root, ["one", "two"], 1)).toThrow(
      "Trusted directory listing rejected",
    );
  });

  it("leaves skipped names out unchecked and uncounted", () => {
    const { root } = fixture();
    const store = join(root, "one", "two");
    writeFileSync(join(store, ".backup-store.lock"), "{}", { mode: 0o600 });
    mkdirSync(join(store, ".import-0123456789abcdef"), { mode: 0o700 });
    rmSync(join(store, "value.json"));
    mkdirSync(join(store, "b1"), { mode: 0o700 });
    const skip = (name: string) => name.startsWith(".");
    expect(listTestDirectory(root, ["one", "two"], 3, skip)).toEqual([
      { name: "b1", type: "directory" },
    ]);
    expect(listTestDirectory(root, ["one", "two"], 1, skip)).toEqual([
      { name: "b1", type: "directory" },
    ]);
    expect(() => listTestDirectory(root, ["one", "two"], 3)).toThrow(
      "Trusted directory listing rejected",
    );
  });

  it("gives the skip predicate each entry's type", () => {
    const { root } = fixture();
    mkdirSync(join(root, "one", "two", "b1"), { mode: 0o700 });
    const seen: Array<[string, string]> = [];
    expect(
      listTestDirectory(root, ["one", "two"], 1, (name, type) => {
        seen.push([name, type]);
        return type !== "directory";
      }),
    ).toEqual([{ name: "b1", type: "directory" }]);
    expect(seen.sort()).toEqual([
      ["b1", "directory"],
      ["value.json", "file"],
    ]);
  });

  it("refuses an anchor directory another account owns", () => {
    const { root } = fixture();
    expect(listTestDirectory(root, ["one", "two"], 2)).toHaveLength(1);
    const spy = vi.spyOn(process, "geteuid").mockReturnValue((process.geteuid?.() ?? 0) + 1);
    try {
      expect(() => listTestDirectory(root, ["one", "two"], 2)).toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it("allows group write only where the anchor's writers share this user", () => {
    const { root, file } = fixture("shared");
    for (const directory of [root, join(root, "one"), join(root, "one", "two")]) {
      chmodSync(directory, 0o775);
    }
    chmodSync(file, 0o664);
    expect(() =>
      readDescriptorAnchoredUtf8(root, ["one", "two", "value.json"], { maximumBytes: 64 }),
    ).toThrow();
    expect(
      readDescriptorAnchoredUtf8(root, ["one", "two", "value.json"], {
        maximumBytes: 64,
        allowGroupWritable: true,
      }),
    ).toBe("shared");
    // Not writable by others, and still this user's own, with one link.
    chmodSync(file, 0o666);
    expect(() =>
      readDescriptorAnchoredUtf8(root, ["one", "two", "value.json"], {
        maximumBytes: 64,
        allowGroupWritable: true,
      }),
    ).toThrow();
    chmodSync(file, 0o664);
    linkSync(file, join(root, "alias.json"));
    expect(() =>
      readDescriptorAnchoredUtf8(root, ["one", "two", "value.json"], {
        maximumBytes: 64,
        allowGroupWritable: true,
      }),
    ).toThrow();
  });

  it("reads an exact stable regular file through opened directory descriptors", () => {
    const { root } = fixture();
    expect(
      readDescriptorAnchoredUtf8(root, ["one", "two", "value.json"], { maximumBytes: 16 }),
    ).toBe("trusted");
  });

  it.each(["ancestor", "final"] as const)("rejects a %s symlink", (kind) => {
    const { root, file } = fixture();
    const outside = join(root, "outside");
    writeFileSync(outside, "outside", { mode: 0o600 });
    if (kind === "final") {
      rmSync(file);
      symlinkSync(outside, file);
    } else {
      rmSync(join(root, "one"), { recursive: true });
      symlinkSync(root, join(root, "one"));
    }
    expect(() =>
      readDescriptorAnchoredUtf8(root, ["one", "two", "value.json"], { maximumBytes: 16 }),
    ).toThrow("Trusted file read rejected");
  });

  it("rejects hardlinks, special files, oversize files, and in-place growth", () => {
    const hardlink = fixture();
    linkSync(hardlink.file, join(hardlink.root, "copy"));
    expect(() =>
      readDescriptorAnchoredUtf8(hardlink.root, ["one", "two", "value.json"], {
        maximumBytes: 16,
      }),
    ).toThrow();

    const special = fixture();
    rmSync(special.file);
    execFileSync("mkfifo", ["-m", "600", special.file], { timeout: 3000 });
    expect(() =>
      readDescriptorAnchoredUtf8(special.root, ["one", "two", "value.json"], {
        maximumBytes: 16,
      }),
    ).toThrow();

    const oversized = fixture("x".repeat(17));
    expect(() =>
      readDescriptorAnchoredUtf8(oversized.root, ["one", "two", "value.json"], {
        maximumBytes: 16,
      }),
    ).toThrow();

    const growing = fixture();
    expect(() =>
      readDescriptorAnchoredUtf8(growing.root, ["one", "two", "value.json"], {
        maximumBytes: 16,
        hooks: { afterFileOpen: () => writeFileSync(growing.file, "trusted-growth") },
      }),
    ).toThrow();
  });

  it("detects deterministic ancestor, final-name, and root inode replacements", () => {
    const ancestor = fixture();
    expect(() =>
      readDescriptorAnchoredUtf8(ancestor.root, ["one", "two", "value.json"], {
        maximumBytes: 16,
        hooks: {
          afterDirectoryOpen: ({ index }) => {
            if (index !== 0) return;
            renameSync(join(ancestor.root, "one"), join(ancestor.root, "old-one"));
            mkdirSync(join(ancestor.root, "one", "two"), { recursive: true, mode: 0o700 });
            writeFileSync(join(ancestor.root, "one", "two", "value.json"), "replacement", {
              mode: 0o600,
            });
          },
        },
      }),
    ).toThrow();

    const final = fixture();
    expect(() =>
      readDescriptorAnchoredUtf8(final.root, ["one", "two", "value.json"], {
        maximumBytes: 16,
        hooks: {
          afterFileOpen: () => {
            renameSync(final.file, `${final.file}.old`);
            writeFileSync(final.file, "replacement", { mode: 0o600 });
          },
        },
      }),
    ).toThrow();

    const rootSwap = fixture();
    expect(() =>
      readDescriptorAnchoredUtf8(rootSwap.root, ["one", "two", "value.json"], {
        maximumBytes: 16,
        hooks: {
          afterRootOpen: () => {
            renameSync(rootSwap.root, `${rootSwap.root}-old`);
            mkdirSync(rootSwap.root, { mode: 0o700 });
          },
        },
      }),
    ).toThrow();
    roots.push(`${rootSwap.root}-old`);
  });

  it("fails closed without the descriptor anchor and closes every opened descriptor", () => {
    const { root } = fixture();
    expect(() =>
      readDescriptorAnchoredUtf8(root, ["one", "two", "value.json"], {
        maximumBytes: 16,
        descriptorAnchorRoot: join(root, "missing-anchor"),
      }),
    ).toThrow("Trusted file read rejected");

    const seen: number[] = [];
    expect(() =>
      readDescriptorAnchoredUtf8(root, ["one", "two", "value.json"], {
        maximumBytes: 16,
        hooks: {
          descriptorOpened: (descriptor) => seen.push(descriptor),
          afterFileOpen: () => {
            throw new Error("injected failure");
          },
        },
      }),
    ).toThrow("Trusted file read rejected");
    expect(seen.length).toBeGreaterThan(0);
    for (const descriptor of seen) expect(() => fstatSync(descriptor)).toThrow();
  });

  it("rejects truncation and same-size overwrite after the file is opened", () => {
    const truncated = fixture("trusted");
    expect(() =>
      readDescriptorAnchoredUtf8(truncated.root, ["one", "two", "value.json"], {
        maximumBytes: 16,
        hooks: { afterFileOpen: () => truncateSync(truncated.file, 2) },
      }),
    ).toThrow();

    const overwritten = fixture("trusted");
    expect(() =>
      readDescriptorAnchoredUtf8(overwritten.root, ["one", "two", "value.json"], {
        maximumBytes: 16,
        hooks: { afterRead: () => writeFileSync(overwritten.file, "altered", { mode: 0o600 }) },
      }),
    ).toThrow();
  });
});
