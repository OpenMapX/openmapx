jest.mock("react-native", () => ({ AppRegistry: { registerHeadlessTask: jest.fn() } }));
jest.mock("../config/runtimeConfig", () => ({
  getRuntimeConfig: () => ({ webOrigin: "https://example.com", apiOrigin: "https://example.com" }),
}));
jest.mock("../shell/shellCopy", () => ({ deviceMobileLocale: () => "de" }));
jest.mock("../bridge/receiveCarDestinations", () => ({ readCarDestinations: () => null }));
jest.mock("../navigation/createCoordinator", () => ({
  getSharedCoordinatorCore: async () => ({ repository: { loadActive: async () => null } }),
}));
jest.mock("../navigation/createForegroundNavigation", () => ({
  createInvisibleNavigation: jest.fn(),
}));
jest.mock("./CarCommands", () => ({
  CarCommands: jest.fn(() => ({ handle: async () => false, disconnect: jest.fn() })),
}));
jest.mock("./publishCarState", () => ({ publishCarState: async () => {} }));
jest.mock("./testDrive", () => ({
  stopTestDrive: async () => {},
  startTestDrive: async () => {},
  prepareAutoDrive: async () => {},
  simulatedSessionId: () => null,
}));
jest.mock("./nativeCar", () => ({ nativeCar: jest.fn() }));

import { createInvisibleNavigation } from "../navigation/createForegroundNavigation";
import { registerForegroundCoordinator } from "../navigation/foregroundCoordinator";
import type { NavigationCoordinator } from "../navigation/NavigationCoordinator";
import { startCarRuntime } from "./carRuntime";
import { nativeCar } from "./nativeCar";

it("uses the phone composition without constructing another chain and resolves on detach", async () => {
  const unregister = registerForegroundCoordinator({} as NavigationCoordinator);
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
  const unregister = registerForegroundCoordinator({} as NavigationCoordinator);
  await disposed;
  expect(dispose).toHaveBeenCalledTimes(1);
  connected = false;
  listener?.({ command: "detach" });
  await Promise.all([task, duplicate]);
  expect(dispose).toHaveBeenCalledTimes(1);
  unregister();
});
it("ignores a detach from an ended session once the next car session is connected", async () => {
  const unregister = registerForegroundCoordinator({} as NavigationCoordinator);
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
