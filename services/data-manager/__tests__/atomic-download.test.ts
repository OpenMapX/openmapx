import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { curlAtomicWithResult } from "../src/jobs/atomic-download.js";
import { serve, withLoopbackServer } from "./helpers/loopback-server.js";

let dir: string;
let target: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "omx-atomic-download-"));
  target = join(dir, "snapshot");
  await writeFile(target, "previous");
});
afterEach(async () => {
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
