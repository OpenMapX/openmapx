import { resolve } from "node:path";
import * as TanStackQuery from "@tanstack/react-query";
import { QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import * as compilerRuntime from "react/compiler-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, createTestQueryClient, render, screen } from "@/test";
import { loadReactCompiledModule } from "@/test/reactCompiler";

const compiled = loadReactCompiledModule<typeof import("./useCachedQueryData")>(
  resolve(import.meta.dirname, "useCachedQueryData.ts"),
  {
    react: React,
    "react/compiler-runtime": compilerRuntime,
    "@tanstack/react-query": TanStackQuery,
  },
);

afterEach(() => {
  cleanup();
});

describe("useCachedQueryData under React Compiler", () => {
  it("reflects cache insertion, replacement, and removal", () => {
    const queryClient = createTestQueryClient();
    const drivingKey: TanStackQuery.QueryKey = ["directions", "driving"];
    const cyclingKey: TanStackQuery.QueryKey = ["directions", "cycling"];
    const keys: readonly TanStackQuery.QueryKey[] = [drivingKey, cyclingKey];

    function DurationsProbe() {
      const plans = compiled.useCachedQueryData<{ duration: string }>(keys);
      return (
        <div>
          <span data-testid="driving">{plans[0]?.duration ?? "none"}</span>
          <span data-testid="cycling">{plans[1]?.duration ?? "none"}</span>
        </div>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <DurationsProbe />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("driving")).toHaveTextContent("none");
    expect(screen.getByTestId("cycling")).toHaveTextContent("none");

    // Insert cached data for driving
    act(() => {
      queryClient.setQueryData(drivingKey, { duration: "10 min" });
    });
    expect(screen.getByTestId("driving")).toHaveTextContent("10 min");
    expect(screen.getByTestId("cycling")).toHaveTextContent("none");

    // Replace cached data (even within the same millisecond)
    act(() => {
      queryClient.setQueryData(drivingKey, { duration: "12 min" });
      queryClient.setQueryData(cyclingKey, { duration: "25 min" });
    });
    expect(screen.getByTestId("driving")).toHaveTextContent("12 min");
    expect(screen.getByTestId("cycling")).toHaveTextContent("25 min");

    // Remove one cached entry
    act(() => {
      queryClient.removeQueries({ queryKey: drivingKey, exact: true });
    });
    expect(screen.getByTestId("driving")).toHaveTextContent("none");
    expect(screen.getByTestId("cycling")).toHaveTextContent("25 min");

    act(() => {
      queryClient.clear();
    });
  });
});
