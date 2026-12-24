import {
  type NavigationSessionSnapshot,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NavigationSessionResumeDialog } from "./NavigationSessionResumeDialog";

const snapshot = {
  route: { distance: 1000, summary: "via Main Street" },
} as NavigationSessionSnapshot;

function renderDialog(
  onResume = vi.fn(),
  onDiscard = vi.fn(),
  route: NavigationSessionSnapshot["route"] = snapshot.route,
  overrides: Partial<NavigationSessionSnapshot> = {},
) {
  return {
    onResume,
    onDiscard,
    ...render(
      <NextIntlClientProvider locale="en" messages={en}>
        <NavigationSessionResumeDialog
          snapshot={{ ...snapshot, route, ...overrides }}
          coverage={{ kind: "route-line-only", packageIds: [] }}
          onResume={onResume}
          onDiscard={onDiscard}
        />
      </NextIntlClientProvider>,
    ),
  };
}

afterEach(() => useNavigationStore.setState({ connectivity: "online" }));

describe("NavigationSessionResumeDialog", () => {
  it("speaks of offline coverage and rerouting only while offline", () => {
    useNavigationStore.setState({ connectivity: "offline" });
    renderDialog();
    const text = screen.getByTestId("navigation-session-resume-dialog").textContent;
    expect(text).toContain("The route line is available, but the local map is not covered here.");
    expect(text).toContain("Offline rerouting is unavailable.");
  });

  it("says nothing about offline use while online", () => {
    renderDialog(vi.fn(), vi.fn(), { distance: 1000 } as NavigationSessionSnapshot["route"]);
    const text = screen.getByTestId("navigation-session-resume-dialog").textContent ?? "";
    expect(text).toContain("Continue guidance where you left off.");
    expect(text).toContain("1.0 km");
    expect(text).not.toMatch(/offline|not covered|not downloaded/i);
  });

  it("names the walk instead of showing the completed drive after parking", () => {
    renderDialog(undefined, undefined, snapshot.route, {
      parkingLeg: true,
      arrivedAtParking: true,
      journey: {
        version: 2,
        mode: "driving",
        waypoints: [
          { lng: 8, lat: 50 },
          { lng: 9, lat: 51, label: "Museum" },
        ],
      },
    });
    const text = screen.getByTestId("navigation-session-resume-dialog").textContent;
    expect(text).toContain("Walk to destination");
    expect(text).toContain("Museum");
    expect(text).not.toContain("via Main Street");
    expect(text).not.toContain("1.0 km");
  });

  it("requires explicit confirmation before resuming", () => {
    const { onResume } = renderDialog();
    expect(onResume).not.toHaveBeenCalled();
    expect(screen.getByTestId("navigation-session-resume-dialog")).toBeDefined();
  });

  it("calls resume and discard actions", () => {
    const { onResume, onDiscard } = renderDialog();
    screen.getByTestId("navigation-session-resume").click();
    screen.getByTestId("navigation-session-discard").click();
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });
});

it("uses the preferred units in the resume prompt", () => {
  const previous = useSettingsStore.getState().units;
  useSettingsStore.setState({ units: "imperial" });
  try {
    renderDialog();
    expect(screen.getByTestId("navigation-session-resume-dialog")).toHaveTextContent("3281 ft");
  } finally {
    useSettingsStore.setState({ units: previous });
  }
});
