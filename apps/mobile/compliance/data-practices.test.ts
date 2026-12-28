import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The registry is the single source of truth for what the installed app does
 * with data. The privacy policy, the store answers, and the permission surface
 * are all derived from it, because three independent descriptions of the same
 * behaviour is three chances to be wrong in different directions.
 *
 * These tests are therefore not schema validation for its own sake. Each one
 * pins a claim somebody could otherwise weaken by editing a JSON file: that a
 * practice which leaves the device names a recipient, that nothing retains data
 * for an unstated length of time, and that "not collected" is never asserted
 * about something that demonstrably travels.
 */

interface Retention {
  kind: "ephemeral" | "bounded" | "account-lifetime" | "until-deleted";
  maxHours?: number;
  note?: string;
}

interface Practice {
  id: string;
  dataType: string;
  source: string;
  leavesDevice: boolean;
  recipient?: string;
  endpoint?: string;
  purpose: string;
  linkedToAccount: boolean;
  retention: Retention;
  shared: "none" | "processor" | "third-party-controller";
  encryptedInTransit?: boolean;
  userControl: string;
  appleLabel: {
    collected: boolean;
    category: string;
    purposes?: string[];
    linkedToIdentity?: boolean;
    usedForTracking?: boolean;
    exemptionReason?: string;
  };
  googleDataSafety: {
    collected: boolean;
    shared: boolean;
    category?: string;
    ephemeral?: boolean;
    optional?: boolean;
    purposes?: string[];
  };
  legalSection: string;
  notes?: string;
}

const registry = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "data-practices.json"), "utf8"),
) as { version: number; practices: Practice[] };

const practices = registry.practices;
const byId = new Map(practices.map((practice) => [practice.id, practice]));

/** Every behaviour a reviewer would look for. A missing row is a missing answer. */
const REQUIRED_PRACTICES = [
  "voice-search-audio",
  "car-search-proximity",
  "precise-location-active-navigation",
  "background-location-active-navigation",
  "route-request-coordinates",
  "reroute-coordinates",
  "shared-arrival",
  "transit-plan-and-refresh",
  "captured-transit-stops",
  "local-alerts",
  "account-and-contact",
  "saved-places-and-settings",
  "saved-journeys",
  "review-keypair",
  "review-shared-signer",
  "published-reviews",
  "diagnostics-export",
  "system-auth-handoff",
  "webview-storage",
  "native-offline-maps",
  "saved-files",
  "map-and-media-providers",
  "store-operational-data",
];

describe("coverage", () => {
  it("covers the required practices without duplicate ids", () => {
    expect(REQUIRED_PRACTICES.filter((id) => !byId.has(id))).toEqual([]);
    expect(byId.size).toBe(practices.length);
  });
});

describe("data practices", () => {
  it.each(practices)("$id has consistent privacy and store disclosures", (practice) => {
    expect(practice.legalSection).toBeTruthy();
    expect(practice.appleLabel.usedForTracking ?? false).toBe(false);

    if (practice.leavesDevice) {
      expect(practice.recipient).toBeTruthy();
      expect(practice.recipient?.toLowerCase()).not.toContain("unclassified");
      expect(practice.recipient?.toLowerCase()).not.toContain("various");
      expect(practice.encryptedInTransit).toBe(true);
      // Apple's real-time processing exception needs a reason.
      if (!practice.appleLabel.collected) {
        expect(practice.appleLabel.exemptionReason ?? practice.notes ?? "").not.toBe("");
      }
    }

    if (practice.retention.kind === "bounded") {
      expect(practice.retention.maxHours).toBeGreaterThan(0);
    }
    const safety = practice.googleDataSafety;
    if (practice.retention.kind === "ephemeral" && safety.collected !== false) {
      expect(safety.ephemeral).toBe(true);
    }
    if (practice.shared === "third-party-controller" && safety.collected !== false) {
      expect(safety.shared).toBe(true);
    }
  });
});

describe("the location story specifically", () => {
  it("keeps navigation fixes on the device", () => {
    for (const id of [
      "precise-location-active-navigation",
      "background-location-active-navigation",
    ]) {
      // This is the claim that makes background location legitimate, and the one
      // a reviewer will check hardest.
      expect(byId.get(id)?.leavesDevice).toBe(false);
    }
  });

  it("bounds the on-device session to a day", () => {
    for (const id of [
      "precise-location-active-navigation",
      "background-location-active-navigation",
      "captured-transit-stops",
    ]) {
      const retention = byId.get(id)?.retention;
      expect(retention?.kind).toBe("bounded");
      expect(retention?.maxHours).toBeLessThanOrEqual(24);
    }
  });

  it("lists location disclosures for search, map requests, routing and explicitly saved or shared trips", () => {
    const sending = practices.filter(
      (practice) => practice.leavesDevice && practice.appleLabel.category.includes("Location"),
    );

    // Every location transmission is a user-initiated request. Only a shared arrival repeats it.
    expect(sending.map((practice) => practice.id).sort()).toEqual([
      "car-search-proximity",
      "map-and-media-providers",
      "reroute-coordinates",
      "route-request-coordinates",
      "saved-journeys",
      "shared-arrival",
      "transit-plan-and-refresh",
    ]);
  });

  it("discloses that a shared arrival names the user and is not kept", () => {
    expect(byId.get("shared-arrival")).toMatchObject({
      linkedToAccount: true,
      retention: { kind: "bounded", maxHours: 24 },
      appleLabel: { collected: true, linkedToIdentity: true },
      googleDataSafety: { collected: true, optional: true },
    });
  });

  it("discloses retained trip coordinates linked to the account", () => {
    expect(byId.get("saved-journeys")).toMatchObject({
      linkedToAccount: true,
      retention: { kind: "account-lifetime" },
      appleLabel: { collected: true, linkedToIdentity: true },
      googleDataSafety: { collected: true, optional: true },
    });
  });

  it("classifies route calculation coordinates as ephemeral", () => {
    for (const id of [
      "route-request-coordinates",
      "reroute-coordinates",
      "transit-plan-and-refresh",
    ]) {
      expect(byId.get(id)?.retention.kind).toBe("ephemeral");
    }
  });
});

describe("account data", () => {
  it("says published reviews are not retracted by account deletion", () => {
    // A public commons is public. Copy claiming otherwise would be false.
    expect(byId.get("published-reviews")?.retention.note).toContain("does not retract");
  });

  it("keeps the auth handoff to two minutes", () => {
    const retention = byId.get("system-auth-handoff")?.retention;

    expect(retention?.kind).toBe("bounded");
    expect((retention?.maxHours ?? 1) * 60).toBeCloseTo(2, 1);
  });
});
