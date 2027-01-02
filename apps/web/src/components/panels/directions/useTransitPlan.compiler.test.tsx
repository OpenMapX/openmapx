import { resolve } from "node:path";
import * as TanStackQuery from "@tanstack/react-query";
import * as React from "react";
import * as compilerRuntime from "react/compiler-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, createQueryWrapper, createTestQueryClient, renderHook, waitFor } from "@/test";
import { loadReactCompiledModule } from "@/test/reactCompiler";
import * as envelope from "../../../../../../packages/core/src/hooks/transit/useMobilityEnvelope";

const fetchTransitPlan = vi.fn();

const { useTransitPlan } = loadReactCompiledModule<
  typeof import("../../../../../../packages/core/src/hooks/transit/useTransitPlan")
>(
  resolve(
    import.meta.dirname,
    "../../../../../../packages/core/src/hooks/transit/useTransitPlan.ts",
  ),
  {
    react: React,
    "react/compiler-runtime": compilerRuntime,
    "@tanstack/react-query": TanStackQuery,
    "../../api/transit": {
      fetchTransitPlan,
      transitPlanQueryKey: (query: unknown) => ["transit-plan", query],
    },
    "./useMobilityEnvelope": envelope,
  },
);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fetchTransitPlan.mockReset().mockResolvedValue({
    data: { itineraries: [] },
    attributions: [],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// The compiler keeps a clock that was read while rendering, and with it the
// minute the panel was opened in.
it("searches a trip that leaves now for the minute it is changed in", async () => {
  const client = createTestQueryClient();
  vi.setSystemTime("2026-10-23T05:20:10Z");
  const { rerender } = renderHook(
    ({ destination }: { destination: [number, number] }) =>
      useTransitPlan({ origin: [13, 52], destination }),
    { initialProps: { destination: [14, 53] }, wrapper: createQueryWrapper(client) },
  );
  await waitFor(() => expect(fetchTransitPlan).toHaveBeenCalledTimes(1));
  vi.setSystemTime("2026-10-23T05:56:10Z");
  rerender({ destination: [15, 54] });
  await waitFor(() => expect(fetchTransitPlan).toHaveBeenCalledTimes(2));
  expect(fetchTransitPlan.mock.calls.map(([search]) => search.time)).toEqual([
    "2026-10-23T05:20:00Z",
    "2026-10-23T05:56:00Z",
  ]);
  client.clear();
});
