import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readCapabilityDocument } from "../src/capability-read.js";
import {
  conditionsDocumentSchema,
  profilesDocumentSchema,
  speedCsvSchema,
} from "../src/jobs/traffic/road-conditions-documents.js";

/** A server on 127.0.0.1 whose base URL is handed to `work`; closed with its connections afterwards. */
async function withServer<T>(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  work: (base: string) => Promise<T>,
): Promise<T> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing test server");
    return await work(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const anyText = z.string();

function read(base: string, overrides: Partial<Parameters<typeof readCapabilityDocument>[0]> = {}) {
  return readCapabilityDocument({
    capability: "road-conditions-feed",
    endpoint: base,
    path: "/segments/speed.csv",
    label: "speed feed",
    token: "feed-token",
    maxBytes: 1024 * 1024,
    timeoutMs: 5_000,
    format: "text",
    schema: anyText,
    ...overrides,
  });
}

describe("readCapabilityDocument", () => {
  it("refuses a public Overpass endpoint before handing it to node:http", async () => {
    // Even the unguarded node:http client would reject HTTPS before network I/O.
    await expect(read("https://OVERPASS.KUMI.SYSTEMS.:8443")).rejects.toMatchObject({
      name: "CapabilityReadError",
      message: expect.stringContaining("Public Overpass is disabled"),
    });
  });

  it("returns a good document and sends the token to the rendered endpoint", async () => {
    const seen: Array<{ url?: string; authorization?: string }> = [];
    const result = await withServer(
      (request, response) => {
        seen.push({ url: request.url, authorization: request.headers.authorization });
        response.writeHead(200, { "content-type": "text/csv" });
        response.end("way_id,dir,current_kph,free_flow_kph,los\n11,f,50,100,heavy\n");
      },
      (base) => read(base, { schema: speedCsvSchema }),
    );
    expect(result.text).toContain("11,f,50");
    expect(seen).toEqual([{ url: "/segments/speed.csv", authorization: "Bearer feed-token" }]);
  });

  it("sends no Authorization header without a token", async () => {
    const seen: Array<string | undefined> = [];
    await withServer(
      (request, response) => {
        seen.push(request.headers.authorization);
        response.end("ok");
      },
      (base) => read(base, { token: "" }),
    );
    expect(seen).toEqual([undefined]);
  });

  it("cuts an oversized body off near the limit instead of buffering it whole", async () => {
    const limit = 1024 * 1024;
    let written = 0;
    let closed: () => void = () => {};
    const serverDone = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const chunk = Buffer.alloc(64 * 1024, 120);
    await withServer(
      (_request, response) => {
        response.writeHead(200, { "content-type": "text/csv" });
        let stopped = false;
        response.on("close", () => {
          stopped = true;
          closed();
        });
        // Honour backpressure, so the count is what the client actually took in
        // plus the kernel's socket buffers; the server would send 1 GiB otherwise.
        const pump = () => {
          while (!stopped && written < 1024 * 1024 * 1024) {
            written += chunk.length;
            if (!response.write(chunk)) {
              response.once("drain", pump);
              return;
            }
          }
          if (!stopped) response.end();
        };
        pump();
      },
      async (base) => {
        await expect(read(base, { maxBytes: limit })).rejects.toThrow(
          "road-conditions-feed from 127.0.0.1: speed feed exceeds 1048576 bytes",
        );
        await serverDone;
      },
    );
    expect(written).toBeLessThan(limit + 16 * 1024 * 1024);
  });

  it("refuses a declared length over the limit before reading the body", async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(200, { "content-length": String(10 * 1024 * 1024) });
        response.write("x");
      },
      (base) =>
        expect(read(base, { maxBytes: 1024 })).rejects.toThrow(
          "speed feed declares 10485760 bytes, more than 1024",
        ),
    );
  });

  it("times out a body that stops arriving", async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(200);
        response.write("way_id");
      },
      (base) =>
        expect(read(base, { timeoutMs: 5_000, idleTimeoutMs: 200 })).rejects.toThrow(
          "road-conditions-feed from 127.0.0.1: speed feed sent nothing for 200 ms",
        ),
    );
  });

  it("times out a body that trickles past the total time", async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(200);
        const timer = setInterval(() => response.write("x"), 50);
        response.on("close", () => clearInterval(timer));
      },
      (base) =>
        expect(read(base, { timeoutMs: 400, idleTimeoutMs: 300 })).rejects.toThrow(
          "road-conditions-feed from 127.0.0.1: speed feed took longer than 400 ms",
        ),
    );
  });

  it("refuses a redirect and never reaches its target", async () => {
    const reached: Array<string | undefined> = [];
    await withServer(
      (request, response) => {
        reached.push(request.headers.authorization);
        response.end("way_id,dir,current_kph,free_flow_kph,los\n");
      },
      (target) =>
        withServer(
          (_request, response) => {
            response.writeHead(302, { location: `${target}/segments/speed.csv` });
            response.end();
          },
          (provider) =>
            expect(read(provider)).rejects.toThrow(
              "speed feed responded 302, a redirect, which is not followed",
            ),
        ),
    );
    expect(reached).toEqual([]);
  });

  it("refuses a path that would leave the rendered endpoint", async () => {
    await expect(
      read("http://127.0.0.1:9", { path: "//evil.example/segments/speed.csv" as `/${string}` }),
    ).rejects.toThrow("is not on the endpoint");
  });

  it("refuses a malformed document and names the capability and service", async () => {
    await withServer(
      (_request, response) => response.end("not,a,feed\n1,2,3\n"),
      (base) =>
        expect(read(base, { schema: speedCsvSchema })).rejects.toThrow(
          /^road-conditions-feed from 127\.0\.0\.1: speed feed is malformed: /,
        ),
    );
    await withServer(
      (_request, response) => response.end("{not json"),
      (base) =>
        expect(
          read(base, {
            path: "/segments/conditions.json",
            label: "conditions feed",
            format: "json",
            schema: conditionsDocumentSchema,
          }),
        ).rejects.toThrow("conditions feed is not JSON"),
    );
    await withServer(
      (_request, response) =>
        response.end(JSON.stringify([{ way_id: "1", dir: "x", hourly: "no" }])),
      (base) =>
        expect(
          read(base, {
            path: "/segments/profiles.json",
            label: "profiles feed",
            format: "json",
            schema: profilesDocumentSchema,
          }),
        ).rejects.toThrow("profiles feed is malformed"),
    );
  });

  it("parses a good JSON document with its schema", async () => {
    const profile = {
      way_id: "42",
      dir: "f",
      free_flow_kph: 80,
      constrained_kph: 60,
      hourly: Array.from({ length: 168 }, () => null),
    };
    const result = await withServer(
      (_request, response) => response.end(JSON.stringify([profile])),
      (base) =>
        read(base, {
          path: "/segments/profiles.json",
          label: "profiles feed",
          format: "json",
          schema: profilesDocumentSchema,
        }),
    );
    expect(result.document).toEqual([profile]);
  });

  it("names the service by its platform alias, never the token", async () => {
    const error = await read("http://openmapx-feed-svc:1", { timeoutMs: 300 }).catch(
      (caught: unknown) => caught as Error,
    );
    expect(String(error)).toContain("road-conditions-feed from feed-svc");
    expect(String(error)).not.toContain("feed-token");
  });
});
