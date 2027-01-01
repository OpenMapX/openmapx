import { useDirectionsStore, viewerTimeZone } from "@openmapx/core";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryWrapper, render } from "@/test";
import { enterDateTime } from "@/test/dateTimeField";

const planned = vi.hoisted(() => ({ transit: vi.fn(), ground: vi.fn() }));
const answer = { data: undefined, isLoading: false, isError: false };
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => ({ data: null, isPending: false, error: null }),
  useAutocomplete: () => ({ data: [] }),
  useRouteInGermany: () => ({ bothInGermany: false }),
  useTransitPlan: (args: unknown) => {
    planned.transit(args);
    return answer;
  },
  useDirections: (args: unknown) => {
    planned.ground(args);
    return answer;
  },
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ flyTo: vi.fn() }),
  useMapOptional: () => null,
}));

import { DirectionsPanelContent } from "./DirectionsPanelContent";

const TOKYO: [number, number] = [139.767, 35.681];
const OSAKA: [number, number] = [135.495, 34.702];
const BERLIN: [number, number] = [13.369, 52.525];
const LONDON: [number, number] = [-0.124, 51.53];

const ownZone = process.env.TZ;
process.env.TZ = "Europe/Berlin";
afterAll(() => {
  if (ownZone === undefined) delete process.env.TZ;
  else process.env.TZ = ownZone;
});

const store = () => useDirectionsStore.getState();

/** Every distinct time the transit planner was asked for so far. */
const searchedTimes = (field: "departAt" | "arriveBy") => [
  ...new Set(
    planned.transit.mock.calls.flatMap(([args]) =>
      args.origin && args.destination && args[field] ? [args[field]] : [],
    ),
  ),
];

function openPanel(from: [number, number] | null, to: [number, number] | null, mode = "transit") {
  store().close();
  if (from) store().setWaypoint(0, from, "From");
  if (to) store().setWaypoint(1, to, "To");
  store().setMode(mode as "transit" | "driving");
  planned.transit.mockClear();
  planned.ground.mockClear();
  render(<DirectionsPanelContent />, { wrapper: createQueryWrapper() });
}

async function chooseTime(mode: "departAt" | "arriveBy", value: string) {
  fireEvent.click(screen.getByText("directions.departNow"));
  fireEvent.click(screen.getByText(`directions.${mode}`));
  await enterDateTime(screen.getByRole("group", { name: `directions.${mode}` }), value);
}

const timeChip = () => screen.getByRole("button", { expanded: true });

beforeEach(() => {
  vi.stubGlobal("fetch", async () => Response.json({ providers: [], data: [], sources: [] }));
});

describe("the time of a transit trip", () => {
  it("runs with the viewer's clock in Berlin", () => {
    expect(viewerTimeZone()).toBe("Europe/Berlin");
  });

  it("is the departure on the clock where the trip starts", async () => {
    openPanel(TOKYO, OSAKA);
    await chooseTime("departAt", "2027-07-04T09:00");

    await waitFor(() => expect(searchedTimes("departAt").at(-1)).toBe("2027-07-04T00:00:00.000Z"));
    expect(timeChip()).toHaveTextContent(/directions\.departAt 0?9:00.*UTC\+9/);
    expect(screen.getByRole("group", { name: "directions.departAt" })).toHaveAccessibleDescription(
      /scheduleTimeZone/,
    );
  });

  it("is the arrival on the clock at the destination", async () => {
    openPanel(BERLIN, LONDON);
    await chooseTime("arriveBy", "2027-07-04T18:00");

    await waitFor(() => expect(searchedTimes("arriveBy").at(-1)).toBe("2027-07-04T17:00:00.000Z"));
    expect(timeChip()).toHaveTextContent(/UTC\+1/);
  });

  it("starts from the time it is there now", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-07-04T20:15:30Z") });
    try {
      openPanel(TOKYO, OSAKA);
      fireEvent.click(screen.getByText("directions.departNow"));
      fireEvent.click(screen.getByText("directions.departAt"));
      expect(timeChip()).toHaveTextContent(/directions\.departAt 0?5:15/);
      expect(store().transitDepartureTime).toEqual(new Date("2027-07-04T20:15:00Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps its clock when the start is chosen afterwards, without a search for another time", async () => {
    openPanel(null, OSAKA);
    await chooseTime("departAt", "2027-07-04T09:00");
    expect(store().transitDepartureTime).toEqual(new Date("2027-07-04T07:00:00Z"));
    // The picked time has settled before the start is chosen.
    await new Promise((resolve) => setTimeout(resolve, 600));

    act(() => store().setWaypoint(0, TOKYO, "Tokyo"));
    expect(store().transitDepartureTime).toEqual(new Date("2027-07-04T00:00:00Z"));
    expect(timeChip()).toHaveTextContent(/directions\.departAt 0?9:00/);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(searchedTimes("departAt")).toEqual(["2027-07-04T00:00:00.000Z"]);
  });

  it("keeps its clock when the trip is reversed, also while another panel covers this one", async () => {
    openPanel(BERLIN, TOKYO);
    await chooseTime("departAt", "2027-07-04T09:00");
    act(() => store().reverseWaypoints());
    expect(store().transitDepartureTime).toEqual(new Date("2027-07-04T00:00:00Z"));
  });

  it("stays the moment a link or saved trip names", () => {
    openPanel(null, null);
    act(() =>
      store().openJourney({
        mode: "transit",
        timeMode: "depart",
        tripTime: "2027-07-04T00:00:00.000Z",
        waypoints: [
          { coords: TOKYO, label: "Tokyo" },
          { coords: OSAKA, label: "Osaka" },
        ],
      }),
    );
    expect(store().transitDepartureTime).toEqual(new Date("2027-07-04T00:00:00Z"));
    fireEvent.click(screen.getByText(/directions\.departAt/));
    expect(timeChip()).toHaveTextContent(/directions\.departAt 0?9:00/);
  });
});

describe("the time of a drive", () => {
  it("is sent as chosen and names the clock it is read on", async () => {
    openPanel(TOKYO, OSAKA, "driving");
    await chooseTime("departAt", "2027-07-04T09:00");
    await waitFor(() =>
      expect(planned.ground.mock.calls.at(-1)?.[0].departAt).toBe("2027-07-04T09:00"),
    );
    expect(timeChip()).toHaveTextContent(/directions\.departAt 0?9:00.*UTC\+9/);
  });

  it("starts from the time it is there now", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-07-04T20:15:30Z") });
    try {
      openPanel(TOKYO, OSAKA, "driving");
      fireEvent.click(screen.getByText("directions.departNow"));
      fireEvent.click(screen.getByText("directions.departAt"));
      expect(timeChip()).toHaveTextContent(/directions\.departAt 0?5:15/);
    } finally {
      vi.useRealTimers();
    }
  });
});
