import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AdminDraftContext } from "@/lib/admin/AdminDraftProvider";
import { AdminDraftStore } from "@/lib/admin/adminDraftStore";
import { act, cleanup, createTestQueryClient, renderHook, waitFor } from "@/test";
import { useAcknowledgeAttention, useAttentionItems } from "./useAttention";

let apiUrl = "http://admin.test";
vi.mock("@/integration-api/runtime/EnvProvider", () => ({ useEnv: () => ({ apiUrl }) }));
const clients: ReturnType<typeof createTestQueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  focusManager.setFocused(undefined);
  apiUrl = "http://admin.test";
});
function mount<T>(hook: () => T, drafts: AdminDraftStore | null = null) {
  const client = createTestQueryClient();
  client.setDefaultOptions({
    queries: { retry: false, gcTime: Infinity },
    mutations: { retry: 2, retryDelay: 1 },
  });
  clients.push(client);
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>
      <AdminDraftContext.Provider value={drafts}>{children}</AdminDraftContext.Provider>
    </QueryClientProvider>
  );
  return { client, ...renderHook(hook, { wrapper }) };
}
it("shares a finite credentialed SDK read across consumers", async () => {
  const fetch = vi.fn(async () => Response.json({ items: [] }));
  vi.stubGlobal("fetch", fetch);
  const { result } = mount(() => [useAttentionItems(), useAttentionItems()]);
  await waitFor(() => expect(result.current.every((query) => query.isSuccess)).toBe(true));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    "http://admin.test/api/admin/attention",
    expect.objectContaining({ credentials: "include", signal: expect.any(AbortSignal) }),
  );
});
it("keeps reads and invalidations active with an unsaved draft", async () => {
  const drafts = new AdminDraftStore();
  drafts.bind({ apiUrl, actorId: "admin", role: "admin" });
  drafts.reconcile("settings", { label: "before" }, ["label"]);
  drafts.update("settings", { label: "edited" });
  const fetch = vi.fn(async () => Response.json({ items: [] }));
  vi.stubGlobal("fetch", fetch);
  const { client, result } = mount(useAttentionItems, drafts);
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["admin", "attention"] });
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(drafts.dirtyCount()).toBe(1);
});
it("polls every minute, pauses while hidden or a form is open, and catches up", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => Response.json({ items: [] }));
  vi.stubGlobal("fetch", fetch);
  const { client, result } = mount(useAttentionItems);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(result.current.isSuccess).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.append(document.createElement("input"));
  await act(async () => {
    document.body.append(dialog);
  });
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["admin", "attention"] });
  });
  visibility.mockReturnValue("visible");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  await act(async () => {
    dialog.remove();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(4);
});
it("shares a page observer until the last consumer unmounts", () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items: [] })),
  );
  const observe = vi.spyOn(MutationObserver.prototype, "observe");
  const first = mount(useAttentionItems);
  const second = mount(useAttentionItems);
  const bodyCalls = observe.mock.calls.flatMap(([target], index) =>
    target === document.body ? [index] : [],
  );
  expect(bodyCalls).toHaveLength(1);
  const observer = observe.mock.contexts[bodyCalls[0] ?? 0];
  if (!(observer instanceof MutationObserver)) throw new Error("Missing page observer");
  const disconnect = vi.spyOn(observer, "disconnect");
  first.unmount();
  expect(disconnect).not.toHaveBeenCalled();
  second.unmount();
  expect(disconnect).toHaveBeenCalledTimes(1);
  const third = mount(useAttentionItems);
  expect(observe.mock.calls.filter(([target]) => target === document.body)).toHaveLength(2);
  third.unmount();
});
it("does not retry a refused acknowledgement under retrying host defaults", async () => {
  const fetch = vi.fn(async () => Response.json({ error: "Unavailable" }, { status: 500 }));
  vi.stubGlobal("fetch", fetch);
  const { result } = mount(useAcknowledgeAttention);
  await act(async () => {
    await expect(result.current.mutateAsync("backup-restored")).rejects.toThrow("status 500");
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("invalidates only the captured origin after its view's API origin changes", async () => {
  let finish!: (response: Response) => void;
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const { client, result, rerender } = mount(useAcknowledgeAttention);
  for (const origin of [apiUrl, "http://replacement.test"])
    for (const name of ["attention", "overview"]) client.setQueryData(["admin", name, origin], {});
  act(() => result.current.mutate("backup-restored"));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  apiUrl = "http://replacement.test";
  rerender();
  await act(async () => {
    finish(new Response(null, { status: 204 }));
  });
  await waitFor(() =>
    expect(client.getQueryState(["admin", "attention", "http://admin.test"])?.isInvalidated).toBe(
      true,
    ),
  );
  expect(client.getQueryState(["admin", "attention", apiUrl])?.isInvalidated).toBe(false);
});
