import type { WebToNativeMessage } from "@openmapx/core/navigation";
import { FileSaveController, type NativeFileSave } from "./FileSaveController";

const native = {
  appendAsync: jest.fn<Promise<string>, [number, string]>(),
  saveAsync: jest.fn<Promise<string>, [string, number]>(),
  discardAsync: jest.fn(async () => true),
} satisfies NativeFileSave;
const send = jest.fn();
let active = true;
let document = 1;

const command = (type: string, payload: object, channelGeneration = 1) =>
  ({
    type,
    payload,
    messageId: "w1",
    channelNonce: "n1",
    channelGeneration,
  }) as unknown as WebToNativeMessage;
const appendAt = (offset: number, generation?: number) =>
  command("export.append", { offset, data: "AQID", byteLength: 3 }, generation);
const append = appendAt(0);
const save = command("export.save", { name: "../Trip.gpx", byteLength: 3 });

const controller = (module: NativeFileSave | null = native) =>
  new FileSaveController({
    native: module,
    isAppActive: () => active,
    isCurrent: (_nonce, generation) => generation === document,
    send,
  });

async function answer(message: WebToNativeMessage, module: NativeFileSave | null = native) {
  await controller(module).dispatch(message);
  expect(send).toHaveBeenCalledTimes(1);
  const [type, payload, stamp] = send.mock.calls[0];
  expect(stamp).toEqual({ forMessageId: "w1", channelNonce: "n1", channelGeneration: 1 });
  return [type, payload];
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  active = true;
  document = 1;
});

afterEach(() => jest.useRealTimers());

it("collects a frame and asks where to save the file, under a name without a path", async () => {
  native.appendAsync.mockResolvedValue("appended");
  expect(await answer(append)).toEqual(["export.appended", {}]);
  expect(native.appendAsync).toHaveBeenCalledWith(0, "AQID");

  send.mockClear();
  native.saveAsync.mockResolvedValue("saved");
  expect(await answer(save)).toEqual(["export.saved", { status: "saved" }]);
  expect(native.saveAsync).toHaveBeenCalledWith("_Trip.gpx", 3);
});

it("reports that the user cancelled", async () => {
  native.saveAsync.mockResolvedValue("cancelled");
  expect(await answer(save)).toEqual(["export.saved", { status: "cancelled" }]);
});

it("opens no dialog for an app in the background and drops the file", async () => {
  active = false;
  expect(await answer(save)).toEqual(["native.error", { code: "inactive" }]);
  expect(native.saveAsync).not.toHaveBeenCalled();
  expect(native.discardAsync).toHaveBeenCalledTimes(1);
});

// The next page may be handing over a file by the time an answer arrives.
it.each([append, save])(
  "leaves the file to the module after a failure, and tells the page nothing the system said",
  async (step) => {
    native.appendAsync.mockRejectedValue(new Error("/data/user/0/secret"));
    native.saveAsync.mockRejectedValue(new Error("/data/user/0/secret"));
    expect(await answer(step)).toEqual(["native.error", { code: "failed" }]);
    expect(native.discardAsync).not.toHaveBeenCalled();
  },
);

it("does nothing for a page that is gone", async () => {
  document = 2;
  const files = controller();
  await files.dispatch(append);
  await files.dispatch(save);
  expect(native.appendAsync).not.toHaveBeenCalled();
  expect(native.saveAsync).not.toHaveBeenCalled();
  expect(native.discardAsync).not.toHaveBeenCalled();
});

it("drops a file the page stopped sending, but not one the user is asked about", async () => {
  native.appendAsync.mockResolvedValue("appended");
  native.saveAsync.mockReturnValue(new Promise(() => {}));
  const files = controller();
  await files.dispatch(append);
  jest.advanceTimersByTime(59_000);
  await files.dispatch(appendAt(3));
  jest.advanceTimersByTime(59_000);
  expect(native.discardAsync).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1_000);
  expect(native.discardAsync).toHaveBeenCalledTimes(1);

  await files.dispatch(append);
  void files.dispatch(save);
  jest.advanceTimersByTime(600_000);
  expect(native.discardAsync).toHaveBeenCalledTimes(1);
});

it("leaves the file of an open dialog alone", async () => {
  native.appendAsync.mockResolvedValue("busy");
  expect(await answer(append)).toEqual(["native.error", { code: "busy" }]);
  expect(native.discardAsync).not.toHaveBeenCalled();
});

it("refuses where the app has no way to save files", async () => {
  expect(await answer(save, null)).toEqual(["native.error", { code: "unsupported-capability" }]);
});
