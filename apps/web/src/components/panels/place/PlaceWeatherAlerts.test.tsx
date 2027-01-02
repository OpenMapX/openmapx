import { ALERT_DISPLAY_MAX_AGE_MS, type PlaceWeatherAlert } from "@openmapx/core";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createQueryWrapper, createTestQueryClient, render, screen } from "@/test";
import { PlaceWeatherAlerts } from "./PlaceWeatherAlerts";

/** How far the server's clock is ahead of this device's. */
const clock = vi.hoisted(() => ({ ahead: 0 }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  serverNow: () => Date.now() + clock.ahead,
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/components/ui/SectionAttribution", () => ({
  SectionAttribution: ({ attributions }: { attributions: { name: string }[] }) => (
    <footer>{attributions.map(({ name }) => name).join(", ")}</footer>
  ),
}));

const NOW = Date.parse("2026-12-25T10:00:00Z");
const NOTICE = "Time delays between this website and the www.meteoalarm.org website are possible.";

function alert(over: Partial<PlaceWeatherAlert> = {}): PlaceWeatherAlert {
  return {
    id: "rain",
    type: "rain",
    event: "DAUERREGEN",
    headline: "Amtliche WARNUNG vor DAUERREGEN",
    description: "Es tritt Dauerregen auf.",
    instruction: "Überflutete Abschnitte meiden",
    severity: "Moderate",
    urgency: "Immediate",
    certainty: "Likely",
    sent: "2026-12-25T05:12:00Z",
    onset: "2026-12-25T06:00:00Z",
    expires: "2026-12-25T18:00:00Z",
    senderName: "Deutscher Wetterdienst",
    web: "https://dwd.de/warnungen",
    sources: ["de-dwd-alerts"],
    contributors: [{ sourceId: "de-dwd-alerts", name: "Deutscher Wetterdienst" }],
    notices: [],
    ...over,
  };
}

let answer: () => Response;
let asked: URL[];
let available: boolean;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
  asked = [];
  clock.ahead = 0;
  available = true;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/capabilities") {
      return Response.json({
        services: {
          "overlay-weather-alerts": {
            enabled: true,
            healthy: available,
            available,
            domains: ["map-overlay"],
          },
        },
        features: { osmContributions: false },
      });
    }
    asked.push(url);
    return answer();
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function show(alerts: PlaceWeatherAlert[]) {
  answer = () => Response.json({ alerts });
  // Tokyo: nine hours ahead of UTC.
  return render(<PlaceWeatherAlerts lat={35.68} lng={139.69} />, {
    wrapper: createQueryWrapper(),
  });
}

const titles = () => screen.getAllByRole("button", { name: /WARNUNG/ }).map((b) => b.textContent);

