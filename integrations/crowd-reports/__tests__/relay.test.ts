import { fakeHttpClient } from "@openmapx/integration-framework/testing";
import { describe, expect, it } from "vitest";
import {
  checkedRelayToken,
  isRecordClass,
  isSafeReportId,
  isSubClaimAction,
  RECORD_CLASSES,
  RELAY_TOKEN_MIN_LENGTH,
  relayContribution,
  SUBCLAIM_ACTIONS,
} from "../relay.js";

const TOKEN = "r".repeat(RELAY_TOKEN_MIN_LENGTH);

describe("checkedRelayToken", () => {
  it("is absent when none is stored or the stored value is blank", () => {
    expect(checkedRelayToken(null)).toBeUndefined();
    expect(checkedRelayToken("  ")).toBeUndefined();
  });

  it("returns a token of at least 32 characters, trimmed", () => {
    expect(checkedRelayToken(` ${TOKEN} `)).toBe(TOKEN);
  });

  it("refuses a stored but shorter token", () => {
    expect(() => checkedRelayToken("short")).toThrow("relay token must be at least 32 characters");
  });
});

describe("relayContribution", () => {
  it("posts through the host client with a bounded JSON-only, no-redirect policy", async () => {
    const http = fakeHttpClient(() => ({ status: 201, headers: {}, body: { id: "abc" } }));
    const result = await relayContribution(http, "POST", "/contrib/reports", {
      body: { alg: "ES256", signature: "sig" },
      base: "https://contrib.example.org",
    });

    expect(http.calls).toHaveLength(1);
    const [call] = http.calls;
    expect(call?.method).toBe("postResponse");
    expect(call?.url).toBe("https://contrib.example.org/contrib/reports");
    expect(call?.body).toEqual({ alg: "ES256", signature: "sig" });
    expect(call?.options).toMatchObject({
      timeoutMs: 10_000,
      maxBytes: 256 * 1024,
      contentTypes: ["application/json"],
      redirect: "error",
    });
    expect(result).toEqual({ status: 201, body: { id: "abc" } });
  });

  it("sends only Accept without a relay token, and the bearer token when one is set", async () => {
    const http = fakeHttpClient(() => ({ status: 200, headers: {}, body: {} }));
    await relayContribution(http, "POST", "/contrib/enroll", {
      base: "https://contrib.example.org",
    });
    await relayContribution(http, "GET", "/contrib/issuer-keys", {
      base: "https://contrib.example.org",
      token: TOKEN,
    });
    expect(http.calls[0]?.options?.headers).toEqual({ Accept: "application/json" });
    expect(http.calls[1]?.options?.headers).toEqual({
      Accept: "application/json",
      Authorization: `Bearer ${TOKEN}`,
    });
  });

  it("propagates a non-2xx upstream status and its JSON body", async () => {
    const http = fakeHttpClient(() => ({ status: 409, headers: {}, body: { error: "duplicate" } }));
    const result = await relayContribution(http, "POST", "/contrib/reports", {
      base: "https://contrib.example.org",
    });
    expect(result).toEqual({ status: 409, body: { error: "duplicate" } });
  });

  it("rejects when the host client refuses the upstream answer", async () => {
    const http = fakeHttpClient(() => {
      throw new Error("integration HTTP response has unexpected content type");
    });
    await expect(
      relayContribution(http, "GET", "/contrib/issuer-keys", {
        base: "https://contrib.example.org",
      }),
    ).rejects.toThrow(/content type/);
  });

  it("uses a body-less GET for reads", async () => {
    const http = fakeHttpClient(() => ({ keys: [] }));
    const result = await relayContribution(http, "GET", "/contrib/issuer-keys", {
      base: "https://contrib.example.org",
    });
    expect(http.calls[0]?.method).toBe("getResponse");
    expect(http.calls[0]?.body).toBeUndefined();
    expect(result).toEqual({ status: 200, body: { keys: [] } });
  });
});

describe("isSubClaimAction", () => {
  it("accepts the allowed actions and rejects anything else", () => {
    for (const a of SUBCLAIM_ACTIONS) expect(isSubClaimAction(a)).toBe(true);
    expect(isSubClaimAction("delete")).toBe(false);
    expect(isSubClaimAction("../admin")).toBe(false);
    expect(isSubClaimAction("")).toBe(false);
  });
});

describe("isRecordClass", () => {
  it("accepts the record classes and rejects anything else", () => {
    for (const c of RECORD_CLASSES) expect(isRecordClass(c)).toBe(true);
    expect(isRecordClass("report")).toBe(false);
    expect(isRecordClass("..")).toBe(false);
    expect(isRecordClass("")).toBe(false);
  });
});

describe("isSafeReportId", () => {
  it("accepts a normal report id", () => {
    expect(isSafeReportId("crowd:key:nonce")).toBe(true);
    expect(isSafeReportId("abc123")).toBe(true);
  });

  it("rejects traversal, slash-bearing, and empty ids", () => {
    expect(isSafeReportId(".")).toBe(false);
    expect(isSafeReportId("..")).toBe(false);
    expect(isSafeReportId("")).toBe(false);
    expect(isSafeReportId("   ")).toBe(false);
    expect(isSafeReportId("a/b")).toBe(false);
    expect(isSafeReportId("a\\b")).toBe(false);
  });
});
