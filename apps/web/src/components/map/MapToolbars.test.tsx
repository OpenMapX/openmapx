import { MeasurementToolbar } from "@integrations/overlay-tool-measurement/legend";
import { useMeasurementStore } from "@integrations/overlay-tool-measurement/store";
import { TravelTimeToolbar } from "@integrations/overlay-tool-travel-time/legend";
import { useTravelTimeStore } from "@integrations/overlay-tool-travel-time/store";
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  createQueryWrapper,
  createTestQueryClient,
  render,
  screen,
  waitFor,
} from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

afterEach(() => {
  cleanup();
  useMeasurementStore.getState().deactivate();
  useTravelTimeStore.getState().deactivate();
  vi.unstubAllGlobals();
});

it("releases inactive tool subscriptions while both toolbar slots stay mounted", () => {
  const listeners = new Set<EventListener>();
  const pointer = {
    matches: true,
    addEventListener: (_: string, listener: EventListener) => listeners.add(listener),
    removeEventListener: (_: string, listener: EventListener) => listeners.delete(listener),
  };
  vi.stubGlobal("matchMedia", (query: string) =>
    query === "(pointer: fine)" ? pointer : new EventTarget(),
  );
  const client = createTestQueryClient();
  const observers = () =>
    client
      .getQueryCache()
      .getAll()
      .reduce((n, q) => n + q.getObserversCount(), 0);
  render(
    <>
      <MeasurementToolbar />
      <TravelTimeToolbar />
    </>,
    { wrapper: createQueryWrapper(client) },
  );
  expect(observers()).toBe(0);
  expect(listeners.size).toBe(0);

  act(() => useMeasurementStore.getState().activate());
  expect(screen.getByLabelText("measurement.closeTool")).toBeInTheDocument();
  expect(listeners.size).toBeGreaterThan(0);
  expect(observers()).toBe(0);

  act(() => useTravelTimeStore.getState().activate());
  expect(screen.getByLabelText("travelTime.close")).toBeInTheDocument();
  expect(screen.getByLabelText("measurement.closeTool")).toBeInTheDocument();
  expect(observers()).toBeGreaterThan(0);

  act(() => useMeasurementStore.getState().deactivate());
  expect(listeners.size).toBe(0);
  expect(screen.queryByLabelText("measurement.closeTool")).toBeNull();
  expect(observers()).toBeGreaterThan(0);

  act(() => useTravelTimeStore.getState().deactivate());
  expect(observers()).toBe(0);
  expect(screen.queryByLabelText("travelTime.close")).toBeNull();
});

it("reuses a fresh travel-time result on reactivation and fetches for a new origin", async () => {
  const request = vi.fn(async () => Response.json({ contours: [] }));
  vi.stubGlobal("fetch", request);
  const client = createTestQueryClient();
  render(<TravelTimeToolbar />, { wrapper: createQueryWrapper(client) });
  const tool = useTravelTimeStore.getState();
  act(() => tool.activateAnchored([0, 0]));
  await waitFor(() =>
    expect(client.getQueryCache().findAll({ type: "active" })[0]?.state.status).toBe("success"),
  );
  expect(request).toHaveBeenCalledTimes(1);

  act(() => tool.deactivate());
  act(() => tool.activateAnchored([0, 0]));
  expect(request).toHaveBeenCalledTimes(1);
  act(() => tool.deactivate());
  act(() => tool.activateAnchored([1, 1]));
  expect(request).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(client.isFetching()).toBe(0));
});
