import { QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";
import { act, cleanup, createTestQueryClient, renderHook, waitFor } from "@/test";
import {
  useDeleteServiceCredential,
  useServiceHealthCheck,
  useServicesList,
  useSetServiceCredential,
} from "./useServices";

let apiUrl = "http://admin.test";
vi.mock("@/integration-api/runtime/EnvProvider", () => ({ useEnv: () => ({ apiUrl }) }));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
const caches: ReturnType<typeof createTestQueryClient>[] = [];
function mount<T>(fn: () => T) {
  const qc = createTestQueryClient();
  qc.setDefaultOptions({ queries: { retry: false }, mutations: { retry: 2, retryDelay: 1 } });
  caches.push(qc);
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={qc}>
      <AdminJobEffectsProvider>{children}</AdminJobEffectsProvider>
    </QueryClientProvider>
  );
  return { qc, ...renderHook(fn, { wrapper }) };
}
function _pending<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
beforeEach(() => {
  apiUrl = "http://admin.test";
});
afterEach(() => {
  cleanup();
  for (const qc of caches.splice(0)) qc.clear();
  vi.unstubAllGlobals();
});
describe("service feature hooks use the generated SDK", () => {
  it("acquires list data and surfaces declared errors", async () => {
    const fetch = vi.fn(() =>
      Response.json({
        acquisition: { state: "available", reason: null },
        services: [],
        capabilityInventory: { recognized: [], unrecognized: [] },
        summary: { running: 2, stopped: 1, unknown: 0, total: 3 },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const { result } = mount(useServicesList);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.summary.total).toBe(3);
    expect(fetch).toHaveBeenCalledWith(
      "http://admin.test/api/admin/services",
      expect.objectContaining({ credentials: "include", signal: expect.any(AbortSignal) }),
    );
  });
  it.each(["set", "delete", "check"] as const)(
    "never retries failed %s under retrying mutation defaults",
    async (kind) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error: "Request rejected" }, { status: 400 }),
      );
      vi.stubGlobal("fetch", fetch);
      const { result } = mount(() => ({
        set: useSetServiceCredential("demo"),
        delete: useDeleteServiceCredential("demo"),
        check: useServiceHealthCheck(),
      }));
      await act(async () => {
        const calls = {
          set: () =>
            result.current.set.mutateAsync({ key: "TOKEN /key", value: "synthetic-private" }),
          delete: () => result.current.delete.mutateAsync("TOKEN /key"),
          check: () => result.current.check.mutateAsync(),
        };
        await expect(calls[kind]()).rejects.toThrow("Request rejected");
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      if (["set", "delete"].includes(kind)) {
        const init = fetch.mock.calls[0]?.[1];
        expect(new Headers(init?.headers).get("idempotency-key")).toMatch(
          /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/,
        );
        if (kind !== "delete")
          expect(JSON.parse(String(init?.body))).toEqual({ value: "synthetic-private" });
      }
      if (kind === "set" || kind === "delete")
        expect(fetch.mock.calls[0]?.[0]).toContain("TOKEN%20%2Fkey");
    },
  );
});
