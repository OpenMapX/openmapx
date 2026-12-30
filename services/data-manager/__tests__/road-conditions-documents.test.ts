import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConditionsDocument } from "../src/jobs/traffic/conditions-to-edges.js";
import {
  CONDITION_SPAN_MAX_POINTS,
  CONDITION_STRING_MAX_LENGTH,
  CONDITIONS_JSON_MAX_BYTES,
  CONDITIONS_MAX_CONTAINERS,
  CONDITIONS_MAX_FIELD_NAMES,
  CONDITIONS_MAX_MEMBERS,
  CONDITIONS_MAX_ROWS,
  CONDITIONS_MAX_SPANS,
  FEED_READ_MAX_HEAP_BYTES,
  FEED_READS_IN_FLIGHT,
  PROFILES_JSON_MAX_BYTES,
  PROFILES_MAX_ARRAY_VALUES,
  PROFILES_MAX_CONTAINERS,
  PROFILES_MAX_MEMBERS,
  PROFILES_MAX_ROWS,
  readConditionsDocument,
  readProfiles,
  readSpeedCsv,
  SPEED_CSV_HEADER,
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
const readProfilesFrom = (base: string) => readProfiles({ url: base, timeoutMs: 20_000 });

/** The most heap `work` grew by while it ran, sampled. */
async function peakHeapGrowth(work: () => Promise<unknown>): Promise<number> {
  const before = process.memoryUsage().heapUsed;
  let peak = before;
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  }, 5);
  try {
    await work();
  } finally {
    clearInterval(sampler);
  }
  return Math.max(peak, process.memoryUsage().heapUsed) - before;
}

afterEach(() => vi.restoreAllMocks());

