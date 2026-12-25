import { useSettingsStore } from "@openmapx/core";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { zone } = vi.hoisted(() => ({ zone: { override: undefined as string | null | undefined } }));
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    timeZoneAt: (lat: number, lng: number) =>
      zone.override === undefined ? actual.timeZoneAt(lat, lng) : zone.override,
  };
});
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

import { PlaceSunTimes } from "./PlaceSunTimes";

const TROMSO = { lat: 69.65, lng: 18.96 };
const HAMBURG = { lat: 53.55, lng: 10 };

function textAt(now: string, place: { lat: number; lng: number }): string {
  vi.setSystemTime(new Date(now));
  const { container, unmount } = render(<PlaceSunTimes {...place} />);
  const text = container.textContent ?? "";
  unmount();
  return text;
}

describe("PlaceSunTimes", () => {
  beforeEach(() => {
    zone.override = undefined;
    useSettingsStore.setState({ timeFormat: "24h" });
  });
  afterEach(() => {
    vi.useRealTimers();
    useSettingsStore.setState(useSettingsStore.getInitialState());
  });

  it("shows today's times in the place's own time zone", () => {
    const text = textAt("2026-12-25T20:00:00Z", { lat: 35.68, lng: 139.77 });

    // It is already the 26th in Tokyo.
    expect(text).toContain("Sunrise06:48");
    expect(text).toContain("Sunset16:33");
    expect(text).toContain("Day length9 hr 45 min");
    expect(text).toContain("Civil twilight: 06:20 – 17:02");
    expect(text).not.toContain("Times in UTC");
  });

  it("says that the sun does not rise in the polar night, which still has twilight", () => {
    const text = textAt("2026-12-25T12:00:00Z", TROMSO);

    expect(text).toContain("The sun does not rise today");
    expect(text).not.toContain("Sunrise");
    expect(text).toContain("Solar noon: 11:44");
    expect(text).toContain("Civil twilight: 09:32 – 13:56");
  });

  it("says that the sun does not set at midsummer in the north", () => {
    const text = textAt("2026-06-21T12:00:00Z", TROMSO);

    expect(text).toContain("The sun does not set today");
    expect(text).not.toContain("twilight");
  });

  it("shows the sunrise alone on the day the midnight sun begins", () => {
    const text = textAt("2026-05-18T12:00:00Z", TROMSO);

    expect(text).toContain("Sunrise00:51");
    expect(text).not.toContain("Sunset");
    expect(text).not.toContain("Day length");
    expect(text).not.toContain("today");
  });

  it("leaves out a twilight that the night does not reach", () => {
    const text = textAt("2026-06-21T12:00:00Z", HAMBURG);

    expect(text).toContain("Nautical twilight: 02:19 – 00:23");
    expect(text).not.toContain("Astronomical twilight");
  });

  it.each([null, "Mars/Olympus_Mons"])("labels UTC when the zone %s is no help", (override) => {
    zone.override = override;

    expect(textAt("2026-12-25T12:00:00Z", HAMBURG)).toContain("Times in UTC");
  });
});
