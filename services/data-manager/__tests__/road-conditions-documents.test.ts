import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConditionsDocument } from "../src/jobs/traffic/conditions-to-edges.js";
import {
  CONDITION_SPAN_MAX_POINTS,
  CONDITION_STRING_MAX_LENGTH,
  CONDITIONS_JSON_MAX_BYTES,
  CONDITIONS_MAX_ROWS,
  CONDITIONS_MAX_SPANS,
  FEED_READS_IN_FLIGHT,
  readConditionsDocument,
  readSpeedCsv,
} from "../src/jobs/traffic/road-conditions-documents.js";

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

const fixture = JSON.parse(
  readFileSync(
    new URL("../src/__tests__/fixtures/contracts/road-restrictions-v2.json", import.meta.url),
    "utf8",
  ),
) as { conditions: Array<Record<string, unknown>> };
const largestRow = JSON.stringify(
  [...fixture.conditions].sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)[0],
);

function documentOf(rows: string, count: number): string {
  return `{"schema_version":2,"complete":true,"conditions":[${Array.from({ length: count }, () => rows).join(",")}]}`;
}

const read = (base: string) => readConditionsDocument({ url: base, timeoutMs: 20_000 });

afterEach(() => vi.restoreAllMocks());

describe("the conditions document", () => {
  it("fits the row cap of the largest contract row inside its byte limit", () => {
    expect(CONDITIONS_MAX_ROWS * (largestRow.length + 1)).toBeLessThan(CONDITIONS_JSON_MAX_BYTES);
  });

  it("accepts a document of exactly the row cap and parses it once", async () => {
    const body = documentOf(largestRow, CONDITIONS_MAX_ROWS);
    const parse = vi.spyOn(JSON, "parse");
    const document = await withServer(
      (_request, response) => response.end(body),
      (base) => read(base),
    );
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(1);
    expect(parseConditionsDocument(document).conditions).toHaveLength(CONDITIONS_MAX_ROWS);
  }, 60_000);

  it("refuses a document over the row cap before it parses the text", async () => {
    const body = documentOf("{}", CONDITIONS_MAX_ROWS + 1);
    const parse = vi.spyOn(JSON, "parse");
    await withServer(
      (_request, response) => response.end(body),
      (base) =>
        expect(read(base)).rejects.toThrow(
          `conditions feed has more than ${CONDITIONS_MAX_ROWS} conditions`,
        ),
    );
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(0);
  });

  it("refuses a byte-limit document of empty rows without building it", async () => {
    const rows = Math.floor((CONDITIONS_JSON_MAX_BYTES - 64) / 3);
    const body = documentOf("{}", rows);
    expect(body.length).toBeLessThanOrEqual(CONDITIONS_JSON_MAX_BYTES);
    const before = process.memoryUsage().heapUsed;
    let peak = before;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().heapUsed);
    }, 5);
    try {
      await withServer(
        (_request, response) => response.end(body),
        (base) => expect(read(base)).rejects.toThrow(/has more than/),
      );
    } finally {
      clearInterval(sampler);
    }
    peak = Math.max(peak, process.memoryUsage().heapUsed);
    // Parsing this text took more than a gigabyte; reading it as text costs a few times its size.
    expect(peak - before).toBeLessThan(320 * 1024 * 1024);
  }, 60_000);

  it("counts rows across escaped strings and nested arrays, and only in the conditions array", async () => {
    const tricky = JSON.stringify({
      schema_version: 2,
      complete: true,
      resolver_version: 'with "quotes", [brackets] and \\ backslashes',
      extra: [1, 2, 3, 4],
      conditions: [{ note: "a,b,[c]", nested: [[1, 2], { x: [3, 4] }] }, {}],
    });
    const document = await withServer(
      (_request, response) => response.end(tricky),
      (base) => read(base),
    );
    expect((document as { conditions: unknown[] }).conditions).toHaveLength(2);
  });
});

describe("a conditions row", () => {
  const base = fixture.conditions[0] as Record<string, unknown>;
  const withRow = (row: Record<string, unknown>) => ({
    schema_version: 2,
    complete: true,
    conditions: [row],
  });
  const segment = (base.segments as Array<Record<string, unknown>>)[0] as Record<string, unknown>;

  it("is refused when an identity string is longer than its limit", () => {
    const source = "s".repeat(CONDITION_STRING_MAX_LENGTH + 1);
    expect(() => parseConditionsDocument(withRow({ ...base, source }))).toThrow(
      "Invalid condition identity/binding",
    );
  });

  it("is refused with more spans than a row may carry", () => {
    const segments = Array.from({ length: CONDITIONS_MAX_SPANS + 1 }, () => segment);
    expect(() => parseConditionsDocument(withRow({ ...base, segments }))).toThrow(
      "Invalid condition spans",
    );
  });

  it("is refused with a span geometry of more points than allowed", () => {
    const coordinates = Array.from({ length: CONDITION_SPAN_MAX_POINTS + 1 }, (_, i) => [
      6 + i * 1e-6,
      50,
    ]);
    const segments = [{ ...segment, geometry: { type: "LineString", coordinates } }];
    expect(() => parseConditionsDocument(withRow({ ...base, segments }))).toThrow(
      "Invalid condition spans",
    );
  });

  it("is refused with a coordinate outside the valid range", () => {
    const segments = [
      {
        ...segment,
        geometry: {
          type: "LineString",
          coordinates: [
            [6, 50],
            [181, 50],
          ],
        },
      },
    ];
    expect(() => parseConditionsDocument(withRow({ ...base, segments }))).toThrow(
      "Invalid condition spans",
    );
  });
});

describe("overlapping feed reads", () => {
  it(`keep at most ${FEED_READS_IN_FLIGHT} documents in flight at once`, async () => {
    let inFlight = 0;
    let most = 0;
    const csv = "way_id,dir,current_kph,free_flow_kph,los\n1,f,50,100,heavy\n";
    await withServer(
      (_request, response) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        setTimeout(() => {
          inFlight -= 1;
          response.end(csv);
        }, 50);
      },
      (url) =>
        Promise.all(
          Array.from({ length: FEED_READS_IN_FLIGHT + 3 }, () =>
            readSpeedCsv({ url, timeoutMs: 5_000 }),
          ),
        ),
    );
    expect(most).toBe(FEED_READS_IN_FLIGHT);
  });
});
