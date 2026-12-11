import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  observeServerClock,
  resetServerClockForTests,
  serverNow,
  subscribeServerClock,
} from "./serverClock";

const headers = (entries: Record<string, string>) => new Headers(entries);

describe("serverClock", () => {
  beforeEach(() => {
    resetServerClockForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T10:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("is the device clock until a fresh answer is measured", () => {
    expect(serverNow()).toBe(Date.parse("2026-07-15T10:00:00.000Z"));
  });

  it("measures a server two minutes behind the device from a no-store answer", () => {
    const sentAt = Date.now() - 200;
    observeServerClock(
      headers({ "cache-control": "no-store", date: "Wed, 15 Jul 2026 09:57:59 GMT" }),
      sentAt,
      Date.now(),
    );
    // The server's second's midpoint (09:57:59.500) against the round trip's
    // (09:59:59.900): the server is 120.4 s behind.
    expect(serverNow()).toBe(Date.parse("2026-07-15T09:57:59.600Z"));
  });

  it("ignores answers a cache may have kept", () => {
    observeServerClock(
      headers({ "cache-control": "public, max-age=300", date: "Wed, 15 Jul 2026 08:00:00 GMT" }),
      Date.now(),
      Date.now(),
    );
    observeServerClock(headers({ date: "Wed, 15 Jul 2026 08:00:00 GMT" }), Date.now(), Date.now());
    expect(serverNow()).toBe(Date.now());
  });

  it("ignores a missing or malformed Date", () => {
    observeServerClock(headers({ "cache-control": "no-store" }), Date.now(), Date.now());
    observeServerClock(
      headers({ "cache-control": "no-store", date: "not a date" }),
      Date.now(),
      Date.now(),
    );
    expect(serverNow()).toBe(Date.now());
  });

  it("does not mistake a longer directive for no-store", () => {
    observeServerClock(
      headers({ "cache-control": "x-no-store-ish", date: "Wed, 15 Jul 2026 08:00:00 GMT" }),
      Date.now(),
      Date.now(),
    );
    expect(serverNow()).toBe(Date.now());
  });

  const behindTwoMinutes = () =>
    observeServerClock(
      headers({ "cache-control": "no-store", date: "Wed, 15 Jul 2026 09:58:00 GMT" }),
      Date.now(),
      Date.now(),
    );

  it("keeps the server's time when the device clock is corrected afterwards", () => {
    behindTwoMinutes();
    expect(serverNow()).toBe(Date.parse("2026-07-15T09:58:00.500Z"));
    // The device clock is set two minutes back without time passing.
    vi.setSystemTime(new Date("2026-07-15T09:58:00.000Z"));
    vi.advanceTimersByTime(10_000);
    expect(serverNow()).toBe(Date.parse("2026-07-15T09:58:10.500Z"));
  });

  it("follows the device clock when the monotonic clock fell behind it", () => {
    behindTwoMinutes();
    // Asleep: the wall clock moved an hour, the monotonic clock did not.
    vi.setSystemTime(new Date("2026-07-15T11:00:00.000Z"));
    expect(serverNow()).toBe(Date.parse("2026-07-15T10:58:00.500Z"));
  });

  it("tells subscribers when a measurement moves the clock, not on noise", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeServerClock(listener);
    behindTwoMinutes();
    expect(listener).toHaveBeenCalledTimes(1);
    behindTwoMinutes();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    vi.setSystemTime(new Date("2026-07-15T12:00:00.000Z"));
    behindTwoMinutes();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
