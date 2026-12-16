import { createServer, type RequestListener } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GERMANY_OUTLINE } from "../../coverage/__tests__/germany-outline";
import type { CoveragePolygon } from "../../coverage/regions";
import { setOsmQueryEngineState } from "../../utils/platform-endpoints";
import { overpassPoiSearch } from "../overpass.service";
import {
  isOverpassRuntimeLimit,
  OverpassRateLimitError,
  OverpassTimeoutError,
  OverpassUnavailableError,
  overpassQuery,
  overpassQuerySafe,
} from "./client";
import {
  clearOsmQueryEngineCooldowns,
  isOsmQueryEngineCoolingDown,
  markOsmQueryEngineUnavailable,
  setOverpassFallbackReporter,
} from "./fallback";

const QUERY = "[out:json];node(1);out;";

beforeEach(() => {
  vi.stubEnv("OVERPASS_URL", "");
  setEngines(true, []);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  setOsmQueryEngineState(null);
  setOverpassFallbackReporter();
  clearOsmQueryEngineCooldowns();
});

describe("overpassQuery", () => {
  it("sends OVERPASS_URL credentials as Basic auth, which fetch refuses in the URL", async () => {
    vi.stubEnv("OVERPASS_URL", "https://mapper:s3cret@overpass.example.org");
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ elements: [] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(overpassQuery(QUERY)).resolves.toMatchObject({ elements: [] });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://overpass.example.org/api/interpreter");
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe(
      `Basic ${Buffer.from("mapper:s3cret").toString("base64")}`,
    );
  });

  it("refuses an answer above the byte ceiling", async () => {
    vi.stubEnv("OVERPASS_URL", "http://overpass.test");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("{}", {
            status: 200,
            headers: { "Content-Length": String(65 * 1024 * 1024) },
          }),
      ),
    );

    await expect(overpassQuery(QUERY)).rejects.toThrow(/Overpass API response too large/);
  });

  it("cancels the active hop without fallback or cooldown", async () => {
    setEngines(true);
    const urls = dispatch(hang);
    const controller = new AbortController();
    const pending = overpassQuery(QUERY, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(urls).toEqual([REGOL]);
    expect(isOsmQueryEngineCoolingDown("regol-server", regolUrl)).toBe(false);
  });

  it("keeps other failures as they are", async () => {
    vi.stubEnv("OVERPASS_URL", "http://overpass.test");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("oops", { status: 500 })));

    await expect(overpassQuery(QUERY)).rejects.toThrow("Overpass API error: 500");
  });
});

/**
 * The page Overpass's osm3s writes, with HTTP 200, when it can't run a
 * query, here with the error openmapx.com's dispatcher gave for a repeated
 * query string while OVERPASS_ALLOW_DUPLICATE_QUERIES was `no`.
 */
