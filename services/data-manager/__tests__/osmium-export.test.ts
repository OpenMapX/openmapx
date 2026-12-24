import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { osmiumFeatureLines } from "../src/jobs/osmium-export.js";
import { stubCommands } from "./helpers/stub-commands.js";

let dir: string;
const unhandled = vi.fn();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openmapx-osmium-"));
  unhandled.mockClear();
  process.on("unhandledRejection", unhandled);
});

afterEach(() => {
  process.off("unhandledRejection", unhandled);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("osmiumFeatureLines", () => {
  it("yields each GeoJSON record without its separator", async () => {
    stubCommands(dir, { osmium: `printf '\\036{"a":1}\\n\\n\\036{"b":2}\\n'` });

    const lines: string[] = [];
    for await (const line of osmiumFeatureLines("in.osm.pbf", [])) lines.push(line);

    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("reports an export that dies while the consumer is still writing a batch", async () => {
    stubCommands(dir, { osmium: `printf '{"a":1}\\n'; exit 3` });

    const consume = async () => {
      for await (const _ of osmiumFeatureLines("in.osm.pbf", [])) await delay(300);
    };

    await expect(consume()).rejects.toMatchObject({ exitCode: 3 });
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("stops the export when the consumer fails", async () => {
    stubCommands(dir, { osmium: `while :; do printf '{"a":1}\\n'; done` });

    const consume = async () => {
      for await (const _ of osmiumFeatureLines("in.osm.pbf", [])) throw new Error("insert failed");
    };

    await expect(consume()).rejects.toThrow("insert failed");
    expect(unhandled).not.toHaveBeenCalled();
  });
});
