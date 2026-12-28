import { MAX_SAVED_FILE_BYTES } from "@openmapx/core/navigation";
import { en } from "@openmapx/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadFile } from "@/lib/downloadFile";
import { type BridgeClient, NativeCommandError } from "@/lib/mobile/bridgeClient";
import { CHANNEL_GLOBAL } from "@/lib/mobile/mobileShellEnvironment";
import { setShellFileSave } from "@/lib/mobile/saveInApp";
import { SessionAuthorityBoundary } from "@/providers/SessionAuthorityBoundary";
import { fileSaveSignal } from "@/stores/fileSaveStore";
import { FileSaveNotice } from "./FileSaveNotice";

const session = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => session.current,
}));
const sessionOf = (userId: string | null) => ({
  data: userId && { user: { id: userId }, session: { id: `session-${userId}` } },
  isPending: false,
  error: null,
});

const request = vi.fn<BridgeClient["request"]>();
const share = vi.fn<Navigator["share"]>();
const file = new Blob([new Uint8Array(30_000).fill(7)], { type: "application/zip" });

type Reply = Awaited<ReturnType<BridgeClient["request"]>>;
const reply = (type: string, payload = {}) => ({ type, payload }) as Reply;
/** Takes every frame, and answers the dialog as told. */
const answerDialog = (answer: () => Reply | Promise<Reply>) =>
  request.mockImplementation(async (type) =>
    type === "export.save" ? answer() : reply("export.appended"),
  );
const notice = () => screen.findByRole("alert");
const question = () => screen.findByRole("dialog", { name: "Save “a.zip”?" });
const answerQuestion = (name: string) => userEvent.click(screen.getByRole("button", { name }));

const page = () => (
  <NextIntlClientProvider locale="en" messages={en}>
    <SessionAuthorityBoundary>
      <FileSaveNotice />
    </SessionAuthorityBoundary>
  </NextIntlClientProvider>
);
let view: ReturnType<typeof render>;
function signInAs(userId: string | null) {
  session.current = sessionOf(userId);
  view.rerender(page());
}

