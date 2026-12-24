import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const timeZoneAt = vi.fn();
const sunTimes = vi.fn();
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    timeZoneAt: (...args: unknown[]) => timeZoneAt(...args),
    useSunTimes: () => sunTimes(),
  };
});
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
}));
vi.mock("@/components/ui/SectionAttribution", () => ({ SectionAttribution: () => null }));

import { PlaceSunTimes, sunTimesZone } from "./PlaceSunTimes";

const AT = new Date("2026-07-15T10:00:00Z");

const DATA = {
  sunrise: "2026-07-15T03:30:00Z",
  sunset: "2026-07-15T19:30:00Z",
  solarNoon: "2026-07-15T11:30:00Z",
  dayLength: 57_600,
  civilTwilightBegin: "2026-07-15T02:50:00Z",
  civilTwilightEnd: "2026-07-15T20:10:00Z",
  nauticalTwilightBegin: "2026-07-15T01:50:00Z",
  nauticalTwilightEnd: "2026-07-15T21:10:00Z",
  astronomicalTwilightBegin: "2026-07-15T00:30:00Z",
  astronomicalTwilightEnd: "2026-07-15T22:30:00Z",
  contributors: [],
};

describe("sunTimesZone", () => {
  beforeEach(() => timeZoneAt.mockReset());

  it("uses the server's zone when the platform knows it", () => {
    timeZoneAt.mockReturnValue("Europe/Paris");
    expect(sunTimesZone("Europe/Berlin", 52.5, 13.4, AT)).toEqual({
      timeZone: "Europe/Berlin",
      labelled: false,
    });
  });

  it("falls back to the offline lookup when the server's zone is unknown here", () => {
    timeZoneAt.mockReturnValue("Europe/Berlin");
    expect(sunTimesZone("Mars/Olympus_Mons", 52.5, 13.4, AT)).toEqual({
      timeZone: "Europe/Berlin",
      labelled: false,
    });
  });

  it("labels UTC when neither zone is known", () => {
    timeZoneAt.mockReturnValue(null);
    expect(sunTimesZone("Mars/Olympus_Mons", 0, 0, AT)).toEqual({
      timeZone: "UTC",
      labelled: true,
    });
  });
});

describe("PlaceSunTimes", () => {
  beforeEach(() => {
    timeZoneAt.mockReset();
    sunTimes.mockReset();
  });

  it("offers a retry on failure and retains the last sun times on refresh failure", () => {
    const refetch = vi.fn();
    sunTimes.mockReturnValue({ isError: true, refetch });
    const view = <PlaceSunTimes lat={0} lng={0} />;
    const { rerender } = render(view);
    expect(screen.getByText("noData")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    expect(refetch).toHaveBeenCalledOnce();
    sunTimes.mockReturnValue({ isError: true, data: DATA, refetch });
    rerender(<PlaceSunTimes lat={0} lng={0} />);
    expect(screen.getByText("refreshFailed")).toBeVisible();
    expect(screen.getByText("sunrise")).toBeVisible();
  });

  it("renders in UTC with a caption instead of throwing for an unknown zone", () => {
    timeZoneAt.mockReturnValue(null);
    sunTimes.mockReturnValue({
      data: { ...DATA, timezone: "Mars/Olympus_Mons" },
      isLoading: false,
    });

    render(<PlaceSunTimes lat={0} lng={0} />);

    expect(screen.getByText("timesInUtc")).toBeInTheDocument();
    expect(screen.getByText("16h 0m")).toBeInTheDocument();
  });

  it("shows no caption in the place's own zone", () => {
    sunTimes.mockReturnValue({ data: { ...DATA, timezone: "Europe/Berlin" }, isLoading: false });

    render(<PlaceSunTimes lat={52.5} lng={13.4} />);

    expect(screen.queryByText("timesInUtc")).not.toBeInTheDocument();
    expect(screen.getByText("sunrise")).toBeInTheDocument();
  });
});
