// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

let directory: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openmapx-update-status-"));
  path = join(directory, "update-status.json");
  vi.stubEnv("OPENMAPX_UPDATE_STATUS_FILE", path);
});

afterEach(() => {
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

  it("is never stored by a cache", async () => {
    expect((await GET()).headers.get("cache-control")).toBe("no-store");
    writeStatus({ state: "failed", toRelease: "v1.1.0" });
    expect((await GET()).headers.get("cache-control")).toBe("no-store");
  });
});
