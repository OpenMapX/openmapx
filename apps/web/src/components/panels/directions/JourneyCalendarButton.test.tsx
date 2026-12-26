import { de } from "@openmapx/i18n";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadFile } from "@/lib/downloadFile";
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";
import { nth } from "@/test";
import { createNativeShellScope } from "@/test/nativeShell";
import { JourneyCalendarButton } from "./JourneyCalendarButton";

vi.mock("@/lib/downloadFile", () => ({ downloadFile: vi.fn() }));

const AACHEN = { name: "Aachen Hbf", lat: 50.7678, lng: 6.0915, stopId: "x:1", platformCode: "3" };
const KOELN = { name: "Köln Hbf", lat: 50.943, lng: 6.9589, stopId: "x:2", platformCode: "5" };
const geometry = { type: "LineString" as const, coordinates: [] };
const legs: TripLeg[] = [
  {
    mode: "walking",
    startTime: "2026-12-28T07:00:00Z",
    endTime: "2026-12-28T07:12:00Z",
    from: { name: "START", lat: 50.77, lng: 6.09 },
    to: AACHEN,
    geometry,
  },
  {
    mode: "rail",
    startTime: "2026-12-28T07:12:00Z",
    endTime: "2026-12-28T08:05:00Z",
    from: AACHEN,
    to: KOELN,
    route: { shortName: "RE 1", longName: "" },
    headsign: "Hamm (Westf) Hbf",
    geometry,
  },
  {
    mode: "walking",
    startTime: "2026-12-28T08:05:00Z",
    endTime: "2026-12-28T08:09:00Z",
    from: KOELN,
    to: { name: "END", lat: 50.9413, lng: 6.9583 },
    geometry,
  },
];
const itinerary: TripItinerary = {
  duration: 4140,
  startTime: "2026-12-28T07:00:00Z",
  endTime: "2026-12-28T08:09:00Z",
  transfers: 0,
  walkDistance: 900,
  legs,
};

function renderButton(
  journey: TripItinerary = itinerary,
  wrap: (view: ReactNode) => ReactNode = (view) => view,
) {
  render(
    <NextIntlClientProvider locale="de" messages={de} timeZone="Europe/Berlin">
      {wrap(
        <JourneyCalendarButton
          itinerary={journey}
          originLabel="Rathaus, Aachen"
          destinationLabel="Kölner Dom"
          attributions={[{ sourceId: "de_DELFI", name: "DELFI", url: "https://delfi.example" }]}
        />,
      )}
    </NextIntlClientProvider>,
  );
}
/** The saved file with its folded lines joined again. */
async function save(journey?: TripItinerary): Promise<string> {
  renderButton(journey);
  const add = button();
  if (!add) throw new Error("No button");
  fireEvent.click(add);
  const [file] = nth(vi.mocked(downloadFile).mock.calls, 0);
  return (await file.text()).replaceAll("\r\n ", "");
}
const button = () => screen.queryByRole("button", { name: "Zum Kalender hinzufügen" });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("adding a journey to the calendar", () => {
  it("saves an event with every ride, stop and platform on the stops' own clocks", async () => {
    const text = await save();
    expect(nth(vi.mocked(downloadFile).mock.calls, 0)[1]).toBe("Rathaus, Aachen – Kölner Dom.ics");
    expect(text).toContain("DTSTART:20261228T070000Z\r\nDTEND:20261228T080900Z");
    expect(text).toContain("SUMMARY:Rathaus\\, Aachen – Kölner Dom");
    expect(text).toContain("LOCATION:Rathaus\\, Aachen");
    expect(text).toContain(
      `DESCRIPTION:${[
        "08:00 Rathaus\\, Aachen",
        "Fußweg 12 Min.",
        "",
        "08:12 Aachen Hbf\\, Gl. 3",
        "RE 1 Richtung Hamm (Westf) Hbf",
        "09:05 Köln Hbf\\, Gl. 5",
        "",
        "09:05 Köln Hbf\\, Gl. 5",
        "Fußweg 4 Min.",
        "09:09 Kölner Dom",
        "",
        "http://localhost:3000/",
        "",
        "DELFI",
        "DELFI: https://delfi.example",
      ].join("\\n")}\r\n`,
    );
  });

  it("dates the stops of the next day and names a train without a line", async () => {
    const [walk, ride] = [nth(legs, 0), nth(legs, 1)];
    const text = await save({
      ...itinerary,
      startTime: "2026-12-28T22:30:00Z",
      endTime: "2026-12-29T05:12:00Z",
      legs: [
        {
          ...walk,
          mode: "cycling",
          startTime: "2026-12-28T22:30:00Z",
          endTime: "2026-12-28T22:40:00Z",
          rental: { providerName: "Velocity" } as TripLeg["rental"],
        },
        {
          ...ride,
          startTime: "2026-12-28T22:40:00Z",
          endTime: "2026-12-29T05:12:00Z",
          route: undefined,
          category: "NJ",
          tripShortName: "40421",
        },
      ],
    });
    expect(text).toContain("23:30 Rathaus\\, Aachen\\nFahrrad 10 Min.\\, Velocity");
    expect(text).toContain("23:40 Aachen Hbf\\, Gl. 3\\nNJ 40421 Richtung Hamm (Westf) Hbf");
    expect(text).toContain("29.12.2026\\, 06:12 Köln Hbf");
  });

  it("is not offered for a cancelled journey", () => {
    renderButton({
      ...itinerary,
      legs: legs.map((leg) => (leg.mode === "rail" ? { ...leg, cancelled: true } : leg)),
    });
    expect(button()).toBeNull();
  });

  it("is left out of the phone app, whose web view cannot save files", () => {
    const { scope } = createNativeShellScope(() => undefined, "nonce-calendar");
    renderButton(itinerary, (view) => (
      <MobileRuntimeProvider webBuildId="web-build-1" scope={scope}>
        {view}
      </MobileRuntimeProvider>
    ));
    expect(button()).toBeNull();
  });
});