it("keeps live and whole-way reads available when a provider rejects optional queries", async () => {
  const paths: string[] = [];
  await withServer(
    (req, res) => {
      const path = req.url ?? "";
      paths.push(path);
      if (path.includes("?")) {
        res.writeHead(422).end();
        return;
      }
      res.end(path.endsWith("profiles.json") ? "[]" : documentOf("", 0));
    },
    async (url) => {
      expect(
        await readConditionsDocument({ url, timeoutMs: 5000, scheduled: true }),
      ).not.toHaveProperty("scheduled_closures");
      expect(await readProfiles({ url, timeoutMs: 5000, coverage: true })).toEqual([]);
    },
  );
  expect(paths).toEqual([
    "/segments/conditions.json?scheduled=1",
    "/segments/conditions.json",
    "/segments/profiles.json?coverage=1",
    "/segments/profiles.json",
  ]);
});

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
      conditions: [{ note: "a,b,[c]", nested: [[1, 2], { x: [3, 4] }] }, {}],
    });
    const document = await withServer(
      (_request, response) => response.end(tricky),
      (base) => read(base),
    );
    expect((document as { conditions: unknown[] }).conditions).toHaveLength(2);
  });

  it.each(["road-conditions-v2", "road-restrictions-v2", "road-speed-cap-v2"])(
    "reads the published snapshot %s",
    async (name) => {
      const body = readFileSync(
        new URL(`../src/__tests__/fixtures/contracts/${name}.json`, import.meta.url),
        "utf8",
      );
      const document = await withServer(
        (_request, response) => response.end(body),
        (base) => read(base),
      );
      expect(document).toEqual(JSON.parse(body));
      expect(document.conditions.length).toBeGreaterThan(0);
    },
  );

  it("refuses more objects and arrays than a snapshot may hold, also inside one row", async () => {
    const body = documentOf(
      `[${Array.from({ length: CONDITIONS_MAX_CONTAINERS }, () => "{}").join(",")}]`,
      1,
    );
    const parse = vi.spyOn(JSON, "parse");
    await withServer(
      (_request, response) => response.end(body),
      (base) =>
        expect(read(base)).rejects.toThrow(
          `conditions feed has more than ${CONDITIONS_MAX_CONTAINERS} objects and arrays`,
        ),
    );
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(0);
  });

  it("holds the field cap of the largest contract row at the row cap", () => {
    const fields = (largestRow.match(/":/g) ?? []).length;
    expect(fields * CONDITIONS_MAX_ROWS).toBeLessThanOrEqual(CONDITIONS_MAX_MEMBERS);
  });

  it("holds the distinct field names of every contract fixture far below the cap", () => {
    const names = new Set<string>();
    for (const file of ["road-conditions-v2", "road-restrictions-v2", "road-speed-cap-v2"]) {
      const text = readFileSync(
        new URL(`../src/__tests__/fixtures/contracts/${file}.json`, import.meta.url),
        "utf8",
      );
      for (const [, name] of text.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)) names.add(name ?? "");
    }
    expect(names.size).toBeGreaterThan(50);
    expect(names.size * 16).toBeLessThanOrEqual(CONDITIONS_MAX_FIELD_NAMES);
  });

  it("refuses many objects of distinct field names, before it parses the text", async () => {
    // Every new field name costs V8 a hidden class and a descriptor array.
    let key = 0;
    const objects = Array.from({ length: Math.floor(CONDITIONS_MAX_MEMBERS / 8) - 1 }, () => {
      const members: string[] = [];
      for (let field = 0; field < 8; field += 1) members.push(`"${(key++).toString(36)}":0`);
      return `{${members.join(",")}}`;
    });
    const body = documentOf(`[${objects.join(",")}]`, 1);
    expect(body.length).toBeLessThanOrEqual(CONDITIONS_JSON_MAX_BYTES);
    const parse = vi.spyOn(JSON, "parse");
    const growth = await withServer(
      (_request, response) => response.end(body),
      (base) =>
        peakHeapGrowth(() =>
          expect(read(base)).rejects.toThrow(
            `conditions feed has more than ${CONDITIONS_MAX_FIELD_NAMES} distinct field names`,
          ),
        ),
    );
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(0);
    expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
  }, 60_000);

  it("reads a million objects of fields drawn from the most distinct names it accepts within the stated heap bound", async () => {
    let seed = 12_345;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed % CONDITIONS_MAX_FIELD_NAMES;
    };
    const objects = Array.from({ length: CONDITIONS_MAX_CONTAINERS - 4 }, () => {
      const first = next();
      const second =
        (first + 1 + (next() % (CONDITIONS_MAX_FIELD_NAMES - 1))) % CONDITIONS_MAX_FIELD_NAMES;
      return `{"${first.toString(36)}":0,"${second.toString(36)}":0}`;
    });
    const body = documentOf(`[${objects.join(",")}]`, 1);
    expect(body.length).toBeLessThanOrEqual(CONDITIONS_JSON_MAX_BYTES);
    const growth = await withServer(
      (_request, response) => response.end(body),
      (base) => peakHeapGrowth(() => read(base)),
    );
    expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
  }, 60_000);

  it("refuses a row of more fields than a snapshot may hold, before it parses the text", async () => {
    const keys: string[] = [];
    let length = 64;
    for (let key = 0; length < CONDITIONS_JSON_MAX_BYTES - 64; key += 1) {
      // Repeated names, so the field count is what refuses it.
      const member = `"${(key % 1_000).toString(36)}":0`;
      keys.push(member);
      length += member.length + 1;
    }
    const body = documentOf(`{${keys.join(",")}}`, 1);
    expect(body.length).toBeLessThanOrEqual(CONDITIONS_JSON_MAX_BYTES);
    const parse = vi.spyOn(JSON, "parse");
    const growth = await withServer(
      (_request, response) => response.end(body),
      (base) =>
        peakHeapGrowth(() =>
          expect(read(base)).rejects.toThrow(
            `conditions feed has more than ${CONDITIONS_MAX_MEMBERS} object fields`,
          ),
        ),
    );
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(0);
    expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
  }, 60_000);

  it("reads a byte-limit snapshot of numbers V8 keeps as heap objects within the stated heap bound", async () => {
    const numbers = Math.floor((CONDITIONS_JSON_MAX_BYTES - 128) / 4);
    const body = documentOf(`[${Array.from({ length: numbers }, () => "0.5").join(",")}]`, 1);
    expect(body.length).toBeLessThanOrEqual(CONDITIONS_JSON_MAX_BYTES);
    const growth = await withServer(
      (_request, response) => response.end(body),
      (base) => peakHeapGrowth(() => read(base)),
    );
    expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
  }, 60_000);

  it("reads the worst snapshot it accepts within the stated heap bound", async () => {
    // Every row as many empty objects as the cap allows, the rest of the byte
    // limit numbers: the most heap a document that passes the checks costs.
    const objects = Math.floor(CONDITIONS_MAX_CONTAINERS / CONDITIONS_MAX_ROWS) - 3;
    const rowBytes = Math.floor((CONDITIONS_JSON_MAX_BYTES - 64) / CONDITIONS_MAX_ROWS) - 1;
    const head = `[${Array.from({ length: objects }, () => "{}").join(",")},[`;
    const zeros = Math.floor((rowBytes - head.length - 2) / 2);
    const row = `${head}${Array.from({ length: zeros }, () => "0").join(",")}]]`;
    const body = documentOf(row, CONDITIONS_MAX_ROWS);
    expect(body.length).toBeLessThanOrEqual(CONDITIONS_JSON_MAX_BYTES);
    const growth = await withServer(
      (_request, response) => response.end(body),
      (base) => peakHeapGrowth(() => read(base)),
    );
    expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
  }, 60_000);
});

