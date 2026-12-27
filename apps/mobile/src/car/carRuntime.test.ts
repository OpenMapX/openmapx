jest.mock("react-native", () => ({ AppRegistry: { registerHeadlessTask: jest.fn() } }));
jest.mock("../instances/instances", () => ({
  selectedConfig: jest.fn(async () => ({
    webOrigin: "https://example.com",
    apiOrigin: "https://example.com",
  })),
}));
jest.mock("../shell/shellCopy", () => ({ deviceMobileLocale: () => "de" }));
jest.mock("../bridge/receiveCarDestinations", () => ({
  forgetCarDestinations: jest.fn(),
  readCarDestinations: () => null,
}));
const mockLoadActive = jest.fn(async (): Promise<unknown> => null);
jest.mock("../navigation/tripCore", () => ({
  getTripCore: async () => ({ repository: { loadActive: () => mockLoadActive() } }),
}));
jest.mock("../navigation/createForegroundNavigation", () => ({
  createInvisibleNavigation: jest.fn(),
}));
jest.mock("./CarCommands", () => ({
  CarCommands: jest.fn(() => ({
    handle: async () => false,
    cancel: jest.fn(),
    disconnect: jest.fn(),
  })),
}));
jest.mock("./publishCarState", () => ({ publishCarState: async () => {} }));
const mockPrepareAutoDrive = jest.fn(async () => {});
jest.mock("./testDrive", () => ({
  stopTestDrive: async () => {},
  startTestDrive: async () => {},
  prepareAutoDrive: (...args: unknown[]) => mockPrepareAutoDrive(...(args as [])),
  simulatedSessionId: () => null,
}));
jest.mock("./nativeCar", () => ({ nativeCar: jest.fn() }));

import type { NavigationCoordinator } from "@openmapx/navigation-session";
import { selectedConfig } from "../instances/instances";
import { createInvisibleNavigation } from "../navigation/createForegroundNavigation";
import { registerForegroundCoordinator } from "../navigation/foregroundCoordinator";
import { CarCommands } from "./CarCommands";
import { carInstanceChanged, startCarRuntime } from "./carRuntime";
import { nativeCar } from "./nativeCar";

