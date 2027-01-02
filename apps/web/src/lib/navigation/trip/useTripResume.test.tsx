import { STORAGE_KEYS, useNavigationStore } from "@openmapx/core";
import { groundSessionFixture } from "@openmapx/navigation-session/testing";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showGroundTrip } from "@/test/trips";
import { CHANNEL_GLOBAL } from "../../mobile/mobileShellEnvironment";

const kept = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../../idbStore", () => ({
  idbGet: async (key: string) => structuredClone(kept.get(key)),
  idbSet: async (key: string, value: unknown) => void kept.set(key, value),
  idbDelete: async (key: string) => void kept.delete(key),
}));

interface Account {
  data: { user: { id: string } } | null;
  isPending: boolean;
  isRefetching?: boolean;
  error?: Error;
}
const signedIn = (id: string): Account => ({ data: { user: { id } }, isPending: false });
const visitor: Account = { data: null, isPending: false };

/** What React has rendered of the account, and what the auth client knows by now. */
const auth = vi.hoisted(() => ({ rendered: null as unknown, current: null as unknown }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => auth.rendered,
  authClient: {
    $store: {
      atoms: {
        session: {
          get value() {
            return auth.current;
          },
        },
      },
    },
  },
}));
const resume = vi.fn(async (_offered: SavedTripState, _wanted: () => boolean) => {});
const runtime = { pageTrip: { resume } };
vi.mock("../../mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));

import type { SavedTripState } from "./tripCheckpoint";
import { useTripResume } from "./useTripResume";

const KEY = STORAGE_KEYS.navigationSession.key;

function keepTrip(ownerId: string | null, ageMs = 0) {
  const startedAtMs = Date.now() - ageMs;
  const session = groundSessionFixture({
    status: "active",
    startedAtMs,
    updatedAtMs: startedAtMs,
    expiresAtMs: startedAtMs + 60 * 60_000,
  });
  kept.set(KEY, { ownerId, session });
  return session;
}

function signIn(account: Account) {
  auth.rendered = account;
  auth.current = account;
}

/** Mounts the hook and lets it look for a saved trip. */
async function open() {
  const view = renderHook(() => useTripResume());
  await act(() => vi.dynamicImportSettled());
  return view;
}

beforeEach(() => {
  kept.clear();
  resume.mockClear();
  signIn(signedIn("me"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  useNavigationStore.getState().clearTrip();
});

describe("useTripResume", () => {
  it.each([
    ["an account", signedIn("me"), "me"],
    ["a visitor", visitor, null],
  ])("offers %s its own trip and goes on only when told to", async (_name, account, ownerId) => {
    signIn(account);
    const { sessionId, revision } = keepTrip(ownerId);
    const { result } = await open();
    await waitFor(() => expect(result.current.pending).toMatchObject({ ownerId, revision }));
    expect(resume).not.toHaveBeenCalled();
    act(() => result.current.accept());
    expect(resume).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, revision }),
      expect.any(Function),
    );
  });

  it("unlocks speech within the tap, before the trip is resumed", async () => {
    const order: string[] = [];
    vi.stubGlobal("speechSynthesis", {
      cancel: () => undefined,
      speak: (utterance: { volume: number }) => order.push(`speak at volume ${utterance.volume}`),
    });
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    resume.mockImplementationOnce(async () => void order.push("resume"));
    keepTrip("me");
    const { result } = await open();
    await waitFor(() => expect(result.current.pending).not.toBeNull());
    expect(order).toEqual([]);
    act(() => result.current.accept());
    expect(order).toEqual(["speak at volume 0", "resume"]);
  });

  it.each([
    ["another account", signedIn("you")],
    ["nobody", visitor],
  ])("removes the trip when %s is signed in", async (_name, account) => {
    signIn(account);
    keepTrip("me");
    const { result } = await open();
    await waitFor(() => expect(kept.size).toBe(0));
    expect(result.current.pending).toBeNull();
  });

  it.each<[string, Partial<Account>]>([
    ["is loading", { isPending: true }],
    ["is looked up again", { isRefetching: true }],
    ["could not be looked up", { error: new Error("offline") }],
  ])("keeps the trip to itself while the account %s", async (_name, unknown) => {
    signIn({ ...signedIn("me"), ...unknown });
    keepTrip("me");
    const { result, rerender } = await open();
    expect(result.current.pending).toBeNull();
    expect(kept.size).toBe(1);
    signIn(signedIn("me"));
    rerender();
    await waitFor(() => expect(result.current.pending?.ownerId).toBe("me"));
  });

  it("withdraws the offer when the account changes", async () => {
    keepTrip("me");
    const { result, rerender } = await open();
    await waitFor(() => expect(result.current.pending).not.toBeNull());
    // Another tab signed someone else in, which this page has not rendered yet.
    auth.current = signedIn("you");
    act(() => result.current.accept());
    expect(resume).not.toHaveBeenCalled();
    auth.rendered = auth.current;
    rerender();
    expect(result.current.pending).toBeNull();
    await waitFor(() => expect(kept.size).toBe(0));
  });

  it.each<[string, (view: Awaited<ReturnType<typeof open>>) => void]>([
    ["discards the trip", ({ result }) => result.current.discard()],
    ["leaves", ({ unmount }) => unmount()],
    [
      "signs out",
      ({ rerender }) => {
        signIn(visitor);
        rerender();
      },
    ],
  ])("does not go on any more when the user %s meanwhile", async (_what, leave) => {
    keepTrip("me");
    const view = await open();
    await waitFor(() => expect(view.result.current.pending).not.toBeNull());
    // The code that guides is still being fetched.
    resume.mockReturnValueOnce(new Promise(() => {}));
    act(() => view.result.current.accept());
    const wanted = resume.mock.calls[0]?.[1];
    expect(wanted?.()).toBe(true);
    act(() => leave(view));
    expect(wanted?.()).toBe(false);
  });

  it("forgets a trip that is discarded or too old", async () => {
    keepTrip("me");
    const { result, unmount } = await open();
    await waitFor(() => expect(result.current.pending).not.toBeNull());
    act(() => result.current.discard());
    expect(result.current.pending).toBeNull();
    await waitFor(() => expect(kept.size).toBe(0));
    unmount();

    keepTrip("me", 2 * 60 * 60_000);
    const later = await open();
    await waitFor(() => expect(kept.size).toBe(0));
    expect(later.result.current.pending).toBeNull();
  });

  it("offers nothing while a trip is shown", async () => {
    const { route } = keepTrip("me").payload.startPackage;
    const { result } = await open();
    await waitFor(() => expect(result.current.pending).not.toBeNull());
    act(() => showGroundTrip(route as never));
    expect(result.current.pending).toBeNull();
    expect(kept.size).toBe(1);
  });

  it("does not offer a trip again that was gone on with and then ended", async () => {
    const { route } = keepTrip("me").payload.startPackage;
    const { result } = await open();
    await waitFor(() => expect(result.current.pending).not.toBeNull());
    await act(async () => {
      result.current.accept();
      showGroundTrip(route as never);
    });
    kept.clear();
    act(() => useNavigationStore.getState().clearTrip());
    expect(result.current.pending).toBeNull();
  });

  it("leaves a saved trip alone in the installed app", async () => {
    vi.stubGlobal(CHANNEL_GLOBAL, { nonce: "abc123" });
    keepTrip("you");
    const { result } = await open();
    expect(result.current.pending).toBeNull();
    expect(kept.size).toBe(1);
  });
});
