import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.EXTENSION_CATALOG_URL = "https://catalog.example.test/catalog.json";
  process.env.EXTENSION_REVOCATION_URL = "https://catalog.example.test/revocations.json";
});

vi.mock("../../db", () => ({ db: {} }));
// Neither the snapshot nor the store needs Redis.
vi.mock("../../redis", () => ({ redis: null }));
vi.mock("../extension-store-cache", () => ({
  readExtensionSnapshot: async () => null,
  publishExtensionCatalog: async () => undefined,
}));
vi.mock("../extension-catalog-sources", async (original) =>
  (await import("./support/in-memory-catalog-sources")).withInMemorySources(await original()),
);
vi.mock("../extension-policy", async () =>
  (await import("./support/in-memory-catalog-sources")).inMemoryExtensionPolicy(),
);
vi.mock("../extension-revocations", async (original) =>
  (await import("./support/in-memory-revocation-store")).withMemoryRevocationStore(
    await original(),
  ),
);
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));
vi.mock("@openmapx/core/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    safeFetchJson: <T>(url: string, options = {}) =>
      actual.safeFetchJson<T>(url, { ...options, fetchImplementation: globalThis.fetch }),
    safeFetchText: (url: string, options = {}) =>
      actual.safeFetchText(url, { ...options, fetchImplementation: globalThis.fetch }),
  };
});

import { appLogger } from "../app-logger.js";
import {
  ADVISORY_TEXT_MAX_LENGTH,
  advisoryKey,
  advisoryText,
  feedAdvisoryFor,
  parseRevocationFeed,
  readRevocations,
} from "../extension-revocations.js";
import { getKillSwitch } from "../extension-store.js";
import { revocationStore as store } from "./support/in-memory-revocation-store";

/** A revocation document in the format this host reads. */
function feedJson(body: Record<string, unknown>): string {
  return JSON.stringify({ schemaVersion: 1, removed: [], critical: [], ...body });
}

function jsonResponse(status: number, body: string, contentType = "application/json"): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    url: "",
    headers: new Headers({ "content-type": contentType }),
    body: new Response(body).body,
  } as unknown as Response;
}

let fetchSpy: ReturnType<typeof vi.fn>;

function serveFeed(feed: () => Response, catalog: Record<string, unknown> = {}): void {
  fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/revocations.json")) return feed();
    if (url.endsWith("/catalog.json")) {
      return jsonResponse(200, feedJson({ extensions: [], ...catalog }));
    }
    throw new Error(`unexpected request to ${url}`);
  });
  vi.stubGlobal("fetch", fetchSpy);
}

/** How often the revocation feed was asked since the last `serveFeed`. */
function feedRequests(): number {
  return fetchSpy.mock.calls.filter(([input]) =>
    String(input instanceof Request ? input.url : input).endsWith("/revocations.json"),
  ).length;
}

/** The kill switch as admission reads it: always asking the feed. */
const freshKillSwitch = () => getKillSwitch({ maxAgeMs: 0 });

