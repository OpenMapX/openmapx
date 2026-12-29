import { afterEach, expect, it, vi } from "vitest";
import { act, createQueryWrapper, createTestQueryClient, renderHook, waitFor } from "@/test";
import { useSavedNoteDraft } from "./useSavedNoteDraft";

vi.mock("../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({ data: { user: { id: "owner" } } }),
}));

afterEach(() => vi.unstubAllGlobals());

it("closes a reopened editor after its pending note succeeds without sending it twice", async () => {
  const request = Promise.withResolvers<Response>();
  const fetch = vi.fn(() => request.promise);
  vi.stubGlobal("fetch", fetch);
  const client = createTestQueryClient();
  const wrapper = createQueryWrapper(client);
  const id = "0193e4a0-0000-7000-8000-000000000101";
  const first = renderHook(() => useSavedNoteDraft(id, "Old", vi.fn()), { wrapper });
  act(() => first.result.current.setValue("New"));
  act(() => {
    void first.result.current.saveDraft(Symbol());
  });
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  first.unmount();

  const close = vi.fn();
  const next = renderHook(() => useSavedNoteDraft(id, "Old", close), { wrapper });
  expect(next.result.current.value).toBe("New");
  const token = Symbol();
  await act(() => next.result.current.saveDraft(token));
  expect(close).not.toHaveBeenCalled();
  request.resolve(Response.json({ ok: true }));
  await waitFor(() => expect(close).toHaveBeenCalledWith(token));
  expect(fetch).toHaveBeenCalledOnce();
  next.unmount();
  client.clear();
});