describe("PlaceWeatherAlerts", () => {
  it("lists the alerts in force or ahead, the strongest first", async () => {
    show([
      alert(),
      alert({ id: "over", headline: "WARNUNG vorbei", expires: "2026-12-25T09:59:00Z" }),
      alert({ id: "storm", headline: "UNWETTERWARNUNG", severity: "Severe" }),
      alert({
        id: "ahead",
        headline: "WARNUNG vor FROST",
        onset: "2026-12-25T20:00:00Z",
        expires: "2026-12-26T08:00:00Z",
      }),
    ]);

    await screen.findByText("UNWETTERWARNUNG");
    expect(titles()).toHaveLength(2);
    await userEvent
      .setup({ advanceTimers: vi.advanceTimersByTime })
      .click(screen.getByRole("button", { name: "+1 more" }));

    const [storm, rain, frost] = titles();
    expect(storm).toContain("UNWETTERWARNUNG");
    expect(storm).toContain("Severe");
    // 18:00 UTC is the next day in Tokyo, 20:00 UTC too.
    expect(rain).toMatch(/Until 12\/26\/2026, 0?3:00 AM/);
    expect(frost).toMatch(/From 12\/26\/2026, 0?5:00 AM until 12\/26\/2026, 0?5:00 PM/);
    expect(titles()).toHaveLength(3);
    expect(asked[0]?.searchParams.get("lat")).toBe("35.68");
    expect(asked[0]?.searchParams.get("lng")).toBe("139.69");
  });

  it("opens the publisher's full text with its issuer, issue time and page", async () => {
    show([alert()]);
    const card = await screen.findByRole("button", { name: /DAUERREGEN/ });
    expect(screen.queryByText("Es tritt Dauerregen auf.")).not.toBeInTheDocument();

    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(card);

    expect(screen.getByText("Es tritt Dauerregen auf.")).toBeVisible();
    expect(screen.getByText("Überflutete Abschnitte meiden")).toBeVisible();
    expect(
      screen.getByText(/^Issued by Deutscher Wetterdienst on 12\/25\/2026, 0?2:12 PM$/),
    ).toBeVisible();
    expect(screen.getByRole("link")).toHaveAttribute("href", "https://dwd.de/warnungen");
  });

  it("shows a source's notice beside its alerts, once", async () => {
    const credit = { sourceId: "eu-meteoalarm-alerts", name: "EUMETNET - MeteoAlarm" };
    show([
      alert({ notices: [NOTICE], contributors: [credit] }),
      alert({ id: "two", notices: [NOTICE], contributors: [credit] }),
    ]);
    expect(await screen.findAllByText(NOTICE)).toHaveLength(1);
  });

  it("updates the wording at onset and removes a warning and its notice at expiry between ticks", async () => {
    show([
      alert({
        onset: "2026-12-25T10:00:05Z",
        expires: "2026-12-25T10:00:12Z",
        notices: [NOTICE],
      }),
      alert({ id: "b", headline: "WARNUNG 2", severity: "Minor" }),
    ]);
    await screen.findByText(NOTICE);
    expect(titles()[0]).toContain("From ");
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(titles()[0]).toContain("Until ");
    await act(() => vi.advanceTimersByTimeAsync(7_000));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(titles()).toHaveLength(1);
    expect(titles()[0]).toContain("WARNUNG 2");
    expect(asked).toHaveLength(1);
  });

  it("takes an alert away once it is over", async () => {
    show([alert({ expires: "2026-12-25T10:01:00Z" }), alert({ id: "b", headline: "WARNUNG 2" })]);
    await screen.findByText("WARNUNG 2");
    expect(titles()).toHaveLength(2);

    await act(() => vi.advanceTimersByTimeAsync(90_000));
    expect(titles()).toHaveLength(1);
  });

  it("goes by the server's clock, and by the time an alert may be shown", async () => {
    clock.ahead = 3_600_000;
    show([
      alert({ id: "over", headline: "WARNUNG vorbei", expires: "2026-12-25T10:59:00Z" }),
      alert({ headline: "WARNUNG noch", expiresAt: "2026-12-25T11:00:20Z" }),
    ]);
    await screen.findByText("WARNUNG noch");
    expect(titles()).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.queryByText("WARNUNG noch")).not.toBeInTheDocument();
  });

  it("keeps a cached warning until its original deadline while a refresh fails", async () => {
    const client = createTestQueryClient();
    client.setQueryData(["weather-alerts", "at", 35.68, 139.69, "en"], [alert()], {
      updatedAt: NOW - ALERT_DISPLAY_MAX_AGE_MS + 12_000,
    });
    answer = () => new Response(null, { status: 503 });
    render(<PlaceWeatherAlerts lat={35.68} lng={139.69} />, {
      wrapper: createQueryWrapper(client),
    });
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(asked).toHaveLength(1);
    expect(screen.getByText("Amtliche WARNUNG vor DAUERREGEN")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(7_000));
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("never shows alerts longer than allowed after the last load", async () => {
    show([alert()]);
    await screen.findByRole("button", { name: /DAUERREGEN/ });
    answer = () => new Response(null, { status: 503 });

    await act(() => vi.advanceTimersByTimeAsync(ALERT_DISPLAY_MAX_AGE_MS - 60_000));
    expect(titles()).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("asks for nothing on a server without a source of alerts", async () => {
    available = false;
    show([alert()]);
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(asked).toEqual([]);
  });
});
