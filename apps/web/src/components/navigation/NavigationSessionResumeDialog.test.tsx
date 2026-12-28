import { type JourneyIntent, useNavigationStore, useSettingsStore } from "@openmapx/core";
import type { MobileNavigationSession } from "@openmapx/core/navigation";
import { en } from "@openmapx/i18n";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { groundSessionFixture, transitSessionFixture } from "@openmapx/navigation-session/testing";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { offerOf } from "@/lib/navigation/trip/tripCheckpoint";
import { NavigationSessionResumeDialog } from "./NavigationSessionResumeDialog";

type GroundSession = ReturnType<typeof groundSessionFixture>;

/** A saved drive of a kilometre. */
function savedDrive(
  startPackage: Partial<GroundSession["payload"]["startPackage"]> = {},
  status: GroundSession["status"] = "active",
): GroundSession {
  const session = groundSessionFixture({ status });
  const { route } = session.payload.startPackage;
  Object.assign(session.payload.startPackage, {
    route: { ...route, distance: 1000, summary: "via Main Street" },
    ...startPackage,
  });
  return session;
}

function renderDialog(session: MobileNavigationSession = savedDrive()) {
  const onResume = vi.fn();
  const onDiscard = vi.fn();
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <NavigationSessionResumeDialog
        offer={offerOf({ ownerId: null, session })}
        coverage={{ kind: "route-line-only", packageIds: [] }}
        onResume={onResume}
        onDiscard={onDiscard}
      />
    </NextIntlClientProvider>,
  );
  return { onResume, onDiscard };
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
    const { route } = savedDrive().payload.startPackage;
    renderDialog(savedDrive({ route: { ...route, summary: undefined } }));
    const text = screen.getByTestId("navigation-session-resume-dialog").textContent ?? "";
    expect(text).toContain("Continue guidance where you left off.");
    expect(text).toContain("1.0 km");
    expect(text).not.toMatch(/offline|not covered|not downloaded/i);
  });

  it("names the walk instead of showing the completed drive after parking", () => {
    const journey: JourneyIntent = {
      version: 2,
      mode: "driving",
      waypoints: [
        { lng: 8, lat: 50 },
        { lng: 9, lat: 51, label: "Museum" },
      ],
    };
    renderDialog(savedDrive({ parkingLeg: true, journey }, "arrived"));
    const text = screen.getByTestId("navigation-session-resume-dialog").textContent;
    expect(text).toContain("Walk to destination");
    expect(text).toContain("Museum");
    expect(text).not.toContain("via Main Street");
    expect(text).not.toContain("1.0 km");
  });

  it("names the destination of a public transport trip", () => {
    const session = transitSessionFixture();
    const { itinerary } = session.payload.startPackage as unknown as { itinerary: TripItinerary };
    renderDialog(session);
    expect(screen.getByTestId("navigation-session-resume-dialog")).toHaveTextContent(
      itinerary.legs.at(-1)?.to.name ?? "a destination",
    );
  });

  it("says that a shared trip is shared again, and only then", () => {
    const shared = "If you resume, your arrival is shared again.";
    renderDialog();
    expect(screen.queryByText(shared)).toBeNull();
    cleanup();
    const sharing = { publishKey: "the-key-that-writes-1", token: "link", ownerId: "me" };
    renderDialog({ ...savedDrive(), sharing });
    expect(screen.getByText(shared)).toBeInTheDocument();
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
