// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

/** Replaces what `open` returns for one test; the real file system otherwise. */
let openOverride: ((path: string) => Promise<FileHandle>) | undefined;

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (path: string, flags?: string) =>
      openOverride ? openOverride(path) : actual.open(path, flags),
  };
});

const LIMIT = 16 * 1024;

let directory: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openmapx-update-status-"));
  path = join(directory, "update-status.json");
  vi.stubEnv("OPENMAPX_UPDATE_STATUS_FILE", path);
});

afterEach(() => {
  openOverride = undefined;
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function writeStatus(fields: Record<string, unknown>): void {
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      state: "updating",
      fromRelease: "v1.0.0",
      toRelease: null,
      outcome: null,
      updatedAt: "2026-12-01T05:31:03.000Z",
      ...fields,
    }),
  );
}

describe("GET /update-status", () => {
  it("returns state none for a missing file", async () => {
    expect(await (await GET()).json()).toEqual({ version: 1, state: "none" });
  });

  it.each([
    ["not JSON", "{"],
    ["of another version", JSON.stringify({ version: 2, state: "failed" })],
    ["without its fields", JSON.stringify({ version: 1, state: "failed" })],
  ])("returns state none for a file %s", async (_, contents) => {
    writeFileSync(path, contents);
    expect(await (await GET()).json()).toEqual({ version: 1, state: "none" });
  });

  it("returns the helper's failed state and only the fields the page shows", async () => {
    writeStatus({ state: "failed", toRelease: "v1.1.0", outcome: "partial", later: true });
    expect(await (await GET()).json()).toEqual({
      version: 1,
      state: "failed",
      toRelease: "v1.1.0",
    });
  });

  it("reads a state a later release added as updating", async () => {
    writeStatus({ state: "verifying", toRelease: "v1.1.0" });
    expect(await (await GET()).json()).toEqual({
      version: 1,
      state: "updating",
      toRelease: "v1.1.0",
    });
  });

  it("returns state none when the helper reports no update", async () => {
    writeStatus({ state: "none", toRelease: "v1.1.0", outcome: "succeeded" });
    expect(await (await GET()).json()).toEqual({ version: 1, state: "none" });
  });

  it("reads a status file of exactly 16 KiB", async () => {
    const status = JSON.stringify({
      version: 1,
      state: "failed",
      fromRelease: "v1.0.0",
      toRelease: "v1.1.0",
      outcome: "partial",
      updatedAt: "2026-12-01T05:31:03.000Z",
    });
    writeFileSync(path, status.padEnd(LIMIT, " "));
    expect(await (await GET()).json()).toEqual({
      version: 1,
      state: "failed",
      toRelease: "v1.1.0",
    });
  });

  it("returns state none for a file larger than 16 KiB", async () => {
    writeFileSync(path, `{"version":1}${" ".repeat(LIMIT)}`);
    expect(await (await GET()).json()).toEqual({ version: 1, state: "none" });
  });

  it("checks the size before reading an oversized file", async () => {
    const read = vi.fn();
    const close = vi.fn(async () => {});
    openOverride = async () =>
      ({ stat: async () => ({ size: 1024 * 1024 * 1024 }), read, close }) as unknown as FileHandle;
    expect(await (await GET()).json()).toEqual({ version: 1, state: "none" });
    expect(read).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reads no more than one byte past 16 KiB from a file that grows after the size check", async () => {
    const requested: number[] = [];
    openOverride = async () =>
      ({
        stat: async () => ({ size: 10 }),
        read: async (buffer: Buffer, offset: number, length: number) => {
          requested.push(length);
          buffer.fill(0x20, offset, offset + length);
          return { bytesRead: length, buffer };
        },
        close: async () => {},
      }) as unknown as FileHandle;
    expect(await (await GET()).json()).toEqual({ version: 1, state: "none" });
    expect(requested.reduce((sum, length) => sum + length, 0)).toBe(LIMIT + 1);
  });

  it("is never stored by a cache", async () => {
    expect((await GET()).headers.get("cache-control")).toBe("no-store");
    writeStatus({ state: "failed", toRelease: "v1.1.0" });
    expect((await GET()).headers.get("cache-control")).toBe("no-store");
  });
});
