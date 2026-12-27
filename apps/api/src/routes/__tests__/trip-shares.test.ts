import { SHARE_TOKEN_PATTERN } from "@openmapx/core/api-contracts";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SERVE_ONLY_UNAVAILABLE } from "../../background-work.js";
import { session } from "../../db/schema.js";
import {
  MAX_TRIP_SHARES,
  resetTripSharesForTests,
  startTripShare,
} from "../../services/trip-shares";
import { buildTestApp } from "../../test/app.js";
import { mockRequireAuth } from "../../test/auth.js";

const authMock = mockRequireAuth("user-1");
vi.mock("../../utils/require-auth.js", () => authMock);

/** The sign-in that shares; no other share link is stored. */
let signedIn = true;
const signInRead = vi.fn();
vi.mock("../../db/index.js", () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (table !== session) return [];
            signInRead();
            return signedIn ? [{ id: "test-session-id" }] : [];
          },
        }),
      }),
    }),
  },
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-11-02T09:00:00.000Z");
const ACTIVE = {
  status: "active",
  position: { lat: 52.5, lng: 13.4 },
  positionAt: "2026-11-02T09:00:00.000Z",
  destination: { lat: 53.5, lng: 10 },
  mode: "driving",
  arrivalAt: "2026-11-02T11:30:00.000Z",
} as const;
const ARRIVED = { status: "arrived", arrivedAt: "2026-11-02T11:31:00.000Z" } as const;
const ENDED = { type: "trip", status: "ended" };

let app: FastifyInstance;
let resetLimits: () => void;

