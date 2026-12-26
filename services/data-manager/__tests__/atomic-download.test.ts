import { type StatsFs, statfsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { curlAtomicWithResult } from "../src/jobs/atomic-download.js";
import { serve, withLoopbackServer } from "./helpers/loopback-server.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, statfsSync: vi.fn(fs.statfsSync) };
});

let dir: string;
let target: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "omx-atomic-download-"));
  target = join(dir, "snapshot");
  await writeFile(target, "previous");
});
afterEach(async () => {
  vi.mocked(statfsSync).mockReset();
  await rm(dir, { recursive: true, force: true });
});

/** The directory holds the target alone: no `.tmp.*` sibling was left behind. */
async function onlyTarget() {
  expect(await readdir(dir)).toEqual(["snapshot"]);
}

it("publishes the new bytes inside the publication lock", async () => {
  let beforeRename = "";
  let afterRename = "";
  const result = await withLoopbackServer(serve("new bytes"), (url) =>
    curlAtomicWithResult(url, target, {
      withPublishLock: async (publish) => {
        beforeRename = await readFile(target, "utf8");
        publish();
        afterRename = await readFile(target, "utf8");
      },
    }),
  );
  expect(result).toEqual({ published: true });
  expect([beforeRename, afterRename]).toEqual(["previous", "new bytes"]);
  await onlyTarget();
});

it("names every partial file so that the clean-up of the OSM extracts knows it", async () => {
  vi.spyOn(Math, "random").mockReturnValueOnce(0.5);
  let partial = "";
  await withLoopbackServer(serve("new bytes"), (url) =>
    curlAtomicWithResult(url, target, {
      beforePublish: async (path) => {
        partial = path;
      },
    }),
  );
  expect(partial).toBe(`${target}.tmp.i0000000`);
});

it("keeps the existing target when the server answers 304 Not Modified", async () => {
  let conditional = false;
  let locked = false;
  const result = await withLoopbackServer(
    (request, response) => {
      conditional = request.headers["if-modified-since"] !== undefined;
      serve("new bytes", { notModified: true })(request, response);
    },
    (url) =>
      curlAtomicWithResult(url, target, {
        publication: "data-output",
        withPublishLock: async (publish) => {
          locked = true;
          publish();
        },
      }),
  );
  expect(conditional).toBe(true);
  expect(result).toEqual({ published: false });
  expect(locked).toBe(false);
  expect(await readFile(target, "utf8")).toBe("previous");
  await onlyTarget();
});

/** The free space at each look, the last of them from then on. */
function freeSpace(...bytes: number[]) {
  const space = vi.mocked(statfsSync);
  const stats = (bavail: number) => ({ bavail, bsize: 1 }) as StatsFs;
  for (const amount of bytes.slice(0, -1)) space.mockReturnValueOnce(stats(amount));
  space.mockReturnValue(stats(bytes.at(-1) ?? 0));
}

it.each([
  ["of a known size", 108, { "content-length": "9" }],
  ["of an unknown size", 100, {}],
])("starts no download %s that would use up the reserve", async (_, free, headers) => {
  freeSpace(free);
  const methods: Array<string | undefined> = [];
  await expect(
    withLoopbackServer(
      (request, response) => {
        methods.push(request.method);
        response.writeHead(200, headers).end("new bytes");
      },
      (url) => curlAtomicWithResult(url, target, { reserveBytes: 100 }),
    ),
  ).rejects.toThrow("Insufficient disk for snapshot");
  expect(methods).toEqual(["HEAD"]);
  await onlyTarget();
});

it("needs no space for a file that has not changed, not even behind a redirect", async () => {
  freeSpace(0);
  await expect(
    withLoopbackServer(
      (request, response) => {
        if (request.url === "/file") response.writeHead(304, { "content-length": "9" }).end();
        else response.writeHead(302, { location: "/file", "content-length": "4" }).end("gone");
      },
      (url) => curlAtomicWithResult(url, target, { reserveBytes: 100 }),
    ),
  ).resolves.toEqual({ published: false });
});

const endless = (response: ServerResponse) => response.write("endless ".repeat(5000));

