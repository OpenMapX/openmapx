import { createServer, type RequestListener } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enablePublicOverpassPolicy, setOsmQueryEngineState } from "../../utils/platform-endpoints";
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
  enablePublicOverpassPolicy();
  useEngines(true, []);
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

  it("passes the caller's cancellation to the request", async () => {
    vi.stubEnv("OVERPASS_URL", "http://overpass.test");
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = init?.signal ?? undefined;
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
    );
    const controller = new AbortController();

    const pending = overpassQuery(QUERY, { signal: controller.signal });
    controller.abort(new Error("caller left"));

    await expect(pending).rejects.toThrow("caller left");
    expect(requestSignal?.aborted).toBe(true);
  });

  it("reports a server that does not answer in time as unavailable, not as a 500", async () => {
    vi.stubEnv("OVERPASS_URL", "http://overpass.test");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError")),
    );

    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
  });

  it("tries the public mirror when the default server is too busy, and gives up if it is too", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("busy", { status: 504 }))
      .mockRejectedValueOnce(new DOMException("The operation timed out.", "TimeoutError"));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("OVERPASS_URL", "");

    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("captures only the actual fallback supplier before acquisition, not a later catalogue or upstream claim", async () => {
    const pending = Promise.withResolvers<Response>();
    const primary = { sourceId: "primary", name: "Unused primary" };
    const fallback = {
      sourceId: "fallback",
      name: "Original fallback",
      publisher: { name: "Original publisher" },
    };
    vi.stubEnv("OVERPASS_URL", "");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("busy", { status: 504 }))
      .mockReturnValueOnce(pending.promise);
    vi.stubGlobal("fetch", fetchMock);
    const work = overpassPoiSearch(QUERY);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fallback.publisher.name = "Changed catalogue";
    pending.resolve(
      new Response(
        JSON.stringify({
          elements: [{ type: "node", id: 1, lat: 50, lon: 6, tags: { name: "Station" } }],
          contributors: [primary],
        }),
      ),
    );
    const result = await work;
    expect(result.results[0]?.contributors?.map((row) => row.sourceId)).toEqual(["overpass-kumi"]);
    expect(result.results[0]?.contributors?.some((row) => row.sourceId === "primary")).toBe(false);
  });

  it.each([502, 503])("maps %s to OverpassUnavailableError", async (status) => {
    vi.stubEnv("OVERPASS_URL", "http://overpass.test");
    const fetchMock = vi.fn().mockResolvedValue(new Response("unavailable", { status }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to kumi on 502 only for the public default", async () => {
    vi.stubEnv("OVERPASS_URL", "");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 502 }))
      .mockResolvedValueOnce(Response.json({ elements: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(overpassQuery(QUERY)).resolves.toMatchObject({ elements: [] });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://overpass.kumi.systems/api/interpreter");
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
    const refused = answer(errorPage(DUPLICATE_QUERY));
    await expect(refused).rejects.toBeInstanceOf(OverpassUnavailableError);
    await expect(answer(errorPage(DUPLICATE_QUERY))).rejects.toThrow(
      `Overpass API unavailable: ${DUPLICATE_QUERY}`,
    );
    await expect(answer(errorPage(DUPLICATE_QUERY))).rejects.not.toBeInstanceOf(SyntaxError);
  });

  it("a busy page from a public server does not move on to another public server", async () => {
    vi.stubEnv("OVERPASS_URL", "");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(errorPage(DUPLICATE_QUERY), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ elements: [] })));
    vi.stubGlobal("fetch", fetchMock);

    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(fetchMock).toHaveBeenCalledOnce();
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
    await expect(answer("<p>Bad Gateway</p>")).rejects.toThrow(
      "Overpass API answered with a body that is neither JSON nor an error page",
    );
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

const REGOL = "http://openmapx-regol-server:8080/api/interpreter";
const OVERPASS = "http://openmapx-overpass:80/api/interpreter";
const PUBLIC = "https://overpass-api.de/api/interpreter";
const KUMI = "https://overpass.kumi.systems/api/interpreter";

/** regol-server first, then overpass, as `auto` orders them. */
function useEngines(allowPublicOverpass = false, ids = ["regol-server", "overpass"]): void {
  const urls: Record<string, string> = {
    "regol-server": "http://openmapx-regol-server:8080",
    overpass: "http://openmapx-overpass:80",
    community: "http://openmapx-community:80",
  };
  setOsmQueryEngineState({
    selectionVerified: true,
    engines: ids.map((serviceId) => ({ serviceId, url: urls[serviceId] ?? "" })),
    allowPublicOverpass,
  });
}

const regolRefusal = () =>
  new Response("unsupported", { status: 400, headers: { "X-OSM-Query-Engine": "regol-server" } });
const answered = () => Response.json({ elements: [] });
const urlsOf = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map((call) => call[0]);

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
    [307, true],
    [308, false],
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
        setOsmQueryEngineState({
          selectionVerified: true,
          engines: [{ serviceId: "overpass", url: local.url }],
          allowPublicOverpass,
        });
        await expect(overpassQuery(QUERY)).rejects.toThrow(`Overpass API error: ${status}`);
        expect(received).toEqual([]);
        expect(isOsmQueryEngineCoolingDown("overpass", local.url)).toBe(false);
      } finally {
        local.close();
        target.close();
      }
    },
  );

  it("a redirect can retry locally but never opens the public leg", async () => {
    useEngines(true);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
      .mockImplementation(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
    expect(isOsmQueryEngineCoolingDown("regol-server", "http://openmapx-regol-server:8080")).toBe(
      false,
    );
  });

  it.each([400, 429, 503])(
    "cancels a discarded streaming %i without masking the status",
    async (status) => {
      useEngines(false, ["overpass"]);
      const cancel = vi.fn(async () => {
        throw new Error("cleanup failed");
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), { status })),
      );
      const expected =
        status === 400
          ? "Overpass API error: 400"
          : status === 429
            ? OverpassRateLimitError
            : OverpassUnavailableError;
      await expect(overpassQuery(QUERY)).rejects.toThrow(expected);
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "a regol refusal cannot go to a community engine (Overpass cooling %s)",
    async (cooling) => {
      useEngines(
        true,
        cooling ? ["regol-server", "overpass", "community"] : ["regol-server", "community"],
      );
      if (cooling) markOsmQueryEngineUnavailable("overpass", "http://openmapx-overpass:80");
      const fetchMock = vi.fn().mockResolvedValueOnce(regolRefusal()).mockResolvedValue(answered());
      vi.stubGlobal("fetch", fetchMock);
      await expect(overpassQuery(QUERY)).rejects.toThrow("Overpass API error: 400");
      expect(urlsOf(fetchMock)).toEqual([REGOL]);
    },
  );

  it("makes local Overpass the terminal attempt after a regol refusal", async () => {
    useEngines(true, ["regol-server", "overpass", "community"]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(regolRefusal())
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(answered());
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
  });

  it.each([
    "",
    "https://overpass-api.de",
    "http://OVERPASS-API.DE.:8080/api/interpreter",
    "https://user:pass@overpass.kumi.systems:8443/path",
  ])("blocks the default and public operator URLs with the switch off (%s)", async (url) => {
    vi.stubEnv("OVERPASS_URL", url);
    useEngines(false, []);
    const dispatch = vi.fn(async () => answered());
    vi.stubGlobal("fetch", dispatch);
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("allows an operator instance even with an unverified empty selection and public access off", async () => {
    vi.stubEnv("OVERPASS_URL", "https://maps.example.test");
    setOsmQueryEngineState({ selectionVerified: false, engines: [], allowPublicOverpass: false });
    const dispatch = vi.fn(async () => answered());
    vi.stubGlobal("fetch", dispatch);
    await overpassQuery(QUERY);
    expect(urlsOf(dispatch)).toEqual(["https://maps.example.test/api/interpreter"]);
  });

  it("rechecks public access even after the reporter runs", async () => {
    useEngines(true, ["overpass"]);
    setOverpassFallbackReporter(() => useEngines(false, ["overpass"]));
    const dispatch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(answered());
    vi.stubGlobal("fetch", dispatch);
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(dispatch)).toEqual([OVERPASS]);
  });

  it.each([true, false])(
    "a public host cannot masquerade as a local engine (localOnly %s)",
    async (localOnly) => {
      setOsmQueryEngineState({
        selectionVerified: true,
        engines: [{ serviceId: "overpass", url: "http://overpass.kumi.systems:80" }],
        allowPublicOverpass: localOnly,
      });
      const dispatch = vi.fn(async () => answered());
      vi.stubGlobal("fetch", dispatch);
      await expect(overpassQuery(QUERY, { localOnly })).rejects.toBeInstanceOf(
        OverpassUnavailableError,
      );
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("a late outage does not cool the replacement URL of the same engine", async () => {
    useEngines(true, ["overpass"]);
    const replacement = "http://openmapx-overpass:8181";
    const dispatch = vi
      .fn()
      .mockImplementationOnce(async () => {
        setOsmQueryEngineState({
          selectionVerified: true,
          engines: [{ serviceId: "overpass", url: replacement }],
          allowPublicOverpass: true,
        });
        return new Response(null, { status: 503 });
      })
      .mockImplementation(async () => answered());
    vi.stubGlobal("fetch", dispatch);
    await overpassQuery(QUERY);
    await overpassQuery(QUERY);
    expect(urlsOf(dispatch)).toEqual([OVERPASS, PUBLIC, `${replacement}/api/interpreter`]);
  });

  it.each([REGOL, PUBLIC])(
    "keeps the public leg enabled if an engine joins during %s",
    async (stopAt) => {
      useEngines(true, ["regol-server"]);
      const fetchMock = vi.fn(async (url: string) => {
        useEngines(true, url === stopAt ? ["regol-server", "overpass"] : ["regol-server"]);
        return new Response(null, { status: 503 });
      });
      vi.stubGlobal("fetch", fetchMock);
      await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
      expect(urlsOf(fetchMock)).toEqual([REGOL, PUBLIC, KUMI]);
    },
  );

  it.each([REGOL, PUBLIC])("rechecks the switch after an in-flight 503 from %s", async (stopAt) => {
    useEngines(true, ["regol-server"]);
    const fetchMock = vi.fn(async (url: string) => {
      if (url === stopAt)
        setOsmQueryEngineState({
          selectionVerified: true,
          engines: [{ serviceId: "regol-server", url: "http://openmapx-regol-server:8080" }],
          allowPublicOverpass: false,
        });
      return new Response(null, { status: 503 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual(stopAt === REGOL ? [REGOL] : [REGOL, PUBLIC]);
  });

  it("falls back from the primary on 503 and cools it down for 60 s", async () => {
    vi.useFakeTimers();
    useEngines();
    const reporter = vi.fn();
    setOverpassFallbackReporter(reporter);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(async () => answered());
    vi.stubGlobal("fetch", fetchMock);

    await overpassQuery(QUERY);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
    expect(reporter).toHaveBeenCalledWith("regol-server", "overpass", "unavailable");
    expect(isOsmQueryEngineCoolingDown("regol-server", "http://openmapx-regol-server:8080")).toBe(
      true,
    );

    await overpassQuery(QUERY);
    expect(urlsOf(fetchMock)[2]).toBe(OVERPASS);
    expect(reporter).toHaveBeenLastCalledWith("regol-server", "overpass", "cooldown");

    await vi.advanceTimersByTimeAsync(60_000);
    await overpassQuery(QUERY);
    expect(urlsOf(fetchMock)[3]).toBe(REGOL);
  });

  it("moves on for a connection error and for 429, and only the first cools down", async () => {
    useEngines();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(answered());
    vi.stubGlobal("fetch", fetchMock);
    await overpassQuery(QUERY);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
    expect(isOsmQueryEngineCoolingDown("regol-server", "http://openmapx-regol-server:8080")).toBe(
      true,
    );

    clearOsmQueryEngineCooldowns();
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(answered());
    await overpassQuery(QUERY);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
    expect(isOsmQueryEngineCoolingDown("regol-server", "http://openmapx-regol-server:8080")).toBe(
      false,
    );
  });

  it("moves on from an error page that says unavailable without cooling the engine down", async () => {
    useEngines();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(errorPage(DUPLICATE_QUERY)))
      .mockResolvedValueOnce(answered());
    vi.stubGlobal("fetch", fetchMock);
    await overpassQuery(QUERY);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
    expect(isOsmQueryEngineCoolingDown("regol-server", "http://openmapx-regol-server:8080")).toBe(
      false,
    );
  });

  it("a regol-server 400 moves on to a local overpass but never to the public leg", async () => {
    useEngines(true);
    const reporter = vi.fn();
    setOverpassFallbackReporter(reporter);
    const fetchMock = vi.fn().mockResolvedValueOnce(regolRefusal()).mockResolvedValue(answered());
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).resolves.toMatchObject({ elements: [] });
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
    expect(reporter).toHaveBeenCalledWith("regol-server", "overpass", "unsupported-query");

    // Without a local overpass the 400 stands, though the public leg is on.
    useEngines(true, ["regol-server"]);
    fetchMock.mockReset().mockResolvedValue(regolRefusal());
    await expect(overpassQuery(QUERY)).rejects.toThrow("Overpass API error: 400");
    expect(urlsOf(fetchMock)).toEqual([REGOL]);

    // Nor does it reach the public leg when the local overpass is unavailable after it.
    useEngines(true);
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(regolRefusal())
      .mockResolvedValue(new Response(null, { status: 503 }));
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
  });

  it("an overpass 400 does not move on", async () => {
    useEngines(true, ["overpass", "regol-server"]);
    const fetchMock = vi.fn().mockResolvedValue(new Response("parse error", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).rejects.toThrow("Overpass API error: 400");
    expect(urlsOf(fetchMock)).toEqual([OVERPASS]);
  });

  it("does not move on a timeout remark, an OverpassTimeoutError page or an AbortError", async () => {
    useEngines(true);
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        elements: [],
        remark: 'runtime error: Query timed out in "query" at line 1 after 25 seconds.',
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).resolves.toHaveProperty("remark");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock
      .mockReset()
      .mockResolvedValue(
        new Response(errorPage('runtime error: Query timed out in "query" at line 1')),
      );
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassTimeoutError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    fetchMock.mockReset().mockImplementation(async (_url: string, init: RequestInit) => {
      controller.abort();
      throw init.signal?.reason;
    });
    await expect(overpassQuery(QUERY, { signal: controller.signal })).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isOsmQueryEngineCoolingDown("regol-server", "http://openmapx-regol-server:8080")).toBe(
      false,
    );
  });

  it("never goes public with the switch off", async () => {
    useEngines(false);
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
    expect(urlsOf(fetchMock).some((url) => /overpass-api\.de|kumi\.systems/.test(url))).toBe(false);
  });

  it("public_hops_logged_and_counted", async () => {
    useEngines(true);
    const reporter = vi.fn();
    setOverpassFallbackReporter(reporter);
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS, PUBLIC, KUMI]);
    expect(reporter.mock.calls).toEqual([
      ["regol-server", "overpass", "unavailable"],
      ["overpass", "overpass-api.de", "unavailable"],
      ["overpass-api.de", "overpass.kumi.systems", "unavailable"],
    ]);
  });

  it("skips cooling-down public hops, and tries only the first engine when everything cools down", async () => {
    useEngines(true);
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    fetchMock.mockClear();
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([REGOL]);
  });

  it("a hop cut short by the chain deadline starts no cooldown, so the next query gives it its full time", async () => {
    vi.useFakeTimers();
    useEngines(false);
    const budgets: Array<[string, number]> = [];
    // regol-server hangs; overpass is healthy but needs 15 s.
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      const started = Date.now();
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            budgets.push([url, Date.now() - started]);
            reject(init.signal?.reason);
          },
          { once: true },
        );
        if (url === OVERPASS) setTimeout(() => resolve(answered()), 15_000);
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    await vi.advanceTimersByTimeAsync(45_000);
    await first;
    expect(budgets).toEqual([
      [REGOL, 35_000],
      [OVERPASS, 10_000],
    ]);
    expect(isOsmQueryEngineCoolingDown("regol-server", "http://openmapx-regol-server:8080")).toBe(
      true,
    );
    expect(isOsmQueryEngineCoolingDown("overpass", "http://openmapx-overpass:80")).toBe(false);

    for (const _query of [2, 3]) {
      fetchMock.mockClear();
      const next = overpassQuery(QUERY);
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(next).resolves.toMatchObject({ elements: [] });
      expect(urlsOf(fetchMock)).toEqual([OVERPASS]);
    }
  });

  it("with every engine cooling down and the public leg on, goes straight to the public leg", async () => {
    vi.useFakeTimers();
    useEngines(true, ["regol-server"]);
    const fetchMock = vi.fn((url: string, init: RequestInit) =>
      url === REGOL
        ? new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            }),
          )
        : Promise.resolve(answered()),
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = overpassQuery(QUERY);
    await vi.advanceTimersByTimeAsync(35_000);
    await expect(first).resolves.toMatchObject({ elements: [] });
    expect(urlsOf(fetchMock)).toEqual([REGOL, PUBLIC]);

    fetchMock.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(overpassQuery(QUERY)).resolves.toMatchObject({ elements: [] });
    expect(urlsOf(fetchMock)).toEqual([PUBLIC]);
  });

  it("with every engine cooling down and no public leg, tries only the first engine", async () => {
    vi.useFakeTimers();
    useEngines(false, ["overpass", "regol-server"]);
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          }),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    // Both engines down: overpass refuses at once, regol-server hangs.
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError("fetch failed");
    });
    const first = expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    await vi.advanceTimersByTimeAsync(35_000);
    await first;
    expect(urlsOf(fetchMock)).toEqual([OVERPASS, REGOL]);
    expect(isOsmQueryEngineCoolingDown("overpass", "http://openmapx-overpass:80")).toBe(true);
    expect(isOsmQueryEngineCoolingDown("regol-server", "http://openmapx-regol-server:8080")).toBe(
      true,
    );

    const reporter = vi.fn();
    setOverpassFallbackReporter(reporter);
    fetchMock.mockClear();
    const second = expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    await vi.advanceTimersByTimeAsync(35_000);
    await second;
    expect(urlsOf(fetchMock)).toEqual([OVERPASS]);
    expect(reporter.mock.calls).toEqual([["regol-server", "overpass", "cooldown"]]);
  });

  it("a busy local engine moves on only to another local engine, never to the public leg", async () => {
    useEngines(true, ["overpass"]);
    const reporter = vi.fn();
    setOverpassFallbackReporter(reporter);
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => new Response(errorPage(DUPLICATE_QUERY)));
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).rejects.toThrow(
      `Overpass API unavailable: ${DUPLICATE_QUERY}`,
    );
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([OVERPASS, OVERPASS]);
    expect(reporter).not.toHaveBeenCalled();
    expect(isOsmQueryEngineCoolingDown("overpass", "http://openmapx-overpass:80")).toBe(false);

    // Busy regol-server, then an unavailable overpass: still no public leg.
    useEngines(true);
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(new Response(errorPage(DUPLICATE_QUERY)))
      .mockResolvedValue(new Response(null, { status: 503 }));
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
  });

  it("a dead dispatcher's error page is an outage: it cools down and may reach the public leg", async () => {
    useEngines(true, ["overpass"]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          errorPage(
            "runtime error: open64: 2 No such file or directory /osm3s_osm_base Dispatcher_Client::1",
          ),
        ),
      )
      .mockResolvedValue(answered());
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).resolves.toMatchObject({ elements: [] });
    expect(urlsOf(fetchMock)).toEqual([OVERPASS, PUBLIC]);
    expect(isOsmQueryEngineCoolingDown("overpass", "http://openmapx-overpass:80")).toBe(true);
  });

  it("a hop cut short by the chain deadline still cools down when it fails for another reason", async () => {
    vi.useFakeTimers();
    useEngines(false);
    const fetchMock = vi.fn((url: string, init: RequestInit) =>
      url === REGOL
        ? new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            }),
          )
        : Promise.resolve(new Response(null, { status: 503 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    await vi.advanceTimersByTimeAsync(35_000);
    await result;
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
    expect(isOsmQueryEngineCoolingDown("overpass", "http://openmapx-overpass:80")).toBe(true);
  });

  it("without engines no chain deadline applies: kumi keeps its full 35 s", async () => {
    vi.useFakeTimers();
    vi.stubEnv("OVERPASS_URL", "");
    setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: true });
    const budgets: Array<[string, number]> = [];
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      const started = Date.now();
      return new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener(
          "abort",
          () => {
            budgets.push([url, Date.now() - started]);
            reject(init.signal?.reason);
          },
          { once: true },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    await vi.advanceTimersByTimeAsync(70_000);
    await result;
    expect(budgets).toEqual([
      [PUBLIC, 35_000],
      [KUMI, 35_000],
    ]);
  });

  it("a reporter that throws does not stop the chain", async () => {
    useEngines();
    setOverpassFallbackReporter(() => {
      throw new Error("metrics down");
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(answered());
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY)).resolves.toMatchObject({ elements: [] });
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
  });

  it("chain deadline caps the total wait at 45 s", async () => {
    vi.useFakeTimers();
    useEngines(true);
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          }),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    let settled = false;
    const result = overpassQuery(QUERY).finally(() => {
      settled = true;
    });
    const rejection = expect(result).rejects.toBeInstanceOf(OverpassUnavailableError);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("localOnly never takes the public leg and makes no request without engines", async () => {
    useEngines(true);
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(overpassQuery(QUERY, { localOnly: true })).rejects.toBeInstanceOf(
      OverpassUnavailableError,
    );
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS]);

    setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: true });
    fetchMock.mockClear();
    await expect(overpassQuery(QUERY, { localOnly: true })).rejects.toBeInstanceOf(
      OverpassUnavailableError,
    );
    await expect(overpassQuerySafe(QUERY, null, { localOnly: true })).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("no engines keeps the existing resolution, kumi only for source default", async () => {
    setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: true });
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    vi.stubEnv("OVERPASS_URL", "");
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([PUBLIC, KUMI]);

    // The rendered container default is the operator's choice: no kumi.
    clearOsmQueryEngineCooldowns();
    fetchMock.mockClear();
    vi.stubEnv("OVERPASS_URL", "https://overpass-api.de");
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual([PUBLIC]);

    fetchMock.mockClear();
    vi.stubEnv("OVERPASS_URL", "http://overpass.test");
    await expect(overpassQuery(QUERY)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(urlsOf(fetchMock)).toEqual(["http://overpass.test/api/interpreter"]);
  });

  it("public hop credits the overpass source through the static contributor map", async () => {
    useEngines(true);
    const element = { type: "node", id: 1, lat: 50, lon: 6, tags: { name: "Station" } };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ elements: [element] }));
    vi.stubGlobal("fetch", fetchMock);
    const viaPublic = await overpassQuery(QUERY);
    expect(urlsOf(fetchMock)).toEqual([REGOL, OVERPASS, PUBLIC]);
    expect(viaPublic.contributors?.map((receipt) => receipt.sourceId)).toEqual(["overpass"]);

    clearOsmQueryEngineCooldowns();
    fetchMock.mockReset().mockResolvedValue(Response.json({ elements: [element] }));
    const local = await overpassQuery(QUERY);
    expect(local.contributors?.map((receipt) => receipt.sourceId)).toEqual(["openstreetmap"]);
  });

  it("POI results name the answering source in their provenance", async () => {
    useEngines(true);
    const element = { type: "node", id: 1, lat: 50, lon: 6, tags: { name: "Station" } };
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => Response.json({ elements: [element] }));
    vi.stubGlobal("fetch", fetchMock);
    const local = await overpassPoiSearch(QUERY);
    expect(local.results[0]?.provenance?.map((row) => row.sourceId)).toEqual(["openstreetmap"]);

    fetchMock
      .mockReset()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ elements: [element] }));
    const viaPublic = await overpassPoiSearch(QUERY);
    expect(viaPublic.results[0]?.provenance?.map((row) => row.sourceId)).toEqual(["overpass"]);
  });

  it("safe queries pass caller cancellation through", async () => {
    useEngines(true);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    controller.abort();
    await expect(overpassQuerySafe(QUERY, null, { signal: controller.signal })).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
