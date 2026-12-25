import type { Alert } from "@motis-project/motis-client";
import { describe, expect, it } from "vitest";
import { appliesBetween, mapMotisAlert, mapMotisAlertSeverity } from "./motis-alerts.js";

const baseAlert: Alert = {
  headerText: "Elevator out of service",
  descriptionText: "Use the stairs at platform 5.",
  severityLevel: "WARNING",
  cause: "MAINTENANCE",
  causeDetail: "Scheduled maintenance",
  url: "https://example.test/alert",
  ttsHeaderText: "Elevator out of service",
  impactPeriod: [{ start: "2026-07-15T09:00:00Z", end: "2026-07-15T18:00:00Z" }],
};

describe("mapMotisAlertSeverity", () => {
  it("maps MOTIS severity levels and defaults to info", () => {
    expect(mapMotisAlertSeverity("SEVERE")).toBe("severe");
    expect(mapMotisAlertSeverity("WARNING")).toBe("warning");
    expect(mapMotisAlertSeverity("INFO")).toBe("info");
    expect(mapMotisAlertSeverity(undefined)).toBe("info");
    expect(mapMotisAlertSeverity("UNKNOWN_SEVERITY")).toBe("info");
  });

  it("warns of a changed service when the feed states no severity", () => {
    expect(mapMotisAlertSeverity(undefined, "REDUCED_SERVICE")).toBe("warning");
    expect(mapMotisAlertSeverity("INFO", "REDUCED_SERVICE")).toBe("info");
    expect(mapMotisAlertSeverity(undefined, "ACCESSIBILITY_ISSUE")).toBe("info");
  });
});

describe("mapMotisAlert", () => {
  it("keeps url, cause, tts and applies the id prefix + providers", () => {
    const alert = mapMotisAlert(baseAlert, {
      idPrefix: "mr:",
      providers: ["motis-rt"],
    });
    expect(alert).toMatchObject({
      id: expect.stringMatching(/^mr:[\da-f]{8}$/),
      providers: ["motis-rt"],
      severity: "warning",
      cause: "MAINTENANCE",
      title: "Elevator out of service",
      description: "Use the stairs at platform 5.",
      ttsTitle: "Elevator out of service",
      url: "https://example.test/alert",
      affectedRouteIds: [],
      affectedStopIds: [],
      activePeriods: [{ start: "2026-07-15T09:00:00Z", end: "2026-07-15T18:00:00Z" }],
    });
  });

  it("prefers the alert code for the id seed and carries affected ids", () => {
    const alert = mapMotisAlert(
      { ...baseAlert, code: "ALERT_42" },
      { idPrefix: "mr:", providers: ["motis-rt"], affectedStopIds: ["ms:koeln"] },
    );
    expect(alert.id).toBe("mr:ALERT_42");
    expect(alert.affectedStopIds).toEqual(["ms:koeln"]);
  });

  it("falls back to effectDetail when effect is absent", () => {
    const alert = mapMotisAlert(
      { ...baseAlert, effect: undefined, effectDetail: "No service" },
      {},
    );
    expect(alert.effect).toBe("No service");
  });

  it("tells alerts without a code apart by their content", () => {
    const id = (change: Partial<Alert>) => mapMotisAlert({ ...baseAlert, ...change }).id;
    expect(id({})).toBe(id({ url: undefined }));
    expect(id({ descriptionText: "<p>Use the stairs at platform 5.</p>" })).toBe(id({}));
    expect(id({ descriptionText: "Use the ramp." })).not.toBe(id({}));
    expect(id({ impactPeriod: [{ start: "2026-08-01T00:00:00Z" }] as never })).not.toBe(id({}));
  });

  it("turns published markup into plain paragraphs", () => {
    const description = (descriptionText: string) =>
      mapMotisAlert({ ...baseAlert, descriptionText }).description;
    expect(
      description(
        '<p style="color:#000">P&#233;riode&nbsp;: d&#232;s 23h.<br><br><b>Dates</b> : <a href="https://example.test">ici</a></p>\n<p>Vers Laplace <RER> &lt;b&gt;</p>',
      ),
    ).toBe("Période : dès 23h.\n\nDates : ici\n\nVers Laplace <RER> <b>");
    expect(description("running fewer trains\nduring peak hours.\n\nPlan ahead.")).toBe(
      "running fewer trains during peak hours.\n\nPlan ahead.",
    );
  });

  it.each([
    ["", "Buses replace trains. Allow more time.", "Buses replace trains.", "Allow more time."],
    ["", "Closed from 13. 12. on", "Closed from 13. 12. on", undefined],
    [
      "Holiday service. Fewer bu…",
      "Holiday service. Fewer buses run.",
      "Holiday service.",
      "Fewer buses run.",
    ],
    ["Lift closed", "Lift closed", "Lift closed", undefined],
    ["Suspended", "Buses replace trains.", "Suspended", "Buses replace trains."],
  ])("titles %j with the text %j", (headerText, descriptionText, title, description) => {
    const alert = mapMotisAlert({ ...baseAlert, headerText, descriptionText });
    expect([alert.title, alert.description]).toEqual([title, description]);
  });

  it("reads the start of the epoch as an open end", () => {
    const alert = mapMotisAlert({
      ...baseAlert,
      impactPeriod: [{ start: "2026-07-15T09:00:00Z", end: "1970-01-01T00:00:00Z" }],
    });
    expect(alert.activePeriods).toEqual([{ start: "2026-07-15T09:00:00Z" }]);
  });
});

describe("appliesBetween", () => {
  const nights = {
    activePeriods: [
      { start: "2026-07-15T22:00:00Z", end: "2026-07-16T02:00:00Z" },
      { start: "2026-07-16T22:00:00Z" },
    ],
  };
  const at = (from: string, to = from) =>
    appliesBetween(nights, Date.parse(`2026-07-${from}Z`), Date.parse(`2026-07-${to}Z`));

  it("compares the time asked for with each period", () => {
    expect(at("15T12:00", "15T21:00")).toBe(false);
    expect(at("15T21:00", "15T23:00")).toBe(true);
    expect(at("16T02:00", "16T03:00")).toBe(false);
    expect(at("30T12:00")).toBe(true);
    expect(appliesBetween({ activePeriods: [] }, 0, 0)).toBe(true);
  });
});
