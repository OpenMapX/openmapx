import type { GroundMobileSession } from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import { applySettingsPatch, type SettingsPatch } from "./sessionSettings";
import { groundSessionFixture, groundSettingsFixture, transitSessionFixture } from "./testing";

const NOW = 1_700_000_200_000;

function patched(session: GroundMobileSession, patch: SettingsPatch): GroundMobileSession {
  const next = applySettingsPatch(session, patch, NOW).session;
  if (next.kind !== "ground") throw new Error("not a road trip");
  return next;
}

describe("applySettingsPatch", () => {
  it("changes what the patch names, and nothing else", () => {
    const next = patched(groundSessionFixture(), {
      voiceTiming: "early",
      incidentAlerts: true,
      alightAlertsEnabled: true,
      locale: "de",
    });
    expect(next.payload.startPackage.settings).toEqual(
      groundSettingsFixture({ voiceTiming: "early", incidentAlerts: true }),
    );
    expect(next).toMatchObject({ locale: "de", units: "metric", revision: 2 });
  });

  it("asks about the road ahead again when the driver wants to know more of it", () => {
    const session = groundSessionFixture();
    session.payload.hazardsAsked = { atMs: NOW, bucket: 0 };
    expect(patched(session, { voiceEnabled: false }).payload.hazardsAsked).toBeDefined();
    expect(patched(session, { speedCameraAlerts: true }).payload.hazardsAsked).toBeUndefined();
  });

  it("withdraws the offer of a driver who wants none", () => {
    const session = groundSessionFixture();
    const { startPackage } = session.payload;
    startPackage.settings.fasterRoutes = true;
    startPackage.offer = { offerId: "o1", startPackage, savedSeconds: 400, divergesAtMeters: 900 };
    expect(patched(session, { voiceEnabled: false }).payload.startPackage.offer).toBeDefined();
    expect(patched(session, { fasterRoutes: false }).payload.startPackage.offer).toBeUndefined();
  });

  it("keeps what is no setting of a public transport trip out of it", () => {
    const patch = {
      voiceTiming: "late",
      incidentAlerts: true,
      alightAlertsEnabled: false,
    } as const;
    const { session, effects } = applySettingsPatch(transitSessionFixture(), patch, NOW);
    expect(session.payload.startPackage.settings).toEqual({
      voiceEnabled: true,
      keepScreenOn: true,
      alightAlertsEnabled: false,
    });
    expect(effects.map(({ kind }) => kind)).toEqual(["reconcile-alerts", "publish-snapshot"]);
  });
});
