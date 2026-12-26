import { useNavigationStore } from "@openmapx/core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { OnDemandView } from "@/lib/onDemandView";
import { LiveNavigationView } from "./LiveNavigationView";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
const endNavigation = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/navigation/trip/useNavigationMutations", () => ({
  useNavigationMutations: () => ({ endNavigation }),
}));

const Trip = ({ name }: { name: string }) => <p>{name}</p>;
const flush = () => act(async () => {});

function view(load: OnDemandView<{ name: string }>["load"], loaded = false) {
  return { current: () => (loaded ? Trip : null), load };
}

afterEach(() => {
  endNavigation.mockClear();
  useNavigationStore.getState().stopNavigation();
});

it("shows an already fetched screen in the first render", () => {
  const load = vi.fn();
  render(<LiveNavigationView view={view(load, true)} viewProps={{ name: "Trip" }} />);
  expect(screen.getByText("Trip")).toBeInTheDocument();
  expect(load).not.toHaveBeenCalled();
});

it("fetches a missing screen and says nothing while it waits", async () => {
  const code = Promise.withResolvers<typeof Trip>();
  render(<LiveNavigationView view={view(() => code.promise)} viewProps={{ name: "Trip" }} />);
  expect(screen.queryByText("navigation.viewLoadFailed")).toBeNull();
  code.resolve(Trip);
  await flush();
  expect(screen.getByText("Trip")).toBeInTheDocument();
});

it.each([
  ["Retry", () => fireEvent.click(screen.getByText("common.retry"))],
  ["the connection returning", () => fireEvent(window, new Event("online"))],
])("recovers from a failed fetch through %s", async (_name, recover) => {
  const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(Trip);
  render(<LiveNavigationView view={view(load)} viewProps={{ name: "Trip" }} />);
  await flush();
  expect(screen.getByText("navigation.viewLoadFailed")).toBeInTheDocument();
  recover();
  await flush();
  expect(screen.getByText("Trip")).toBeInTheDocument();
  expect(screen.queryByText("navigation.viewLoadFailed")).toBeNull();
});

it("still lets the rider end a trip whose screen cannot be fetched", async () => {
  render(
    <LiveNavigationView
      view={view(() => Promise.reject(new Error("offline")))}
      viewProps={{ name: "Trip" }}
    />,
  );
  await flush();
  fireEvent.click(screen.getByText("navigation.end"));
  expect(endNavigation).toHaveBeenCalledOnce();
});
