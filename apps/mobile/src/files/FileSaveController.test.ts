import type { WebToNativeMessage } from "@openmapx/core/navigation";
import { FileSaveController, type NativeFileSave } from "./FileSaveController";

const native = {
  appendAsync: jest.fn<Promise<string>, [number, string]>(),
  saveAsync: jest.fn<Promise<string>, [string, number]>(),
  discardAsync: jest.fn(async () => true),
} satisfies NativeFileSave;
const send = jest.fn();
let active = true;

const command = (type: string, payload: object) =>
  ({ type, payload, messageId: "w1", channelNonce: "n1" }) as WebToNativeMessage;
const append = command("export.append", { offset: 0, data: "AQID", byteLength: 3 });
const save = command("export.save", { name: "../Trip.gpx", byteLength: 3 });

async function answer(message: WebToNativeMessage, module: NativeFileSave | null = native) {
  await new FileSaveController({ native: module, isAppActive: () => active, send }).dispatch(
    message,
  );
  expect(send).toHaveBeenCalledTimes(1);
  const [type, payload, stamp] = send.mock.calls[0];
  expect(stamp).toEqual({ forMessageId: "w1", channelNonce: "n1" });
  return [type, payload];
}

beforeEach(() => {
  jest.clearAllMocks();
  active = true;
});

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

it("drops the file after a failure, and tells the page nothing the system said", async () => {
  native.saveAsync.mockRejectedValue(new Error("/data/user/0/secret"));
  expect(await answer(save)).toEqual(["native.error", { code: "failed" }]);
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