const errorPage = (error: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN"
    "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en">
<head>
  <meta http-equiv="content-type" content="text/html; charset=utf-8" lang="en"/>
  <title>OSM3S Response</title>
</head>
<body>

<p>The data included in this document is from www.openstreetmap.org. The data is made available under ODbL.</p>
<p><strong style="color:#FF0000">Error</strong>: ${error} </p>

</body>
</html>
`;
const DUPLICATE_QUERY =
  "runtime error: open64: 0 Success /osm3s_osm_base Dispatcher_Client::request_read_and_idx::duplicate_query";

describe("an answer that is Overpass's error page, not JSON", () => {
  const answer = (body: string) => {
    vi.stubEnv("OVERPASS_URL", "http://overpass.test");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 200 })));
    return overpassQuery(QUERY);
  };

  it("is unavailable when the dispatcher refuses a repeated query, with its text, never a SyntaxError", async () => {
    await expect(answer(errorPage(DUPLICATE_QUERY))).rejects.toMatchObject({
      name: "OverpassUnavailableError",
      detail: DUPLICATE_QUERY,
    });
  });

  it("does not pass a duplicate query on to the public mirror", async () => {
    const urls = dispatch(() => new Response(errorPage(DUPLICATE_QUERY)));
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urls).toEqual([PUBLIC]);
  });

  it("is a timeout or a rate limit when it says so, as the status or remark would", async () => {
    await expect(
      answer(errorPage('runtime error: Query timed out in "query" at line 1 after 26 seconds.')),
    ).rejects.toBeInstanceOf(OverpassTimeoutError);
    await expect(
      answer(
        errorPage(
          "runtime error: open64: 0 Success /osm3s_osm_base Dispatcher_Client::request_read_and_idx::rate_limited",
        ),
      ),
    ).rejects.toBeInstanceOf(OverpassRateLimitError);
  });

  it("keeps any other error's text, decoded, and says when a body is neither JSON nor such a page", async () => {
    await expect(
      answer(errorPage("line 1: parse error: Unknown type &quot;nod&quot;")),
    ).rejects.toThrow('Overpass API error: line 1: parse error: Unknown type "nod"');
    await expect(answer("<p>Bad Gateway</p>")).rejects.toThrow(/neither JSON/);
  });

  it("decodes a numeric entity only when it is a code point, and keeps any other as written", async () => {
    const refused = answer(
      errorPage("line 1: parse error: Unknown type &#110;od near &#99999999; and &#1114112;"),
    );
    await expect(refused).rejects.not.toBeInstanceOf(RangeError);
    await expect(
      answer(
        errorPage("line 1: parse error: Unknown type &#110;od near &#99999999; and &#1114112;"),
      ),
    ).rejects.toThrow(
      "Overpass API error: line 1: parse error: Unknown type nod near &#99999999; and &#1114112;",
    );
    // Tags inside tags are dropped too, however deep.
    await expect(answer(errorPage("runtime error: <b<i>>dis</i>patcher</b>"))).rejects.toThrow(
      "Overpass API unavailable: runtime error: dispatcher",
    );
    // The last code point itself is one.
    await expect(answer(errorPage("parse error: &#1114111;"))).rejects.toThrow(
      `Overpass API error: parse error: ${String.fromCodePoint(0x10ffff)}`,
    );
  });
});

describe("a query that ran out of its limits", () => {
  it("is recognised by Overpass's remark", () => {
    expect(
      isOverpassRuntimeLimit(
        'runtime error: Query timed out in "query" at line 3 after 16 seconds.',
      ),
    ).toBe(true);
    expect(
      isOverpassRuntimeLimit("runtime error: Query run out of memory using about 2048 MB"),
    ).toBe(true);
    expect(isOverpassRuntimeLimit(undefined)).toBe(false);
    expect(isOverpassRuntimeLimit("runtime remark: Timeout is 15 and maxsize is 536870912.")).toBe(
      false,
    );
  });

  it("makes a POI search ask for a smaller area instead of passing partial results off as all", async () => {
    vi.stubEnv("OVERPASS_URL", "http://overpass.test");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          elements: [{ type: "node", id: 1, lat: 1, lon: 1, tags: { name: "A" } }],
          remark: 'runtime error: Query timed out in "query" at line 3 after 16 seconds.',
        }),
      ),
    );

    await expect(overpassPoiSearch(QUERY)).rejects.toBeInstanceOf(OverpassTimeoutError);
  });
});

const regolUrl = "http://openmapx-regol-server:8080";
const overpassUrl = "http://openmapx-overpass:80";
const REGOL = `${regolUrl}/api/interpreter`;
const OVERPASS = `${overpassUrl}/api/interpreter`;
const PUBLIC = "https://overpass-api.de/api/interpreter";
const KUMI = "https://overpass.kumi.systems/api/interpreter";
const localIds = ["regol-server", "overpass"];

function setEngines(allowPublicOverpass: boolean, ids: readonly string[] = localIds) {
  setOsmQueryEngineState({
    selectionVerified: true,
    engines: ids.map((serviceId) => ({
      serviceId,
      url: serviceId === "regol-server" ? regolUrl : `http://openmapx-${serviceId}:80`,
    })),
    allowPublicOverpass,
  });
}

const refused = () =>
  new Response(null, { status: 400, headers: { "X-OSM-Query-Engine": "regol-server" } });
const answered = () => Response.json({ elements: [] });
const failed = (status = 503) => new Response(null, { status });
const hang = (_url: string, { signal }: RequestInit) =>
  new Promise<Response>((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });

function dispatch(reply: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    urls.push(url);
    return reply(url, init);
  });
  return urls;
}

function setOverpass(url: string, allowPublicOverpass: boolean) {
  setOsmQueryEngineState({
    selectionVerified: true,
    engines: [{ serviceId: "overpass", url }],
    allowPublicOverpass,
  });
}

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return { url: `http://127.0.0.1:${address.port}`, close: () => server.close() };
}