beforeAll(async () => {
  const { sharesRoute, resetShareRateLimitsForTests } = await import("../shares.js");
  resetLimits = resetShareRateLimitsForTests;
  app = await buildTestApp(sharesRoute, { prefix: "/api" });
});
afterAll(async () => {
  await app?.close();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: START });
  resetLimits();
  signedIn = true;
  signInRead.mockClear();
});
afterEach(() => {
  resetTripSharesForTests();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function create() {
  return app.inject({ method: "POST", url: "/api/shares/trips" });
}
async function share(): Promise<{ publishKey: string; token: string }> {
  const res = await create();
  expect(res.statusCode).toBe(201);
  return res.json();
}
async function shareOf(userId: string): Promise<{ publishKey: string; token: string }> {
  const created = await startTripShare({ userId, sessionId: `${userId}-session`, name: "Other" });
  if (typeof created === "string") throw new Error(created);
  return created;
}
function stop(token: string) {
  return app.inject({ method: "DELETE", url: `/api/shares/trips/${token}` });
}
function send(publishKey: string, revision: number, progress: object) {
  return app.inject({
    method: "POST",
    url: "/api/shares/trips/progress",
    payload: { publishKey, revision, progress },
  });
}
function open(token: string) {
  return app.inject({ method: "GET", url: `/api/shares/resolve/${token}` });
}
async function seen(token: string) {
  const res = await open(token);
  return res.statusCode === 200 ? res.json() : res.statusCode;
}

describe("sharing a trip", () => {
  it("shows people with the link exactly the last state", async () => {
    const res = await create();
    expect(res.headers["cache-control"]).toBe("private, no-store");
    const { publishKey, token } = res.json();
    expect(token).toMatch(new RegExp(SHARE_TOKEN_PATTERN));
    expect(Object.keys(res.json()).sort()).toEqual(["publishKey", "token"]);
    const waiting = await open(token);
    expect(waiting.headers["cache-control"]).toBe("no-store");
    expect(waiting.json()).toEqual({ type: "trip", status: "waiting", ownerName: "Test User" });

    const sent = await send(publishKey, 4, ACTIVE);
    expect(sent.json()).toEqual({ ok: true });
    expect(sent.headers["cache-control"]).toBe("no-store");
    expect(await seen(token)).toEqual({ type: "trip", ownerName: "Test User", ...ACTIVE });

    await send(publishKey, 5, ARRIVED);
    expect(await seen(token)).toEqual({ type: "trip", ownerName: "Test User", ...ARRIVED });

    // The arrival was undone, and the trip never had a position.
    await send(publishKey, 6, { status: "waiting" });
    expect(await seen(token)).toEqual(waiting.json());

    // An arrival by public transport can be taken back.
    await send(publishKey, 7, ACTIVE);
    expect(await seen(token)).toMatchObject({ status: "active" });

    await send(publishKey, 8, { status: "ended" });
    expect(await seen(token)).toEqual(ENDED);
  });

  it("keeps the key out of the link", async () => {
    const { publishKey, token } = await share();
    expect(token).not.toContain(publishKey);
    const refused = await send(token, 1, ACTIVE);
    expect(refused.statusCode).toBe(404);
    expect(refused.json()).toMatchObject({ code: "TRIP_SHARE_OVER" });
    expect(await seen(publishKey)).toBe(404);
    expect(await seen(token)).toMatchObject({ status: "waiting" });
  });

  it("ignores an update that is not newer, and ends whenever the key says so", async () => {
    const { publishKey, token } = await share();
    await send(publishKey, 5, ARRIVED);
    for (const revision of [4, 5])
      expect((await send(publishKey, revision, ACTIVE)).statusCode).toBe(200);
    expect(await seen(token)).toMatchObject({ status: "arrived" });

    expect((await send(publishKey, 0, { status: "ended" })).statusCode).toBe(200);
    expect(await seen(token)).toEqual(ENDED);
    expect((await send(publishKey, 9, ACTIVE)).statusCode).toBe(404);
    expect(await seen(token)).toEqual(ENDED);
  });

  it("stops the link that is named, and no other", async () => {
    const { publishKey, token } = await share();
    const other = await shareOf("user-2");
    const unknown = await stop("A".repeat(43));
    const foreign = await stop(other.token);
    expect(unknown.statusCode).toBe(404);
    expect([foreign.statusCode, foreign.json()]).toEqual([404, unknown.json()]);
    expect(await seen(other.token)).toMatchObject({ status: "waiting" });
    expect(await seen(token)).toMatchObject({ status: "waiting" });

    expect((await stop(token)).json()).toEqual({ ok: true });
    expect(await seen(token)).toEqual(ENDED);
    expect((await send(publishKey, 9, ACTIVE)).statusCode).toBe(404);
    expect((await stop(token)).json()).toEqual(unknown.json());
  });

  it("keeps one share for each account", async () => {
    const other = await shareOf("user-2");
    const first = await share();
    await send(first.publishKey, 1, ACTIVE);
    const second = await share();
    expect(await seen(first.token)).toEqual(ENDED);
    expect(await seen(second.token)).toMatchObject({ status: "waiting" });
    expect(await seen(other.token)).toMatchObject({ status: "waiting" });
    await share();
    expect(await seen(first.token)).toBe(404);
  });

  it("refuses more than the server holds, and leaves the account's own share", async () => {
    const { token } = await share();
    for (let i = 1; i < MAX_TRIP_SHARES; i += 1) await shareOf(`other-${i}`);
    const res = await create();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: "TRIP_SHARES_FULL" });
    expect(await seen(token)).toMatchObject({ status: "waiting" });
  });

  it("is gone with the sign-in that made it", async () => {
    const { publishKey, token } = await share();
    signedIn = false;
    const gone = await open(token);
    expect([gone.statusCode, gone.json()]).toEqual([404, (await open("A".repeat(43))).json()]);
    // Forgotten, not only hidden.
    signedIn = true;
    expect(await seen(token)).toBe(404);
    expect((await send(publishKey, 1, ACTIVE)).statusCode).toBe(404);

    const other = await share();
    signedIn = false;
    expect((await send(other.publishKey, 1, ACTIVE)).json()).toMatchObject({
      code: "TRIP_SHARE_OVER",
    });
  });

  it("is not made by a sign-in that has ended, which leaves the share of another device", async () => {
    const other = await shareOf("user-1");
    signedIn = false;
    expect((await create()).statusCode).toBe(401);
    signedIn = true;
    expect(await seen(other.token)).toMatchObject({ status: "waiting" });
  });

  it("shows no more than the first 256 characters of the name", async () => {
    const created = await startTripShare({ userId: "a", sessionId: "b", name: "x".repeat(300) });
    if (typeof created === "string") throw new Error(created);
    expect((await seen(created.token)).ownerName).toBe("x".repeat(256));
  });

  it("does not ask the database about links it does not know", async () => {
    await open("A".repeat(43));
    await send("K".repeat(43), 1, ACTIVE);
    expect(signInRead).not.toHaveBeenCalled();
  });

  it.each([
    ["15 minutes without a first update", [], 15 * MINUTE],
    ["an hour after the last update", [ACTIVE], HOUR],
    ["an hour after the arrival", [ARRIVED], HOUR],
    ["an hour after the end", [ACTIVE, { status: "ended" }], HOUR],
  ])("forgets it %s", async (_when, updates, ms) => {
    const { publishKey, token } = await share();
    for (const [index, progress] of updates.entries()) await send(publishKey, index, progress);
    vi.advanceTimersByTime(ms - 1);
    expect(await seen(token)).toMatchObject({ type: "trip" });
    vi.advanceTimersByTime(1);
    const gone = await open(token);
    expect(gone.statusCode).toBe(404);
    // The same answer as for a link that never existed.
    expect(gone.json()).toEqual((await open("A".repeat(43))).json());
    expect((await send(publishKey, 9, ACTIVE)).statusCode).toBe(404);
  });

  it("shows nothing past its time when the timer is late", async () => {
    const { publishKey, token } = await share();
    await send(publishKey, 1, ACTIVE);
    vi.setSystemTime(START + HOUR);
    expect(await seen(token)).toBe(404);
  });

  it("forgets it a day after it began, whatever comes in", async () => {
    const { publishKey, token } = await share();
    for (let i = 0; i < 48; i += 1) {
      await send(publishKey, i, ACTIVE);
      vi.advanceTimersByTime(HOUR / 2);
    }
    expect(await seen(token)).toBe(404);
  });

  it("refuses updates that say more than a trip shares", async () => {
    const { publishKey, token } = await share();
    for (const extra of [
      { heading: 90 },
      { ownerName: "Mallory" },
      { mode: "flying" },
      { arrivalAt: `2026-11-02T11:30:00.${"0".repeat(200)}Z` },
    ])
      expect((await send(publishKey, 1, { ...ACTIVE, ...extra })).statusCode).toBe(400);
    expect(
      (await send(publishKey, 1, { ...ARRIVED, ...ACTIVE, status: "arrived" })).statusCode,
    ).toBe(400);
    expect((await send(publishKey, 1, { ...ACTIVE, note: "x".repeat(1024) })).statusCode).toBe(413);
    expect(await seen(token)).toMatchObject({ status: "waiting" });
  });

  it("limits each device, and serves another one meanwhile", async () => {
    const { publishKey } = await share();
    const other = await shareOf("user-2");
    for (let i = 0; i < 12; i += 1)
      expect((await send(publishKey, i, ACTIVE)).statusCode).toBe(200);
    const limited = await send(publishKey, 12, ACTIVE);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("5");
    expect((await send(other.publishKey, 1, ACTIVE)).statusCode).toBe(200);
    vi.advanceTimersByTime(20_000);
    expect((await send(publishKey, 13, ACTIVE)).statusCode).toBe(200);
  });

  it("needs no account to send an update", async () => {
    const { publishKey } = await share();
    authMock.requireAuthHook.mockClear();
    expect((await send(publishKey, 1, ACTIVE)).statusCode).toBe(200);
    expect(authMock.requireAuthHook).not.toHaveBeenCalled();
  });

  it("is refused by a process that only serves requests, which knows no shared trip", async () => {
    const { publishKey, token } = await share();
    vi.stubEnv("OPENMAPX_API_SERVE_ONLY", "1");
    for (const res of [
      await create(),
      await stop(token),
      await send(publishKey, 1, { status: "ended" }),
    ]) {
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: SERVE_ONLY_UNAVAILABLE });
    }
  });
});