beforeEach(() => {
  store.reset();
  serveFeed(() => jsonResponse(404, "404: Not Found"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("revocation feed", () => {
  it("bounds the wait for a hanging feed to five seconds", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
      fetchSpy.mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason));
          }),
      );
      const finished = vi.fn();
      const read = readRevocations({ maxAgeMs: 0 }).then(finished);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(finished).toHaveBeenCalledOnce();
      await read;
    } finally {
      vi.useRealTimers();
    }
  });

  it("denies the entries a fresh feed lists and reports the data as current", async () => {
    serveFeed(() =>
      jsonResponse(
        200,
        feedJson({
          removed: [{ id: "gone-ext", reason: "abandoned" }],
          critical: [{ id: "bad-ext", reason: "credential theft", maxVersion: "1.2.0" }],
        }),
      ),
    );

    const kill = await freshKillSwitch();

    expect(kill.stale).toBe(false);
    expect(kill.removed.get("gone-ext")).toBe("abandoned");
    expect(kill.critical.get("bad-ext")).toEqual({
      reason: "credential theft",
      maxVersion: "1.2.0",
    });
  });

  it("treats an empty list as current rather than stale", async () => {
    serveFeed(() => jsonResponse(200, feedJson({ removed: [], critical: [] })));

    const kill = await freshKillSwitch();

    expect(kill.stale).toBe(false);
    expect(kill.removed.size).toBe(0);
    expect(kill.critical.size).toBe(0);
  });

  it("reports a missing feed as stale with nothing revoked when no snapshot exists", async () => {
    serveFeed(() => jsonResponse(404, "404: Not Found"));

    const kill = await freshKillSwitch();

    expect(kill.stale).toBe(true);
    expect(kill.checkedAtMs).toBeNull();
    expect(kill.removed.size).toBe(0);
    expect(kill.critical.size).toBe(0);
  });

  it("keeps denying from the last good snapshot when the feed later disappears", async () => {
    serveFeed(() =>
      jsonResponse(200, feedJson({ critical: [{ id: "bad-ext", reason: "advisory" }] })),
    );
    await freshKillSwitch();

    serveFeed(() => jsonResponse(404, "404: Not Found"));
    const kill = await freshKillSwitch();

    expect(kill.stale).toBe(true);
    expect(kill.critical.get("bad-ext")?.reason).toBe("advisory");
  });

  it.each([
    ["unparseable JSON", "{not json"],
    ["a list instead of an object", "[]"],
    ["a null document", "null"],
    ["a denial list that is not a list", feedJson({ removed: "bad-ext" })],
    ["an entry without an id", feedJson({ removed: [{ reason: "no id" }] })],
    ["an entry whose id is not text", feedJson({ critical: [{ id: 7 }] })],
    ["an entry whose reason is not text", feedJson({ removed: [{ id: "a", reason: 1 }] })],
    ["a document without a format version", JSON.stringify({ removed: [], critical: [] })],
    ["a later format version", feedJson({ schemaVersion: 2, removed: [] })],
    ["a format version given as text", feedJson({ schemaVersion: "1", removed: [] })],
    [
      "a maxVersion that is not a semantic version",
      feedJson({ critical: [{ id: "a", reason: "r", maxVersion: "1.2" }] }),
    ],
  ])("never reads %s as an empty feed", async (_name, body) => {
    serveFeed(() => jsonResponse(200, body));

    const kill = await freshKillSwitch();

    expect(kill.stale).toBe(true);
    expect(store.writes).toHaveLength(0);
  });

  it.each([{ removed: [] }, { critical: [] }, {}])(
    "keeps both kinds of denial when lists are missing from %j",
    async (lists) => {
      serveFeed(() =>
        jsonResponse(200, feedJson({ removed: [{ id: "gone" }], critical: [{ id: "bad" }] })),
      );
      await freshKillSwitch();
      const incomplete = { schemaVersion: 1, ...lists };
      expect(parseRevocationFeed(incomplete)).toEqual({ ok: false, reason: "invalid_list" });
      serveFeed(() => jsonResponse(200, JSON.stringify(incomplete)));
      const kill = await freshKillSwitch();
      expect(kill.stale).toBe(true);
      expect(kill.removed.has("gone")).toBe(true);
      expect(kill.critical.has("bad")).toBe(true);
    },
  );

  it("keeps the last good snapshot when a later feed is malformed", async () => {
    serveFeed(() =>
      jsonResponse(200, feedJson({ removed: [{ id: "gone-ext", reason: "abandoned" }] })),
    );
    await freshKillSwitch();

    serveFeed(() => jsonResponse(200, feedJson({ removed: [{ id: 7 }] })));
    const kill = await freshKillSwitch();

    expect(kill.stale).toBe(true);
    expect(kill.removed.get("gone-ext")).toBe("abandoned");
  });

  describe("several advisories for one extension", () => {
    const allVersions = { id: "bad-ext", reason: "every version" };
    const upTo = (maxVersion: string) => ({
      id: "bad-ext",
      reason: `to ${maxVersion}`,
      maxVersion,
    });

    it.each([
      ["the catalog denies every version, the feed a range", [allVersions], [upTo("0.0.1")]],
      ["the feed denies every version, the catalog a range", [upTo("0.0.1")], [allVersions]],
    ])("keeps the unbounded denial when %s", async (_name, catalogCritical, feedCritical) => {
      serveFeed(() => jsonResponse(200, feedJson({ critical: feedCritical })), {
        critical: catalogCritical,
      });

      const kill = await freshKillSwitch();

      expect(kill.critical.get("bad-ext")).toEqual({ reason: "every version" });
    });

    it.each([
      ["catalog first", [upTo("2.0.0")], [upTo("1.0.0")]],
      ["feed first", [upTo("1.0.0")], [upTo("2.0.0")]],
    ])("keeps the higher bound (%s)", async (_name, catalogCritical, feedCritical) => {
      serveFeed(() => jsonResponse(200, feedJson({ critical: feedCritical })), {
        critical: catalogCritical,
      });

      const kill = await freshKillSwitch();

      expect(kill.critical.get("bad-ext")?.maxVersion).toBe("2.0.0");
    });

    it.each([
      ["unbounded first", [allVersions, upTo("0.0.1")]],
      ["unbounded last", [upTo("0.0.1"), allVersions]],
    ])("keeps the widest entry within one document (%s)", async (_name, critical) => {
      serveFeed(() => jsonResponse(200, feedJson({ critical })));

      const kill = await freshKillSwitch();

      expect(kill.critical.get("bad-ext")).toEqual({ reason: "every version" });
    });
  });

  it("denies from the stored copy without Redis while the feed cannot be read", async () => {
    await store.write({ removed: [["gone-ext", "abandoned"]], critical: [] }, 1_000);
    serveFeed(() => {
      throw new Error("offline");
    });

    const kill = await freshKillSwitch();

    expect(kill).toMatchObject({ stale: true, checkedAtMs: 1_000 });
    expect(kill.removed.get("gone-ext")).toBe("abandoned");
  });

  it("recovers to current data once the feed is published", async () => {
    serveFeed(() => jsonResponse(404, "404: Not Found"));
    expect((await freshKillSwitch()).stale).toBe(true);

    serveFeed(() => jsonResponse(200, feedJson({ removed: [], critical: [] })));
    expect((await freshKillSwitch()).stale).toBe(false);
  });

  it("ignores keys it does not know, at the top and on an entry", () => {
    expect(
      parseRevocationFeed({
        schemaVersion: 1,
        generatedAt: "2027-01-01T00:00:00Z",
        removed: [{ id: "gone-ext", reason: "abandoned", advisoryUrl: "https://example.test/a" }],
        critical: [{ id: "bad-ext", reason: "advisory", maxVersion: "1.2.0", severity: "high" }],
      }),
    ).toEqual({
      ok: true,
      document: {
        removed: [["gone-ext", "abandoned"]],
        critical: [["bad-ext", { reason: "advisory", maxVersion: "1.2.0" }]],
      },
    });
  });

  it("names why a document cannot be read", () => {
    expect(parseRevocationFeed("<html>moved</html>")).toEqual({
      ok: false,
      reason: "not_an_object",
    });
    expect(parseRevocationFeed({ schemaVersion: 2, removed: [] })).toEqual({
      ok: false,
      reason: "schema_version",
    });
    expect(parseRevocationFeed({ schemaVersion: 1, critical: {} })).toEqual({
      ok: false,
      reason: "invalid_list",
    });
  });

  it("keeps the last good snapshot when the feed announces another schemaVersion", async () => {
    serveFeed(() =>
      jsonResponse(200, feedJson({ critical: [{ id: "bad-ext", reason: "advisory" }] })),
    );
    await readRevocations({ maxAgeMs: 0, store });
    serveFeed(() => jsonResponse(200, JSON.stringify({ schemaVersion: 2, denied: [] })));
    const read = await readRevocations({ maxAgeMs: 0, store });
    expect(read.stale).toBe(true);
    expect(read.document.critical).toEqual([["bad-ext", { reason: "advisory" }]]);
    expect(store.writes).toHaveLength(1);
  });

  it("keeps the last good snapshot when the feed answers with an HTML page", async () => {
    await store.write({ removed: [["gone-ext", "abandoned"]], critical: [] }, 1_000);
    serveFeed(() => jsonResponse(200, "<html><body>moved</body></html>", "text/html"));
    const read = await readRevocations({ maxAgeMs: 0, store });
    expect(read.stale).toBe(true);
    expect(read.document.removed).toEqual([["gone-ext", "abandoned"]]);
    expect(read.fetchedAtMs).toBe(1_000);
    expect(store.writes).toHaveLength(1);
  });

  it("still denies from a snapshot that is a year old", async () => {
    await store.write(
      { removed: [], critical: [["bad-ext", { reason: "advisory" }]] },
      Date.UTC(2026, 0, 1),
    );
    serveFeed(() => jsonResponse(503, "unavailable"));
    const read = await readRevocations({ maxAgeMs: 0, store, nowMs: Date.UTC(2027, 0, 1) });
    expect(read.document.critical).toHaveLength(1);
    expect(read.stale).toBe(true);
  });

  it("replaces the snapshot with a readable answer, lifting a revocation withdrawn upstream", async () => {
    await store.write(
      { removed: [["gone-ext", "abandoned"]], critical: [["bad-ext", { reason: "advisory" }]] },
      1_000,
    );
    serveFeed(() => jsonResponse(200, feedJson({ removed: [], critical: [] })));
    const read = await readRevocations({ maxAgeMs: 0, store, nowMs: 5_000 });
    expect(read).toMatchObject({ stale: false, changed: true, fetchedAtMs: 5_000 });
    expect(read.document).toEqual({ removed: [], critical: [] });
    expect(store.writes.at(-1)).toEqual({
      document: { removed: [], critical: [] },
      fetchedAtMs: 5_000,
    });
  });

  it("says nothing changed when the feed answers with the stored document again", async () => {
    const body = feedJson({ removed: [{ id: "gone-ext", reason: "abandoned" }] });
    serveFeed(() => jsonResponse(200, body));
    expect((await readRevocations({ maxAgeMs: 0, store })).changed).toBe(true);
    expect((await readRevocations({ maxAgeMs: 0, store })).changed).toBe(false);
  });

  it("does not fetch while the stored copy is young enough", async () => {
    const now = Date.now();
    await store.write({ removed: [], critical: [] }, now - 1_000);
    const read = await readRevocations({ maxAgeMs: 3_600_000, store, nowMs: now });
    expect(feedRequests()).toBe(0);
    expect(read.fetchedAtMs).toBe(now - 1_000);
  });

  it("does not ask a failing feed again within the same period", async () => {
    serveFeed(() => jsonResponse(503, "unavailable"));
    await readRevocations({ maxAgeMs: 3_600_000, store, nowMs: 0 });
    await readRevocations({ maxAgeMs: 3_600_000, store, nowMs: 60_000 });
    expect(feedRequests()).toBe(1);
    const later = await readRevocations({ maxAgeMs: 3_600_000, store, nowMs: 3_600_001 });
    expect(feedRequests()).toBe(2);
    expect(later.lastAttemptAtMs).toBe(3_600_001);
  });

  it("never fetches when asked for the stored copy only", async () => {
    await readRevocations({ maxAgeMs: Number.POSITIVE_INFINITY, store });
    expect(feedRequests()).toBe(0);
  });

  it("says nothing could be verified, without throwing, when neither the database nor the feed can be read", async () => {
    store.failure = new Error("database gone");
    serveFeed(() => jsonResponse(503, "unavailable"));
    const read = await readRevocations({ maxAgeMs: 0, store });
    expect(read).toMatchObject({ stale: true, fetchedAtMs: null, unverified: true });
    expect(read.document).toEqual({ removed: [], critical: [] });
  });

  it("takes a readable feed answer when only the database cannot be read", async () => {
    store.failure = new Error("database gone");
    serveFeed(() =>
      jsonResponse(200, feedJson({ removed: [{ id: "gone-ext", reason: "abandoned" }] })),
    );
    const read = await readRevocations({ maxAgeMs: 0, store });
    expect(read).toMatchObject({ stale: false, unverified: false });
    expect(read.document.removed).toEqual([["gone-ext", "abandoned"]]);
  });

  it("tells a feed that was never read apart from a database that cannot be read", async () => {
    serveFeed(() => jsonResponse(503, "unavailable"));
    expect(await freshKillSwitch()).toMatchObject({ stale: true, unverified: false });
    store.failure = new Error("database gone");
    expect(await freshKillSwitch()).toMatchObject({ stale: true, unverified: true });
  });

  it("logs once per check why a feed answer was refused, without its content", async () => {
    const logged = vi.spyOn(appLogger, "add");
    serveFeed(() =>
      jsonResponse(200, JSON.stringify({ schemaVersion: 2, secret: "body-content" })),
    );
    await readRevocations({ maxAgeMs: 0, store });
    const refusals = logged.mock.calls.filter(([entry]) =>
      entry.message.startsWith("Extension revocation feed is not a document"),
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.[0].metadata).toMatchObject({ refusalReason: "schema_version" });
    expect(JSON.stringify(refusals[0]?.[0])).not.toContain("body-content");
  });

  it("keeps the denial and the key of an overlong reason, and shows a bounded text without control characters", async () => {
    // A line separator and a right-to-left override, beside the C0 and C1 controls.
    const reordering = String.fromCodePoint(0x2028, 0x202e, 0x9b);
    const reason = `stolen\u0007 keys\u001b[31m${reordering}\n${"x".repeat(5000)}`;
    serveFeed(() =>
      jsonResponse(
        200,
        feedJson({
          removed: [{ id: "gone-ext", reason }],
          critical: [{ id: "bad-ext", reason, maxVersion: "1.2.0" }],
        }),
      ),
    );

    const kill = await freshKillSwitch();
    // The feed's own copy keeps the reason as given: the key is computed from it.
    const { document } = await readRevocations({ maxAgeMs: Number.POSITIVE_INFINITY });
    expect(document.critical).toEqual([["bad-ext", { reason, maxVersion: "1.2.0" }]]);
    expect(document.removed).toEqual([["gone-ext", reason]]);
    const advisory = feedAdvisoryFor(document, "bad-ext", "1.0.0");
    expect(advisory?.key).toBe(advisoryKey("critical", "bad-ext", { reason, maxVersion: "1.2.0" }));

    for (const text of [
      kill.removed.get("gone-ext"),
      kill.critical.get("bad-ext")?.reason,
      advisory?.reason,
    ]) {
      expect(text).toBe(advisoryText(reason));
      expect(Array.from(text ?? "")).toHaveLength(ADVISORY_TEXT_MAX_LENGTH);
      expect(text?.startsWith("stolen keys [31m xxx")).toBe(true);
      expect(text?.endsWith("x…")).toBe(true);
    }
    expect(kill.critical.get("bad-ext")?.maxVersion).toBe("1.2.0");
  });

  it("leaves a short, plain reason as it is", () => {
    expect(advisoryText("credential theft")).toBe("credential theft");
    expect(advisoryText("x".repeat(ADVISORY_TEXT_MAX_LENGTH))).toHaveLength(
      ADVISORY_TEXT_MAX_LENGTH,
    );
    expect(advisoryText("")).toBe("");
  });

  it("gives a changed reason or bound a different advisory key", () => {
    const a = advisoryKey("critical", "bad-ext", { reason: "advisory", maxVersion: "1.2.0" });
    expect(advisoryKey("critical", "bad-ext", { reason: "advisory", maxVersion: "1.2.0" })).toBe(a);
    expect(
      advisoryKey("critical", "bad-ext", { reason: "advisory", maxVersion: "1.3.0" }),
    ).not.toBe(a);
    expect(advisoryKey("critical", "bad-ext", { reason: "advisory" })).not.toBe(a);
    expect(advisoryKey("critical", "bad-ext", { reason: "other", maxVersion: "1.2.0" })).not.toBe(
      a,
    );
    expect(advisoryKey("removed", "bad-ext", { reason: "advisory", maxVersion: "1.2.0" })).not.toBe(
      a,
    );
    expect(a).toBe(
      createHash("sha256")
        .update(JSON.stringify(["critical", "bad-ext", "1.2.0", "advisory"]))
        .digest("hex"),
    );
    expect(advisoryKey("critical", "bad-ext", { reason: "advisory" })).toBe(
      createHash("sha256")
        .update(JSON.stringify(["critical", "bad-ext", null, "advisory"]))
        .digest("hex"),
    );
  });
});