describe("the engine chain", () => {
  it.each([
    [307, false],
    [308, true],
  ] as const)(
    "never follows a %i across origins with fallback %s",
    async (status, allowPublicOverpass) => {
      const received: string[] = [];
      const target = await listen((req, res) => {
        received.push(req.method ?? "");
        res.end('{"elements":[]}');
      });
      const local = await listen((_req, res) => {
        res.writeHead(status, { Location: target.url });
        res.end();
      });
      try {
        setOverpass(local.url, allowPublicOverpass);
        await expect(overpassQuery(QUERY)).rejects.toThrow(`Overpass API error: ${status}`);
        expect(received).toEqual([]);
        expect(isOsmQueryEngineCoolingDown("overpass", local.url)).toBe(false);
      } finally {
        local.close();
        target.close();
      }
    },
  );

  it.each([
    ["connection loss", () => Promise.reject(new TypeError("disconnected")), true],
    ["timeout", () => Promise.reject(new DOMException("", "TimeoutError")), true],
    ["408", () => failed(408), true],
    ["502", () => failed(502), true],
    ["503", () => failed(), true],
    ["504", () => failed(504), true],
    ["dispatcher failure", () => new Response(errorPage("runtime error: Dispatcher")), true],
    ["rate limit", () => failed(429), false],
    ["regol refusal", refused, false],
  ] as const)("retries locally on %s and cools down only outages", async (_, failure, cools) => {
    setEngines(true);
    const urls = dispatch((url) => (url === REGOL ? failure() : answered()));
    await overpassQuery(QUERY);
    expect(urls).toEqual([REGOL, OVERPASS]);
    expect(isOsmQueryEngineCoolingDown("regol-server", regolUrl)).toBe(cools);
  });

  it.each([
    ["redirect", () => failed(302)],
    ["duplicate", () => new Response(errorPage(DUPLICATE_QUERY))],
    ["regol refusal", refused],
  ] as const)("keeps a %s local even if Overpass then fails", async (kind, failure) => {
    setEngines(true, kind === "regol refusal" ? [...localIds, "community"] : localIds);
    const urls = dispatch((url) => (url === REGOL ? failure() : failed()));
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urls).toEqual([REGOL, OVERPASS]);
    expect(isOsmQueryEngineCoolingDown("regol-server", regolUrl)).toBe(false);
  });

  it.each([
    ["untagged", ["overpass", "regol-server"], () => failed(400), OVERPASS],
    ["no local Overpass", ["regol-server"], refused, REGOL],
    ["community next", ["regol-server", "community"], refused, REGOL],
    ["Overpass cooling", [...localIds, "community"], refused, REGOL],
  ] as const)("stops at a 400 with %s", async (kind, ids, failure, first) => {
    setEngines(true, ids);
    if (kind === "Overpass cooling") markOsmQueryEngineUnavailable("overpass", overpassUrl);
    const urls = dispatch(failure);
    await expect(overpassQuery(QUERY)).rejects.toThrow(/400/);
    expect(urls).toEqual([first]);
  });

  it.each([
    [400, /400/],
    [429, OverpassRateLimitError],
    [503, OverpassUnavailableError],
  ] as const)("discards a streaming %i without masking the status", async (status, error) => {
    setEngines(false, ["overpass"]);
    let discarded = false;
    const body = new ReadableStream({
      cancel() {
        discarded = true;
        throw new Error("cleanup failed");
      },
    });
    dispatch(() => new Response(body, { status }));
    await expect(overpassQuery(QUERY)).rejects.toThrow(error);
    expect(discarded).toBe(true);
  });

  it("ends the chain on a runtime limit in JSON or HTML", async () => {
    setEngines(true);
    const remark = "runtime error: Query timed out";
    const urls = dispatch(() => Response.json({ elements: [], remark }));
    await expect(overpassQuery(QUERY)).resolves.toHaveProperty("remark");
    expect(urls).toEqual([REGOL]);
    const html = dispatch(() => new Response(errorPage(remark)));
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassTimeoutError);
    expect(html).toEqual([REGOL]);
  });

  it.each([
    "",
    "https://overpass-api.de",
    "http://OVERPASS-API.DE.:8080/api/interpreter",
    "https://user:pass@overpass.kumi.systems:8443/path",
  ])("blocks public operator URLs with the switch off (%s)", async (url) => {
    vi.stubEnv("OVERPASS_URL", url);
    setEngines(false, []);
    const urls = dispatch(answered);
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urls).toEqual([]);
  });

  it("permits a private operator URL with public access off and unverified selection", async () => {
    vi.stubEnv("OVERPASS_URL", "https://maps.example.test");
    setOsmQueryEngineState({ selectionVerified: false, engines: [], allowPublicOverpass: false });
    const urls = dispatch(answered);
    await overpassQuery(QUERY);
    expect(urls).toEqual(["https://maps.example.test/api/interpreter"]);
  });

  it.each([true, false])(
    "blocks a public host labelled local (localOnly %s)",
    async (localOnly) => {
      setOverpass("http://overpass.kumi.systems:80", localOnly);
      const urls = dispatch(answered);
      await expect(overpassQuery(QUERY, { localOnly })).rejects.toBeInstanceOf(
        OverpassUnavailableError,
      );
      expect(urls).toEqual([]);
    },
  );

  it.each([
    [REGOL, false, [REGOL]],
    [PUBLIC, false, [REGOL, PUBLIC]],
    ["reporter", false, [REGOL]],
    [REGOL, true, [REGOL, PUBLIC, KUMI]],
  ] as const)("rechecks public permission during %s (allowed %s)", async (at, allow, expected) => {
    setEngines(true, ["regol-server"]);
    if (at === "reporter") setOverpassFallbackReporter(() => setEngines(false));
    const urls = dispatch((url) => {
      if (url === at) setEngines(allow);
      return failed();
    });
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urls).toEqual(expected);
  });

  it.each([
    [true, false, [REGOL, OVERPASS, PUBLIC, KUMI]],
    [false, false, [REGOL, OVERPASS]],
    [true, true, [REGOL, OVERPASS]],
  ] as const)(
    "tries eligible hops in order then only the primary (public %s, localOnly %s)",
    async (allow, localOnly, expected) => {
      setEngines(allow);
      setOverpassFallbackReporter(() => {
        throw new Error("metrics down");
      });
      const urls = dispatch(() => failed());
      const query = () => overpassQuery(QUERY, { localOnly });
      await expect(query()).rejects.toBeInstanceOf(OverpassUnavailableError);
      expect(urls).toEqual(expected);
      urls.length = 0;
      await expect(query()).rejects.toBeInstanceOf(OverpassUnavailableError);
      expect(urls).toEqual([REGOL]);
    },
  );

  it("skips a cooling local engine until it recovers", async () => {
    vi.useFakeTimers();
    setEngines(true, ["overpass"]);
    const urls = dispatch((url) => (url === OVERPASS ? failed() : answered()));
    await overpassQuery(QUERY);
    await overpassQuery(QUERY);
    vi.advanceTimersByTime(60_000);
    await overpassQuery(QUERY);
    expect(urls).toEqual([OVERPASS, PUBLIC, PUBLIC, OVERPASS, PUBLIC]);
  });

  it("does not cool the replacement URL of a failed engine", async () => {
    setEngines(true, ["overpass"]);
    const replacement = "http://openmapx-overpass:8181";
    const urls = dispatch((url) => {
      if (url !== OVERPASS) return answered();
      setOverpass(replacement, true);
      return failed();
    });
    await overpassQuery(QUERY);
    await overpassQuery(QUERY);
    expect(urls).toEqual([OVERPASS, PUBLIC, `${replacement}/api/interpreter`]);
  });

  it.each([
    [localIds, REGOL, OVERPASS, 10_001],
    [[], PUBLIC, KUMI, 10_001],
    [[], PUBLIC, KUMI, 9_999],
  ] as const)("limits %j to 45 s (%s then %s after %i ms)", async (ids, first, second, delay) => {
    vi.useFakeTimers();
    setEngines(true, ids);
    // The first hop uses 35 s. Only answers within the remaining 10 s can succeed.
    const urls = dispatch((url, init) => {
      if (url === first) return hang(url, init);
      return Promise.race([
        hang(url, init),
        new Promise<Response>((resolve) => setTimeout(() => resolve(answered()), delay)),
      ]);
    });
    const result = overpassQuery(QUERY);
    const outcome =
      delay < 10_000
        ? expect(result).resolves.toHaveProperty("elements")
        : expect(result).rejects.toBeInstanceOf(OverpassUnavailableError);
    await Promise.all([outcome, vi.runAllTimersAsync()]);
    expect(urls).toEqual([first, second]);
    expect(isOsmQueryEngineCoolingDown("regol-server", regolUrl)).toBe(ids.length > 0);
    expect(isOsmQueryEngineCoolingDown("overpass", overpassUrl)).toBe(false);
  });

  it("still cools an outage on a shortened attempt", async () => {
    vi.useFakeTimers();
    setEngines(false);
    const urls = dispatch((url, init) => (url === REGOL ? hang(url, init) : failed()));
    const result = expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    await Promise.all([result, vi.runAllTimersAsync()]);
    expect(urls).toEqual([REGOL, OVERPASS]);
    expect(isOsmQueryEngineCoolingDown("overpass", overpassUrl)).toBe(true);
  });

  it("does not dispatch local-only queries without engines or cancelled safe queries", async () => {
    const urls = dispatch(answered);
    await expect(overpassQuery(QUERY, { localOnly: true })).rejects.toBeInstanceOf(
      OverpassUnavailableError,
    );
    await expect(overpassQuerySafe(QUERY, null, { localOnly: true })).resolves.toBeNull();
    await expect(
      overpassQuerySafe(QUERY, null, { signal: AbortSignal.abort() }),
    ).resolves.toBeNull();
    expect(urls).toEqual([]);
  });

  it.each(["https://overpass-api.de", "http://overpass.test"])(
    "does not add a mirror to %s",
    async (url) => {
      vi.stubEnv("OVERPASS_URL", url);
      const urls = dispatch(() => failed());
      await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
      expect(urls).toEqual([`${url}/api/interpreter`]);
    },
  );

  it.each([
    [REGOL, "openstreetmap"],
    [PUBLIC, "overpass"],
    [KUMI, "overpass-kumi"],
  ])("credits only the answering host %s on POI results", async (host, sourceId) => {
    setEngines(true);
    dispatch((url) =>
      url !== host
        ? failed(502)
        : Response.json({
            elements: [{ type: "node", id: 1, lat: 50, lon: 6, tags: { name: "Station" } }],
            contributors: [{ sourceId: "spoofed" }],
          }),
    );
    const { results } = await overpassPoiSearch(QUERY);
    expect(results[0]?.contributors?.map((row) => row.sourceId)).toEqual([sourceId]);
  });
});