describe("the profiles document", () => {
  const profile = (way: number) => ({
    way_id: String(way),
    dir: "f",
    free_flow_kph: 80,
    constrained_kph: 60,
    hourly: Array.from({ length: 168 }, (_, hour) => (hour % 7 === 0 ? null : 50)),
  });

  it("reads a good document, parses it once and keeps its rows as parsed", async () => {
    const body = JSON.stringify([profile(1), profile(2)]);
    const parse = vi.spyOn(JSON, "parse");
    const document = await withServer(
      (_request, response) => response.end(body),
      (base) => readProfilesFrom(base),
    );
    expect(document).toEqual([profile(1), profile(2)]);
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(1);
  });

  it("rejects incomplete or point profile extents instead of treating them as whole ways", async () => {
    const line = {
      from_fraction: 0.1,
      to_fraction: 0.2,
      geometry: [
        [5, 52],
        [5.01, 52],
      ],
    };
    for (const extent of [
      { from_fraction: 0.1 },
      { geometry: line.geometry },
      { ...line, to_fraction: 0.1 },
      {
        ...line,
        geometry: [
          [5, 52],
          [5, 91],
        ],
      },
    ]) {
      await withServer(
        (_request, response) => response.end(JSON.stringify([{ ...profile(1), ...extent }])),
        (base) => expect(readProfilesFrom(base)).rejects.toThrow("not a predicted profile"),
      );
    }
  });

  it("names the first malformed profile", async () => {
    const body = JSON.stringify([profile(1), { ...profile(2), dir: "x" }, {}]);
    await withServer(
      (_request, response) => response.end(body),
      (base) =>
        expect(readProfilesFrom(base)).rejects.toThrow(
          "profiles feed is malformed: not a predicted profile at 1",
        ),
    );
  });

  it("refuses a document over the row cap before it parses the text", async () => {
    const body = `[${Array.from({ length: PROFILES_MAX_ROWS + 1 }, () => "{}").join(",")}]`;
    const parse = vi.spyOn(JSON, "parse");
    await withServer(
      (_request, response) => response.end(body),
      (base) =>
        expect(readProfilesFrom(base)).rejects.toThrow(
          `profiles feed has more than ${PROFILES_MAX_ROWS} profiles`,
        ),
    );
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(0);
  });

  it("holds the row cap of today's profiles inside its byte limit", () => {
    expect(PROFILES_MAX_ROWS * (JSON.stringify(profile(1_000_000_000)).length + 1)).toBeLessThan(
      PROFILES_JSON_MAX_BYTES,
    );
  });

  it("refuses a byte-limit document of empty objects within the stated heap bound", async () => {
    const body = `[${Array.from({ length: Math.floor((PROFILES_JSON_MAX_BYTES - 2) / 3) }, () => "{}").join(",")}]`;
    expect(body.length).toBeLessThanOrEqual(PROFILES_JSON_MAX_BYTES);
    const growth = await withServer(
      (_request, response) => response.end(body),
      (base) =>
        peakHeapGrowth(() => expect(readProfilesFrom(base)).rejects.toThrow(/has more than/)),
    );
    expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
  }, 60_000);

  it("reads the worst document it accepts within the stated heap bound", async () => {
    // Profiles of 1,000 hours, as many as the value cap allows, the hours
    // alternating null and a number V8 keeps as a heap object.
    const hours = 1_000;
    const row = `{"way_id":"1","dir":"f","free_flow_kph":0.5,"constrained_kph":0.5,"hourly":[${Array.from({ length: hours }, (_, hour) => (hour % 2 ? "null" : "0.5")).join(",")}]}`;
    const rows = Math.floor(PROFILES_MAX_ARRAY_VALUES / (hours + 1));
    const body = `[${Array.from({ length: rows }, () => row).join(",")}]`;
    expect(body.length).toBeLessThanOrEqual(PROFILES_JSON_MAX_BYTES);
    const document = await withServer(
      (_request, response) => response.end(body),
      async (base) => {
        let parsed: unknown;
        const growth = await peakHeapGrowth(async () => {
          parsed = await readProfilesFrom(base);
        });
        expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
        return parsed;
      },
    );
    expect(document).toHaveLength(rows);
  }, 60_000);

  it("reads a byte-limit document of profiles with every hour a number within the stated heap bound", async () => {
    const row = `{"way_id":"1","dir":"f","free_flow_kph":0.5,"constrained_kph":0.5,"hourly":[${Array.from({ length: 168 }, () => "0.5").join(",")}]}`;
    const rows = Math.min(
      PROFILES_MAX_ROWS,
      Math.floor((PROFILES_JSON_MAX_BYTES - 2) / (row.length + 1)),
    );
    const body = `[${Array.from({ length: rows }, () => row).join(",")}]`;
    const growth = await withServer(
      (_request, response) => response.end(body),
      (base) => peakHeapGrowth(() => readProfilesFrom(base)),
    );
    expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
  }, 60_000);

  it("parses a byte-limit document of unique strings within the stated heap bound", async () => {
    const strings: string[] = [];
    let length = 32;
    for (let i = 0; length < PROFILES_JSON_MAX_BYTES - 32; i += 1) {
      const value = `"${i.toString(36)}"`;
      strings.push(value);
      length += value.length + 1;
    }
    expect(strings.length).toBeLessThan(PROFILES_MAX_ARRAY_VALUES);
    const body = `[{"hourly":[${strings.join(",")}]}]`;
    const growth = await withServer(
      (_request, response) => response.end(body),
      (base) =>
        peakHeapGrowth(() =>
          expect(readProfilesFrom(base)).rejects.toThrow("not a predicted profile at 0"),
        ),
    );
    expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
  }, 60_000);

  it("accepts 13,000 partial profiles with 36 vertices and two source receipts each", async () => {
    const receipt = {
      id: "test",
      name: "agency",
      url: "https://example.org",
      licence: { id: "CC0", attribution: { name: "agency" } },
      version: 1,
      description: "traffic",
      provider: "agency",
      source: "observed",
      attribution: "agency",
      public: true,
    };
    const row = {
      ...profile(1),
      from_fraction: 0.1,
      to_fraction: 0.9,
      geometry: Array.from({ length: 36 }, (_, i) => [5 + i / 10000, 52]),
      contributors: [receipt, { ...receipt, id: "other" }],
      lineage_version: 1,
      native_sources: ["test", "other"],
      lineage_complete: true,
    };
    const body = JSON.stringify(
      Array.from({ length: 13000 }, (_, i) => ({ ...row, way_id: String(i + 1) })),
    );
    const document = await withServer((_request, response) => response.end(body), readProfilesFrom);
    expect(document).toHaveLength(13000);
  });

  it("bounds profile containers before parsing a single oversized geometry", async () => {
    const body = `[{"geometry":[${"[],".repeat(PROFILES_MAX_CONTAINERS)}[]]}]`;
    const parse = vi.spyOn(JSON, "parse");
    await withServer(
      (_request, response) => response.end(body),
      (base) =>
        expect(readProfilesFrom(base)).rejects.toThrow(
          `profiles feed has more than ${PROFILES_MAX_CONTAINERS} objects and arrays`,
        ),
    );
    expect(parse.mock.calls.some(([text]) => text === body)).toBe(false);
  });

  it("bounds distinct field names independently of total profile fields", async () => {
    const body = JSON.stringify([
      Object.fromEntries(Array.from({ length: CONDITIONS_MAX_FIELD_NAMES + 1 }, (_, i) => [i, 0])),
    ]);
    await withServer(
      (_request, response) => response.end(body),
      (base) => expect(readProfilesFrom(base)).rejects.toThrow("distinct field names"),
    );
  });

  it("refuses excess profile fields before parsing even with repeated names", async () => {
    const body = `[{${'"a":0,'.repeat(PROFILES_MAX_MEMBERS)}"a":0}]`;
    const parse = vi.spyOn(JSON, "parse");
    await withServer(
      (_request, response) => response.end(body),
      (base) =>
        expect(readProfilesFrom(base)).rejects.toThrow(
          `profiles feed has more than ${PROFILES_MAX_MEMBERS} object fields`,
        ),
    );
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(0);
  });

  it("refuses more hourly speeds than the document may hold, before it parses the text", async () => {
    const speeds = Math.floor((PROFILES_JSON_MAX_BYTES - 128) / 4);
    const body = `[{"way_id":"1","dir":"f","free_flow_kph":0,"constrained_kph":0,"hourly":[${Array.from({ length: speeds }, () => "0.5").join(",")}]}]`;
    expect(body.length).toBeLessThanOrEqual(PROFILES_JSON_MAX_BYTES);
    const parse = vi.spyOn(JSON, "parse");
    const growth = await withServer(
      (_request, response) => response.end(body),
      (base) =>
        peakHeapGrowth(() =>
          expect(readProfilesFrom(base)).rejects.toThrow(
            `profiles feed has more than ${PROFILES_MAX_ARRAY_VALUES} array values`,
          ),
        ),
    );
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(0);
    expect(growth).toBeLessThan(FEED_READ_MAX_HEAP_BYTES);
  }, 60_000);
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
    const csv =
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n1,f,50,100,heavy,0,1,\n";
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

describe("optional speed coverage", () => {
  it.each([400, 404, 422])(
    "reads the plain feed once if a provider rejects the query with HTTP %i",
    async (status) => {
      const requests: unknown[] = [];
      const csv = `${SPEED_CSV_HEADER}\n10,f,50,,heavy,0,1,`;
      await withServer(
        (req, res) => {
          requests.push([req.url, req.headers.authorization]);
          if (req.url?.includes("?")) res.writeHead(status).end();
          else res.end(csv);
        },
        async (url) => {
          expect(
            await readSpeedCsv({ url, token: "fixture", timeoutMs: 5000, coverage: true }),
          ).toBe(csv);
          expect(requests).toEqual([
            ["/segments/speed.csv?coverage=1", "Bearer fixture"],
            ["/segments/speed.csv", "Bearer fixture"],
          ]);
        },
      );
    },
  );
  it.each([200, 302, 401, 403, 429, 500])(
    "does not bypass validation, redirects, authorization or provider errors (%i)",
    async (status) => {
      const requests: string[] = [];
      await withServer(
        (req, res) => {
          requests.push(req.url ?? "");
          res.writeHead(status).end("bad header");
        },
        async (url) => {
          await expect(readSpeedCsv({ url, timeoutMs: 5000, coverage: true })).rejects.toThrow(
            "speed feed",
          );
          expect(requests).toEqual(["/segments/speed.csv?coverage=1"]);
        },
      );
    },
  );
});