beforeEach(() => {
  vi.stubGlobal(CHANNEL_GLOBAL, { nonce: "nonce-abc" });
  session.current = sessionOf("ada");
  view = render(page());
});
afterEach(() => {
  setShellFileSave(Promise.resolve(null));
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("saving a file in the Android app", () => {
  beforeEach(() => setShellFileSave(Promise.resolve({ request })));

  it("hands the whole file over in frames and has the app ask where to save it", async () => {
    answerDialog(() => reply("export.saved", { status: "saved" }));

    await expect(downloadFile(file, "a/b.zip")).resolves.toBe(true);

    expect(request.mock.calls.map(([type, payload]) => [type, payload])).toEqual([
      ["export.append", { offset: 0, data: expect.any(String), byteLength: 24_576 }],
      ["export.append", { offset: 24_576, data: expect.any(String), byteLength: 5_424 }],
      ["export.save", { name: "a_b.zip", byteLength: 30_000 }],
    ]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["cancelled", () => reply("export.saved", { status: "cancelled" })],
    ["failed", () => Promise.reject(new NativeCommandError("failed"))],
    ["busy", () => Promise.reject(new NativeCommandError("busy"))],
  ] as const)("says that saving was %s", async (kind, answer) => {
    answerDialog(answer);
    await expect(downloadFile(file, "a.zip")).resolves.toBe(false);
    expect(await notice()).toHaveTextContent(en.fileSave[kind]);
  });

  it("keeps the file for a tap when the app was in the background", async () => {
    answerDialog(() => Promise.reject(new NativeCommandError("inactive")));
    const saved = downloadFile(file, "a.zip");
    expect(await question()).toHaveTextContent(en.fileSave.ready);

    answerDialog(() => reply("export.saved", { status: "saved" }));
    await answerQuestion(en.fileSave.save);
    await expect(saved).resolves.toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("refuses a second file while the first one is being saved", async () => {
    let finish!: (reply: Reply) => void;
    answerDialog(() => new Promise((resolve) => (finish = resolve)));
    const first = downloadFile(file, "first.zip");
    await expect(downloadFile(file, "second.zip")).resolves.toBe(false);
    expect(await notice()).toHaveTextContent(en.fileSave.busy);

    await vi.waitFor(() => expect(finish).toBeDefined());
    finish(reply("export.saved", { status: "saved" }));
    await expect(first).resolves.toBe(true);
  });

  it("waits for the app to say what it can do", async () => {
    let shakeHands!: (client: { request: typeof request }) => void;
    setShellFileSave(new Promise((resolve) => (shakeHands = resolve)));
    answerDialog(() => reply("export.saved", { status: "saved" }));
    const saved = downloadFile(file, "a.zip");
    shakeHands({ request });
    await expect(saved).resolves.toBe(true);
  });

  it("sends nothing more of a file once its user has signed out", async () => {
    let takeFrame!: () => void;
    request.mockImplementation(
      () => new Promise((resolve) => (takeFrame = () => resolve(reply("export.appended")))),
    );
    const saved = downloadFile(file, "a.zip");
    await vi.waitFor(() => expect(takeFrame).toBeDefined());
    signInAs(null);
    takeFrame();
    await expect(saved).resolves.toBe(false);
    expect(request).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sends nothing of a file that is too large", async () => {
    const large = Object.defineProperty(new Blob(["x"]), "size", {
      value: MAX_SAVED_FILE_BYTES + 1,
    });
    await expect(downloadFile(large, "a.zip")).resolves.toBe(false);
    expect(await notice()).toHaveTextContent(en.fileSave.tooLarge);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("saving a file in the iOS app", () => {
  beforeEach(() => {
    Object.assign(navigator, { share, canShare: () => true });
  });
  afterEach(() => {
    Object.assign(navigator, { share: undefined, canShare: undefined });
  });

  it("opens the share sheet within the tap that asked for the file", async () => {
    share.mockResolvedValue();
    const saved = downloadFile(file, "a.zip");
    expect(share).toHaveBeenCalledOnce();
    const shared = share.mock.calls[0]?.[0]?.files?.[0];
    expect([shared?.name, shared?.type, shared?.size]).toEqual(["a.zip", file.type, file.size]);
    await expect(saved).resolves.toBe(true);
  });

  it("asks for a new tap when loading the file took too long", async () => {
    share.mockRejectedValueOnce(new DOMException("", "NotAllowedError"));
    share.mockResolvedValueOnce();
    const saved = downloadFile(file, "a.zip");
    expect(await question()).toHaveTextContent(en.fileSave.ready);
    await answerQuestion(en.fileSave.save);
    await expect(saved).resolves.toBe(true);
    expect(share).toHaveBeenCalledTimes(2);
  });

  it("gives the file up when the user declines, and not for a second file", async () => {
    share.mockRejectedValue(new DOMException("", "NotAllowedError"));
    const saved = downloadFile(file, "a.zip");
    await question();
    await expect(downloadFile(file, "second.zip")).resolves.toBe(false);
    expect(await notice()).toHaveTextContent(en.fileSave.busy);
    await question();
    await answerQuestion(en.common.cancel);
    await expect(saved).resolves.toBe(false);
    expect(share).toHaveBeenCalledOnce();
  });

  it("does not offer the next account a file of the one that signed out", async () => {
    share.mockRejectedValue(new DOMException("", "NotAllowedError"));
    const beforeLoading = fileSaveSignal();
    const waiting = downloadFile(file, "a.zip");
    await question();

    signInAs(null);
    await expect(waiting).resolves.toBe(false);
    signInAs("ben");
    expect(screen.queryByRole("dialog")).toBeNull();

    // Another export of that account, which was still loading.
    await expect(downloadFile(file, "late.zip", beforeLoading)).resolves.toBe(false);
    expect(share).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["AbortError", "cancelled"],
    ["InvalidStateError", "busy"],
    ["DataError", "failed"],
  ] as const)("tells a %s as %s", async (name, kind) => {
    share.mockRejectedValue(new DOMException("", name));
    await expect(downloadFile(file, "a.zip")).resolves.toBe(false);
    expect(await notice()).toHaveTextContent(en.fileSave[kind]);
  });
});

it("asks for an update of an app that cannot save files", async () => {
  await expect(downloadFile(file, "a.zip")).resolves.toBe(false);
  expect(await notice()).toHaveTextContent(en.fileSave.unsupported);
});