it.each([
  // Before version 8.4, curl does not stop at its limit here; the check of the space does.
  ["larger than the space", [150, 50], endless],
  ["while others use up the space", [1e9, 50], endless],
  [
    "that is complete when the space is used up",
    [1e9, 50],
    (response: ServerResponse) => response.end("new bytes"),
  ],
])("drops a download of unknown size %s", async (_, free, answer) => {
  freeSpace(...free);
  await expect(
    withLoopbackServer(
      (request, response) => {
        if (request.method === "HEAD") response.writeHead(405).end();
        else answer(response.writeHead(200));
      },
      (url) => curlAtomicWithResult(url, target, { reserveBytes: 100 }),
    ),
  ).rejects.toThrow("Discarded the download of snapshot");
  expect(await readFile(target, "utf8")).toBe("previous");
  await onlyTarget();
});

it("takes the size from the file, not from a redirect to it", async () => {
  const totals: Array<number | undefined> = [];
  await withLoopbackServer(
    (request, response) => {
      if (request.url === "/file")
        response.writeHead(200, { "content-length": "9" }).end("new bytes");
      else response.writeHead(302, { location: "/file", "content-length": "4" }).end("gone");
    },
    (url) =>
      curlAtomicWithResult(url, target, { onProgress: (_bytes, total) => totals.push(total) }),
  );
  expect(totals.at(-1)).toBe("new bytes".length);
});

it("asks for a newer file by the server's time, not by the time of the download", async () => {
  const lastModified = "Tue, 01 Dec 2026 20:21:42 GMT";
  const asked: Array<string | undefined> = [];
  await rm(target);
  await withLoopbackServer(
    (request, response) => {
      asked.push(request.headers["if-modified-since"]);
      response.writeHead(200, { "last-modified": lastModified });
      response.end("new bytes");
    },
    async (url) => {
      expect(await curlAtomicWithResult(url, target)).toEqual({ published: true });
      // The file the server holds was made before this download, so its age says nothing.
      expect((await stat(target)).mtime.toUTCString()).toBe(lastModified);
      expect(await curlAtomicWithResult(url, target)).toEqual({ published: false });
    },
  );
  expect(asked[1]).toBe(lastModified);
});

it("downloads an unchanged file again when the copy at hand is not to be trusted", async () => {
  let conditional = true;
  const result = await withLoopbackServer(
    (request, response) => {
      conditional = request.headers["if-modified-since"] !== undefined;
      serve("new bytes", { notModified: true })(request, response);
    },
    (url) => curlAtomicWithResult(url, target, { onlyIfNewer: false }),
  );
  expect(conditional).toBe(false);
  expect(result).toEqual({ published: true });
  expect(await readFile(target, "utf8")).toBe("new bytes");
});

it("keeps the previous bytes and no temp file when validation refuses the download", async () => {
  let validated = "";
  await expect(
    withLoopbackServer(serve("new bytes"), (url) =>
      curlAtomicWithResult(url, target, {
        beforePublish: async (tempPath) => {
          validated = await readFile(tempPath, "utf8");
          throw new Error("checksum mismatch");
        },
      }),
    ),
  ).rejects.toThrow("checksum mismatch");
  expect(validated).toBe("new bytes");
  expect(await readFile(target, "utf8")).toBe("previous");
  await onlyTarget();
});

it("keeps the previous bytes and no temp file when the publication lock fails", async () => {
  await expect(
    withLoopbackServer(serve("new bytes"), (url) =>
      curlAtomicWithResult(url, target, {
        withPublishLock: async () => {
          throw new Error("publication lock busy");
        },
      }),
    ),
  ).rejects.toThrow("publication lock busy");
  expect(await readFile(target, "utf8")).toBe("previous");
  await onlyTarget();
});

it("refuses a publication lock that resolves without publishing", async () => {
  await expect(
    withLoopbackServer(serve("new bytes"), (url) =>
      curlAtomicWithResult(url, target, { withPublishLock: async () => {} }),
    ),
  ).rejects.toThrow(/resolved without publishing/);
  expect(await readFile(target, "utf8")).toBe("previous");
  await onlyTarget();
});
