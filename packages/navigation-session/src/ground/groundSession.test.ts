import type { GroundNavigationStartPackage } from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import { groundSessionFixture } from "../testing/groundFixture";
import {
  createGroundPreparingSession,
  locationProfileForMode,
  validateGroundStartPackage,
} from "./groundSession";

const NOW = 1_700_000_100_000;

function startPackage(
  overrides: Partial<GroundNavigationStartPackage> = {},
): GroundNavigationStartPackage {
  const base = groundSessionFixture().payload.startPackage;
  return { ...base, ...overrides } as GroundNavigationStartPackage;
}

function routeWith(overrides: Record<string, unknown>) {
  return { ...startPackage().route, ...overrides };
}

const IDENTITY = {
  sessionId: "session-1",
  locale: "en" as const,
  units: "metric" as const,
  permissionMode: "background" as const,
};

describe("validateGroundStartPackage", () => {
  it.each(["driving", "walking", "cycling", "motorcycle"] as const)(
    "guides and tracks by %s",
    (mode) => {
      expect(locationProfileForMode(mode)).toBe(mode);
      const result = validateGroundStartPackage(
        startPackage({ mode, route: routeWith({ mode }) as never }),
      );

      expect(result.ok).toBe(true);
    },
  );

  it("rejects a route whose own mode disagrees with the requested one", () => {
    const result = validateGroundStartPackage(
      startPackage({ mode: "driving", route: routeWith({ mode: "cycling" }) as never }),
    );

    expect(result).toEqual({ ok: false, code: "mode-mismatch" });
  });

  it("accepts a route without steps, which is guided along without prompts", () => {
    expect(
      validateGroundStartPackage(startPackage({ route: routeWith({ steps: [] }) as never })).ok,
    ).toBe(true);
  });

  it("rejects an alternative for a different mode", () => {
    const result = validateGroundStartPackage(
      startPackage({ alternatives: [routeWith({ mode: "walking" })] as never }),
    );

    expect(result).toEqual({ ok: false, code: "invalid-alternative" });
  });

  it("leaves out what it does not know, such as what was learned about another route", () => {
    const result = validateGroundStartPackage({ ...startPackage(), signalsAlong: [400] });

    expect(result.ok && result.startPackage).not.toHaveProperty("signalsAlong");
  });

  it.each([
    ["a missing package", undefined],
    ["a non-object", "route"],
    ["an empty object", {}],
  ])("rejects %s", (_label, value) => {
    expect(validateGroundStartPackage(value)).toEqual({ ok: false, code: "invalid-package" });
  });

  it("rejects a package that the shared schema refuses", () => {
    expect(validateGroundStartPackage(startPackage({ destinationWaypoints: [] }))).toEqual({
      ok: false,
      code: "invalid-package",
    });
  });
});

describe("createGroundPreparingSession", () => {
  it("starts at revision 1, preparing, with a deterministic engine state", () => {
    const source = startPackage();
    const session = createGroundPreparingSession(source, IDENTITY, NOW);

    expect(session.revision).toBe(1);
    expect(session.status).toBe("preparing");
    expect(session.kind).toBe("ground");
    expect(session.payload.tickState).toEqual({
      offRouteScore: 0,
      lastRerouteAtMs: null,
      rerouteBackoffMs: 0,
      spokenCues: [],
    });

    expect(session.payload.startPackage.routeId).toBe("session-1:route:1");
    expect(session.payload.progress).toBeNull();
    expect(session.lastAcceptedFix).toBeUndefined();
    expect(session.payload.reroute).toEqual({ status: "idle", attempts: 0 });
    expect(session.payload.coasting).toBe(false);
    expect(session.payload.offRoute).toBe(false);
    expect(session.payload.weakGps).toBe(false);
    expect(session.payload.currentSpeedLimit).toBeNull();

    expect(session.cueLedger).toEqual({ spoken: [], events: [] });

    expect(session.startedAtMs).toBe(NOW);
    expect(session.expiresAtMs - session.startedAtMs).toBe(24 * 60 * 60 * 1000);
    source.route.geometry.push([9.99, 49.99]);
    source.destinationWaypoints.push([9.99, 49.99]);
    expect(session.payload.startPackage.route.geometry).toHaveLength(2);
    expect(session.payload.startPackage.destinationWaypoints).toHaveLength(1);
  });

  it("carries the identity it was given", () => {
    const session = createGroundPreparingSession(
      startPackage(),
      { ...IDENTITY, locale: "de", units: "imperial", permissionMode: "foreground-only" },
      NOW,
    );

    expect(session.locale).toBe("de");
    expect(session.units).toBe("imperial");
    expect(session.permissionMode).toBe("foreground-only");
  });
});
