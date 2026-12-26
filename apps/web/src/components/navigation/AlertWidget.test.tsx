import type { ActiveRouteAlert, RoadAlertType } from "@openmapx/core/navigation";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

import { AlertWidget } from "./AlertWidget";

const alertOf = (
  type: RoadAlertType,
  overrides: Partial<ActiveRouteAlert> = {},
): ActiveRouteAlert => ({ id: `${type}:1`, type, distanceMeters: 120, warn: false, ...overrides });

const shown = (alert: ActiveRouteAlert) => {
  render(<AlertWidget alert={alert} />);
  return screen.getByRole("status").textContent;
};

describe("AlertWidget", () => {
  it.each([
    ["give_way", "alertGiveWay"],
    ["pedestrian_crossing", "alertPedestrianCrossing"],
    ["stop", "alertStop"],
  ] as const)("labels %s and says how far it is", (type, label) => {
    const text = shown(alertOf(type));
    expect(text).toContain(label);
    expect(text).toContain("120");
  });

  it("names the kind of an incident with the delay it causes", () => {
    const text = shown(alertOf("traffic_incident", { eventType: "accident", delaySeconds: 600 }));
    expect(text).toContain("incidentType.accident");
    expect(text).toContain("+10");
  });

  it("leaves out a delay under a minute", () => {
    expect(
      shown(alertOf("traffic_incident", { eventType: "accident", delaySeconds: 59 })),
    ).not.toContain("+");
  });
});
