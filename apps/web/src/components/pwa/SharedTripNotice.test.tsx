import { useDirectionsStore, useNavigationStore, useSidebarStore } from "@openmapx/core";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openTripFrom, useSharedTripStore } from "@/stores/sharedTripStore";
import { createQueryWrapper, createTestQueryClient, nth, render } from "@/test";
import { dbNavigatorExamples } from "../../../../../packages/core/src/travel-plans/__fixtures__/dbNavigator";
import { providerPlanSelection } from "../../../../../packages/core/src/travel-plans/__fixtures__/providerPlan";
import { TravelPlanResolutionError } from "../../../../../packages/core/src/travel-plans/resolve";
import { SharedTripNotice } from "./SharedTripNotice";

const travel = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("../../../../../packages/core/src/travel-plans/resolve", async (original) => ({
  ...(await original<object>()),
  resolveSharedTravelPlan: travel.resolve,
}));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

const [example] = dbNavigatorExamples;

function renderNotice() {
  const queryClient = createTestQueryClient();
  // The real app retains unobserved seeded plans until the panel mounts.
  queryClient.setDefaultOptions({ queries: { retry: false, gcTime: 300_000 } });
  queryClient.setQueryData(["transit-planning-capabilities"], { providers: [] });
  render(<SharedTripNotice />, { wrapper: createQueryWrapper(queryClient) });
}

beforeEach(() => {
  travel.resolve.mockReset().mockResolvedValue(providerPlanSelection());
});
afterEach(() => {
  act(() => {
    useSharedTripStore.getState().close();
    useDirectionsStore.getState().close();
    useDirectionsStore.setState({ requireBikeTransport: false });
    useNavigationStore.setState({ status: "idle" });
  });
});

it("opens the found connection in directions", async () => {
  renderNotice();
  act(() => void openTripFrom(example));
  expect(screen.getByText("tripLoading")).toBeVisible();

  await waitFor(() => expect(useSharedTripStore.getState().trip).toBeNull());

  expect(travel.resolve.mock.calls[0]?.[0]).toMatchObject({
    origin: "Aachen Hbf",
    destination: "Köln Hbf",
  });
  expect(useDirectionsStore.getState().transitItineraries[0]).toMatchObject(
    nth(providerPlanSelection().plan.data.itineraries, 0),
  );
  expect(useSidebarStore.getState().activeSidebarId).toBe("directions");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("says why a connection was not found and tries again", async () => {
  travel.resolve.mockRejectedValueOnce(new TravelPlanResolutionError("ambiguous"));
  renderNotice();
  act(() => void openTripFrom(example));
  expect(await screen.findByText("tripAmbiguous")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "retry" }));

  await waitFor(() => expect(useSharedTripStore.getState().trip).toBeNull());
  expect(travel.resolve).toHaveBeenCalledTimes(2);
});

it("stops looking when cancelled", async () => {
  travel.resolve.mockReturnValue(new Promise(() => {}));
  renderNotice();
  act(() => void openTripFrom(example));
  await waitFor(() => expect(travel.resolve).toHaveBeenCalled());

  fireEvent.click(screen.getByRole("button", { name: "cancel" }));

  expect(travel.resolve.mock.calls[0]?.[2].aborted).toBe(true);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("tells a failed lookup from a connection that is not in the timetable", async () => {
  travel.resolve.mockRejectedValueOnce(new TravelPlanResolutionError("not-found"));
  travel.resolve.mockRejectedValueOnce(new TravelPlanResolutionError("unavailable"));
  renderNotice();
  act(() => void openTripFrom(example));
  expect(await screen.findByText("tripUnavailable")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  expect(await screen.findByText("tripLookupFailed")).toBeVisible();
});

it("leaves a navigation that started meanwhile alone", async () => {
  let found = (_trip: ReturnType<typeof providerPlanSelection>) => {};
  travel.resolve.mockReturnValue(
    new Promise((resolve) => {
      found = resolve;
    }),
  );
  renderNotice();
  act(() => void openTripFrom(example));
  await waitFor(() => expect(travel.resolve).toHaveBeenCalled());
  act(() => useNavigationStore.setState({ status: "navigating" }));

  await act(async () => found(providerPlanSelection()));

  expect(await screen.findByText("deferred")).toBeVisible();
  expect(useDirectionsStore.getState().transitItineraries).toEqual([]);
});

it("keeps a required bike instead of opening a connection on foot", () => {
  useDirectionsStore.setState({ requireBikeTransport: true });
  renderNotice();
  act(() => void openTripFrom(example));
  expect(screen.getByText("tripBikeRequirement")).toBeVisible();
  expect(travel.resolve).not.toHaveBeenCalled();
});

it.each([
  ["https://www.bahn.de/buchung/start?vbid=0", "tripMissingText"],
  [example.replace("Fr. 06.11.2026", "Mo. 06.11.2026"), "tripInvalid"],
])("explains text that names no connection: %j", (text, message) => {
  renderNotice();
  act(() => void openTripFrom(text));
  expect(screen.getByText(message)).toBeVisible();
  expect(screen.queryByRole("button", { name: "retry" })).toBeNull();
});

it.each(["Köln Hbf", "52.5163, 13.3777", "https://www.bahn.de/"])(
  "leaves other text to the search: %j",
  (text) => {
    expect(openTripFrom(text)).toBe(false);
    expect(useSharedTripStore.getState().trip).toBeNull();
  },
);
