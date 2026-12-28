import { describe, expect, it } from "vitest";
import { MAX_SAVED_PLACE_CAPTURE_BYTES } from "../../saved-place-contributors";
import {
  MAX_PUBLIC_SHARE_JSON_BYTES,
  MAX_SNAPSHOT_PLACES,
  sharingCreateSchema,
  sharingOperations,
  sharingPublicSchema,
} from "./sharing";

describe("sharing contracts", () => {
  it("owns all twelve operations and preserves public/session distinctions and creation status", () => {
    expect(Object.keys(sharingOperations)).toHaveLength(12);
    expect(sharingOperations.resolvePublicShare.auth).toBe("public");
    expect(Object.values(sharingOperations).filter((v) => v.auth === "session")).toHaveLength(10);
    expect(sharingOperations.createShare.responses).toHaveProperty("201");
    expect(sharingOperations.createShare.responses).not.toHaveProperty("200");
  });
  it("keeps notes and private trip metadata out of public content", () => {
    const place = { name: "Cafe", lat: 1, lng: 2, note: "personal" };
    expect(
      sharingPublicSchema.safeParse({
        type: "list",
        mode: "live",
        name: "List",
        icon: null,
        places: [place],
      }).success,
    ).toBe(false);
    const route = {
      version: 2,
      mode: "driving",
      waypoints: [
        { lat: 1, lng: 2 },
        { lat: 3, lng: 4 },
      ],
    };
    for (const extra of [{ name: "Trip" }, { note: "Mine" }, { userLabel: "Draft" }]) {
      expect(
        sharingCreateSchema.safeParse({ targetType: "route", route: { ...route, ...extra } })
          .success,
      ).toBe(false);
      expect(
        sharingPublicSchema.safeParse({
          type: "route",
          mode: "snapshot",
          route: { ...route, waypoints: [{ lat: 1, lng: 2, ...extra }, route.waypoints[1]] },
        }).success,
      ).toBe(false);
    }
  });
  it("shows of a shared trip what its state needs, and nothing once it is over", () => {
    const shown = (value: object) =>
      sharingPublicSchema.safeParse({ type: "trip", ...value }).success;
    const active = {
      status: "active",
      ownerName: "Robin",
      position: { lat: 1, lng: 2 },
      positionAt: "2026-11-02T09:00:00.000Z",
      destination: { lat: 3, lng: 4 },
      mode: "walking",
      arrivalAt: null,
    };
    const arrivedAt = "2026-11-02T09:30:00.000Z";
    expect(shown({ status: "waiting", ownerName: "Robin" })).toBe(true);
    expect(shown(active)).toBe(true);
    expect(shown({ status: "arrived", ownerName: "Robin", arrivedAt })).toBe(true);
    expect(shown({ status: "ended" })).toBe(true);
    expect(shown({ ...active, revision: 4 })).toBe(false);
    expect(shown({ ...active, status: "arrived", arrivedAt })).toBe(false);
    expect(shown({ status: "ended", ownerName: "Robin" })).toBe(false);
  });
  it("rejects unversioned journeys on both sides of the API", () => {
    const route = {
      mode: "walking",
      waypoints: [
        { lat: 52, lng: 13 },
        { lat: 53, lng: 14 },
      ],
    };
    expect(sharingCreateSchema.safeParse({ targetType: "route", route }).success).toBe(false);
    expect(sharingPublicSchema.safeParse({ type: "route", mode: "snapshot", route }).success).toBe(
      false,
    );
  });
  it("bounds route coordinates, schedules, list sizes and rejects private response fields", () => {
    const route = {
      version: 2,
      waypoints: [
        { lat: 52, lng: 13 },
        { lat: 53, lng: 14 },
      ],
      mode: "walking",
    };
    expect(
      sharingCreateSchema.safeParse({ targetType: "route", route: { ...route, schedules: [null] } })
        .success,
    ).toBe(false);
    expect(
      sharingCreateSchema.safeParse({
        targetType: "route",
        route: {
          ...route,
          schedules: [null, { fixedAt: "2026-10-23T12:00", timeZone: "Europe/Berlin" }],
        },
      }).success,
    ).toBe(true);
    expect(
      sharingCreateSchema.safeParse({
        targetType: "route",
        route: {
          ...route,
          waypoints: [
            { lat: 91, lng: 13 },
            { lat: 53, lng: 14 },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      sharingPublicSchema.safeParse({
        type: "list",
        mode: "live",
        name: "Trip",
        icon: null,
        places: [],
        userId: "owner",
      }).success,
    ).toBe(false);
  });
  it("budgets the maximum saved-place text and captured attribution without truncation", () => {
    // JSON escaping needs at most six bytes per UTF-16 code unit for these bounded strings.
    // Captures are independently bounded by their serialized byte count.
    const perPlace = MAX_SAVED_PLACE_CAPTURE_BYTES + 6 * (500 + 500 + 2000 + 200) + 1024;
    expect(perPlace * MAX_SNAPSHOT_PLACES + 6 * (200 + 50) + 1024).toBeLessThan(
      MAX_PUBLIC_SHARE_JSON_BYTES,
    );
  });
});
