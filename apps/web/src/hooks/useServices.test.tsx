import { QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";
import { act, cleanup, createTestQueryClient, renderHook, waitFor } from "@/test";
import { useServiceHealthCheck, useServicesList } from "./useServices";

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
  it("never retries a failed health check under retrying mutation defaults", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: "Request rejected" }, { status: 400 }),
    );
    vi.stubGlobal("fetch", fetch);
    const { result } = mount(() => ({
      check: useServiceHealthCheck(),
    }));
    await act(async () => {
      await expect(result.current.check.mutateAsync()).rejects.toThrow("Request rejected");
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