it("uses the phone composition without constructing another chain and resolves on detach", async () => {
  const unregister = registerForegroundCoordinator({
    instance: "https://example.com",
  } as NavigationCoordinator);
  let listener: ((event: { command: string }) => void) | undefined;
  const remove = jest.fn();
  let connected = true;
  const native = {
    destinations: jest.fn(),
    configure: jest.fn(),
    runtimeReady: jest.fn(),
    isConnected: async () => connected,
    attach: async () => {
      connected = false;
      listener?.({ command: "detach" });
    },
    detach: jest.fn(),
    acknowledge: jest.fn(),
    addListener: (_name: string, fn: typeof listener) => {
      listener = fn;
      return { remove };
    },
  };
  (nativeCar as jest.Mock).mockReturnValue(native);
  await startCarRuntime();
  expect(createInvisibleNavigation).not.toHaveBeenCalled();
  expect(native.destinations).toHaveBeenCalledWith(
    JSON.stringify({ account: null, saved: [], recent: [] }),
  );
  expect(native.configure).toHaveBeenCalledWith("https://example.com", "de", "metric");
  expect(native.detach).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
  unregister();
});
it("composes once without an Activity and disposes the car chain when the phone takes over", async () => {
  let listener: ((event: { command: string }) => void) | undefined;
  let ready: () => void = () => {};
  const attached = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let wasDisposed: () => void = () => {};
  const disposed = new Promise<void>((resolve) => {
    wasDisposed = resolve;
  });
  const dispose = jest.fn(() => wasDisposed());
  (createInvisibleNavigation as jest.Mock).mockResolvedValue({ coordinator: {}, dispose });
  let connected = true;
  const native = {
    destinations: jest.fn(),
    configure: jest.fn(),
    runtimeReady: jest.fn(),
    isConnected: async () => connected,
    attach: async () => ready(),
    detach: jest.fn(),
    acknowledge: jest.fn(),
    addListener: (_name: string, fn: typeof listener) => {
      listener = fn;
      return { remove: jest.fn() };
    },
  };
  (nativeCar as jest.Mock).mockReturnValue(native);
  const task = startCarRuntime();
  await attached;
  const duplicate = startCarRuntime();
  expect(createInvisibleNavigation).toHaveBeenCalledTimes(1);
  const unregister = registerForegroundCoordinator({
    instance: "https://example.com",
  } as NavigationCoordinator);
  await disposed;
  expect(dispose).toHaveBeenCalledTimes(1);
  connected = false;
  listener?.({ command: "detach" });
  await Promise.all([task, duplicate]);
  expect(dispose).toHaveBeenCalledTimes(1);
  unregister();
});
it("ends the trip that the car showed, even if another has taken its place", async () => {
  const stopNatively = jest.fn(async () => true);
  const unregister = registerForegroundCoordinator({
    instance: "https://example.com",
    stopNatively,
  } as unknown as NavigationCoordinator);
  let listener: ((event: { command: string }) => void) | undefined;
  let connected = true;
  const native = {
    destinations: jest.fn(),
    configure: jest.fn(),
    runtimeReady: jest.fn(),
    isConnected: async () => connected,
    attach: jest.fn(async () => {}),
    detach: jest.fn(),
    acknowledge: jest.fn(),
    addListener: (_name: string, fn: typeof listener) => {
      listener = fn;
      return { remove: jest.fn() };
    },
  };
  (nativeCar as jest.Mock).mockReturnValue(native);
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
  const task = startCarRuntime();
  await turn();

  const { cancel } = (CarCommands as jest.Mock).mock.results.at(-1)?.value;

  // The phone started a trip that the car has not shown yet.
  mockLoadActive.mockResolvedValue({ sessionId: "next" });
  listener?.({ command: "stop" });
  await turn();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(native.acknowledge).toHaveBeenCalledWith("stop");
  expect(stopNatively).not.toHaveBeenCalled();

  listener?.({ command: "stop:shown" });
  await turn();
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(native.acknowledge).toHaveBeenCalledWith("stop:shown");
  expect(stopNatively.mock.calls).toEqual([["shown"]]);
  mockLoadActive.mockResolvedValue(null);

  connected = false;
  listener?.({ command: "detach" });
  await task;
  unregister();
});
it("simulates the location of a test drive only, and only while the car is there", async () => {
  const startCarTrip = jest.fn();
  const unregister = registerForegroundCoordinator({
    instance: "https://example.com",
    startCarTrip,
  } as unknown as NavigationCoordinator);
  let connected = true;
  let listener: ((event: { command: string }) => void) | undefined;
  (nativeCar as jest.Mock).mockReturnValue({
    destinations: jest.fn(),
    configure: jest.fn(),
    runtimeReady: jest.fn(),
    isConnected: async () => connected,
    attach: jest.fn(async () => {}),
    detach: jest.fn(),
    acknowledge: jest.fn(),
    addListener: (_name: string, fn: typeof listener) => {
      listener = fn;
      return { remove: jest.fn() };
    },
  });
  const task = startCarRuntime();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const startTrip = (CarCommands as jest.Mock).mock.calls.at(-1)?.[3];
  const start = { startPackage: { route: { geometry: [[13.41, 52.52]] } } };

  await startTrip(start, false);
  expect(startCarTrip.mock.calls.at(-1)?.[0]).not.toHaveProperty("prepareLocation");

  await startTrip(start, true);
  const { prepareLocation } = startCarTrip.mock.calls.at(-1)?.[0] ?? {};
  await prepareLocation("car-trip");
  expect(mockPrepareAutoDrive.mock.calls).toEqual([
    [[[13.41, 52.52]], "car-trip", expect.any(Function), expect.anything()],
  ]);

  connected = false;
  listener?.({ command: "detach" });
  await task;
  await expect(prepareLocation("car-trip")).rejects.toThrow("car-disconnected");
  unregister();
});
it("ignores a detach from an ended session once the next car session is connected", async () => {
  const unregister = registerForegroundCoordinator({
    instance: "https://example.com",
  } as NavigationCoordinator);
  let listener: ((event: { command: string }) => void) | undefined;
  let connected = true;
  const native = {
    destinations: jest.fn(),
    configure: jest.fn(),
    runtimeReady: jest.fn(),
    isConnected: async () => connected,
    attach: jest.fn(async () => {}),
    detach: jest.fn(),
    acknowledge: jest.fn(),
    addListener: (_name: string, fn: typeof listener) => {
      listener = fn;
      return { remove: jest.fn() };
    },
  };
  (nativeCar as jest.Mock).mockReturnValue(native);
  const task = startCarRuntime();
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Stale: the car is connected again, so the runtime keeps running.
  listener?.({ command: "detach" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(native.acknowledge).toHaveBeenCalledWith("detach");
  expect(native.detach).not.toHaveBeenCalled();
  connected = false;
  listener?.({ command: "detach" });
  await task;
  expect(native.detach).toHaveBeenCalledTimes(1);
  unregister();
});

it("reconfigures a connected car and its planner when the phone selects another server", async () => {
  const unregister = registerForegroundCoordinator({
    instance: "https://example.com",
  } as NavigationCoordinator);
  let listener: ((event: { command: string }) => void) | undefined;
  let connected = true;
  let attached!: () => void;
  const ready = new Promise<void>((resolve) => {
    attached = resolve;
  });
  const native = {
    destinations: jest.fn(),
    configure: jest.fn(async () => {}),
    runtimeReady: jest.fn(),
    isConnected: async () => connected,
    attach: jest.fn(async () => {
      if (native.attach.mock.calls.length === 1) attached();
      else {
        connected = false;
        listener?.({ command: "detach" });
      }
    }),
    detach: jest.fn(),
    acknowledge: jest.fn(),
    addListener: (_name: string, fn: typeof listener) => {
      listener = fn;
      return { remove: jest.fn() };
    },
  };
  (nativeCar as jest.Mock).mockReturnValue(native);
  const task = startCarRuntime();
  await ready;
  const origin = "https://other.example";
  (selectedConfig as jest.Mock).mockResolvedValueOnce({ webOrigin: origin, apiOrigin: origin });
  // The phone's old coordinator is still registered. It cannot drive the new car session.
  (createInvisibleNavigation as jest.Mock).mockResolvedValueOnce({
    coordinator: { instance: origin },
    dispose: jest.fn(),
  });
  carInstanceChanged(origin);
  await task;
  expect(createInvisibleNavigation).toHaveBeenLastCalledWith({
    webOrigin: origin,
    apiOrigin: origin,
    locale: "de",
  });
  expect(native.configure).toHaveBeenLastCalledWith(origin, "de", "metric");
  expect((CarCommands as jest.Mock).mock.calls.at(-1)?.slice(1, 3)).toEqual([origin, origin]);
  expect(native.attach).toHaveBeenCalledTimes(2);
  expect(native.detach).toHaveBeenCalledTimes(2);
  unregister();
});

it("lets a start from the car ask the system whether a location stream may start", async () => {
  const startCarTrip = jest.fn();
  const unregister = registerForegroundCoordinator({
    instance: "https://example.com",
    startCarTrip,
  } as unknown as NavigationCoordinator);
  const startEligible = jest.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error());
  let connected = true;
  (nativeCar as jest.Mock).mockReturnValue({
    startEligible,
    destinations: jest.fn(),
    configure: jest.fn(),
    runtimeReady: jest.fn(),
    isConnected: async () => connected,
    attach: async () => {
      const startTrip = (CarCommands as jest.Mock).mock.calls.at(-1)?.[3];
      await startTrip({});
      connected = false;
    },
    detach: jest.fn(),
    acknowledge: jest.fn(),
    addListener: () => ({ remove: jest.fn() }),
  });
  await startCarRuntime();
  const { canStartLocation } = startCarTrip.mock.calls[0]?.[0] ?? {};
  expect(await canStartLocation()).toBe(true);
  // Without an answer, the stream that runs is the safer one.
  expect(await canStartLocation()).toBe(false);
  expect(startEligible).toHaveBeenCalledTimes(2);
  unregister();
});