describe("an engine's coverage", () => {
  const GERMANY = GERMANY_OUTLINE;
  const BERLIN = { west: 13.3, south: 52.5, east: 13.5, north: 52.6 };
  const TOKYO = { west: 139.6, south: 35.6, east: 139.8, north: 35.75 };
  const tokyoCafe = { type: "node", id: 7, lat: 35.68, lon: 139.76, tags: { name: "Kissa" } };

  function setCoveredEngines(
    allowPublicOverpass: boolean,
    coverage: readonly CoveragePolygon[] | undefined,
    ids: readonly string[] = ["regol-server"],
  ) {
    setOsmQueryEngineState({
      selectionVerified: true,
      engines: ids.map((serviceId) => ({
        serviceId,
        url: serviceId === "regol-server" ? regolUrl : `http://openmapx-${serviceId}:80`,
        // Only the engine on the extract knows its coverage.
        ...(coverage && serviceId === "regol-server" ? { coverage } : {}),
      })),
      allowPublicOverpass,
    });
  }

  it("skips a Germany-only engine for Tokyo and credits the public instance that answered", async () => {
    setCoveredEngines(true, [GERMANY]);
    const hops: string[] = [];
    setOverpassFallbackReporter((from, to, reason) => hops.push(`${from}>${to}:${reason}`));
    const urls = dispatch((url) =>
      url === PUBLIC ? Response.json({ elements: [tokyoCafe] }) : answered(),
    );

    const { results } = await overpassPoiSearch(QUERY, undefined, TOKYO);

    expect(urls).toEqual([PUBLIC]);
    expect(results.map((result) => result.name)).toEqual(["Kissa"]);
    expect(results[0]?.contributors?.map((row) => row.sourceId)).toEqual(["overpass"]);
    expect(hops).toEqual(["regol-server>overpass-api.de:outside-coverage"]);
  });

  it("follows the extract's boundary: Prague, inside Germany's bounding box, goes to the public instance", async () => {
    setCoveredEngines(true, [GERMANY]);
    const urls = dispatch(answered);
    await overpassQuery(QUERY, { area: [14.42, 50.08] });
    expect(urls).toEqual([PUBLIC]);
  });

  it("goes on to the next enabled engine that may cover the area", async () => {
    setCoveredEngines(false, [GERMANY], ["regol-server", "community"]);
    const urls = dispatch(answered);
    await overpassQuery(QUERY, { area: [139.76, 35.68] });
    expect(urls).toEqual(["http://openmapx-community:80/api/interpreter"]);
  });

  it("takes an empty answer inside the coverage as final", async () => {
    setCoveredEngines(true, [GERMANY]);
    const urls = dispatch(answered);
    await expect(overpassQuery(QUERY, { area: BERLIN })).resolves.toMatchObject({
      elements: [],
    });
    expect(urls).toEqual([REGOL]);
  });

  it.each([
    ["public access is off", false, {}],
    ["the query is local only", true, { localOnly: true }],
  ])(
    "asks no one for an uncovered area when %s, and says it is not covered",
    async (_, allow, options) => {
      setCoveredEngines(allow, [GERMANY]);
      const urls = dispatch(answered);
      await expect(overpassQuery(QUERY, { ...options, area: TOKYO })).rejects.toMatchObject({
        name: "OverpassUnavailableError",
        reason: "outside-coverage",
      });
      await expect(overpassQuerySafe(QUERY, null, { ...options, area: TOKYO })).resolves.toBeNull();
      expect(urls).toEqual([]);
    },
  );

  it.each([
    ["the engine's coverage is unknown", undefined, TOKYO],
    ["the query has no area", [GERMANY], undefined],
  ] as const)("asks the engine as before when %s", async (_, coverage, area) => {
    setCoveredEngines(true, coverage);
    const urls = dispatch(answered);
    await expect(overpassQuery(QUERY, area ? { area } : {})).resolves.toMatchObject({
      elements: [],
    });
    expect(urls).toEqual([REGOL]);
  });
  describe("an area only partly inside the coverage", () => {
    const BORDER = { ...BERLIN, east: 16 };

    it("goes to the next enabled provider first", async () => {
      setCoveredEngines(true, [GERMANY]);
      const hops: string[] = [];
      setOverpassFallbackReporter((from, to, reason) => hops.push(`${from}>${to}:${reason}`));
      const urls = dispatch(answered);
      const answer = await overpassQuery(QUERY, { area: BORDER });
      expect(urls).toEqual([PUBLIC]);
      expect(answer.partial).toBeUndefined();
      expect(hops).toEqual(["regol-server>overpass-api.de:partial-coverage"]);
    });

    it.each([
      ["no other provider is enabled", false, () => answered(), [REGOL]],
      [
        "the public instances are unavailable",
        true,
        (url: string) => (url === REGOL ? answered() : failed(503)),
        [PUBLIC, KUMI, REGOL],
      ],
      [
        "the public instance fails otherwise",
        true,
        (url: string) => (url === REGOL ? answered() : failed(500)),
        [PUBLIC, REGOL],
      ],
    ] as const)(
      "uses the engine's answer, marked incomplete, when %s",
      async (_, allow, reply, expected) => {
        setCoveredEngines(allow, [GERMANY]);
        const urls = dispatch(reply);
        await expect(overpassQuery(QUERY, { area: BORDER })).resolves.toMatchObject({
          elements: [],
          partial: "area",
        });
        expect(urls).toEqual(expected);
      },
    );

    it.each([
      ["a duplicate query", () => new Response(errorPage(DUPLICATE_QUERY))],
      ["a redirect", () => failed(302)],
    ])("asks it after the public instance answers with %s", async (_, publicReply) => {
      setCoveredEngines(true, [GERMANY]);
      const urls = dispatch((url) => (url === REGOL ? answered() : publicReply()));
      await expect(overpassQuery(QUERY, { area: BORDER })).resolves.toMatchObject({
        partial: "area",
      });
      expect(urls).toEqual([PUBLIC, REGOL]);
    });

    it("keeps time for it when the public instance does not answer", async () => {
      vi.useFakeTimers();
      setCoveredEngines(true, [GERMANY]);
      const urls = dispatch((url, init) => (url === REGOL ? answered() : hang(url, init)));
      const result = expect(overpassQuery(QUERY, { area: BORDER })).resolves.toMatchObject({
        partial: "area",
      });
      await Promise.all([result, vi.runAllTimersAsync()]);
      expect(urls).toEqual([PUBLIC, REGOL]);
    });
  });
});
