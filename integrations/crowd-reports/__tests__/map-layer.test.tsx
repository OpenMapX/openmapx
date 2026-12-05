// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { getMapClickOwner, pickRegisteredMode } from "@/integration-api/map/mapClickOwnership";
import { act, render } from "@/test";
import CrowdReportsLayer from "../map-layer";
import { useCrowdReportStore } from "../store";

vi.mock("../CrowdApproachPrompt", () => ({ CrowdApproachPrompt: () => null }));
vi.mock("../ReportDialog", () => ({ ReportDialog: () => null }));

afterEach(() => {
  useCrowdReportStore.getState().stopPicking();
});

describe("CrowdReportsLayer", () => {
  it("owns map clicks only while the user is picking a report location", () => {
    const { unmount } = render(<CrowdReportsLayer />);
    expect(getMapClickOwner({})).toBeNull();
    act(() => useCrowdReportStore.getState().startPicking());
    expect(getMapClickOwner({})).toBe("mode:crowd-reports");
    unmount();
    expect(getMapClickOwner({})).toBeNull();
  });

  it("places the report where the map was clicked", () => {
    render(<CrowdReportsLayer />);
    act(() => useCrowdReportStore.getState().startPicking());
    act(() => {
      expect(pickRegisteredMode({}, [8, 50])).toBe(true);
    });
    expect(useCrowdReportStore.getState()).toMatchObject({
      location: [8, 50],
      picking: false,
      open: true,
    });
  });
});
