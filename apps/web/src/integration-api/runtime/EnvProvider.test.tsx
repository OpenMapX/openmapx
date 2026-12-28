import type { MapConfig } from "@openmapx/core/map-config";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnvProvider, useEnv } from "./EnvProvider";
import { buildClientEnv } from "./env";
import { useBasemapEnv } from "./useBasemapEnv";

const selfHosted: MapConfig = {
  hostedBasemapProvider: "auto",
  onlineVectors: false,
  localQueriesOnly: false,
  imagery: {
    available: true,
    endpoint: "operator",
    revision: "a".repeat(24),
    id: "aerial",
    credit: "City survey",
    bounds: [6, 50, 8, 52],
    tileSize: 256,
    maxZoom: 19,
  },
  terrain: { available: false, reason: "unqualified" },
  contours: { available: false, reason: "unqualified" },
  selfHostedTilesUrl: "/tiles/data/openmapx.json",
  selfHostedGlyphsUrl: "/tiles",
  streetDetailTilesUrl: "/tiles/data/street_detail.json",
};
const hosted: MapConfig = {
  ...selfHosted,
  hostedBasemapProvider: "openfreemap",
  onlineVectors: true,
  imagery: { available: false, reason: "unconfigured" },
  selfHostedTilesUrl: "",
  selfHostedGlyphsUrl: "",
};

const answer = vi.fn<typeof fetch>();
beforeEach(() => {
  answer.mockReset();
  vi.stubGlobal("fetch", answer);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderEnv(config: MapConfig | undefined) {
  const initial = buildClientEnv(config, {});
  const wrapper = ({ children }: { children: ReactNode }) => (
    <EnvProvider config={initial}>{children}</EnvProvider>
  );
  const view = renderHook(() => ({ env: useEnv(), basemap: useBasemapEnv() }), { wrapper });
  return { initial, view };
}

async function poll() {
  const polls = answer.mock.calls.length;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    await Promise.resolve();
  });
  await waitFor(() => expect(answer.mock.calls.length).toBe(polls + 1));
  await act(async () => {
    await new Promise((done) => setTimeout(done, 0));
  });
}

describe("map configuration refresh", () => {
  it("keeps a self-hosted map and its local data when a refresh fails", async () => {
    const { view } = renderEnv(selfHosted);
    const before = view.result.current;
    answer.mockRejectedValue(new Error("offline"));
    await poll();

    expect(view.result.current.env).toMatchObject({
      localQueriesOnly: true,
      trafficTileUrlTemplate: "",
      basemapUnavailable: undefined,
      tilesUrl: "/tiles/data/openmapx.json",
      streetDetailTilesUrl: "/tiles/data/street_detail.json",
      imagery: selfHosted.imagery,
    });
    // Style consumers see no change at all, so no map reloads.
    expect(view.result.current.basemap).toBe(before.basemap);

    answer.mockImplementation(async () => Response.json(selfHosted));
    await poll();
    expect(view.result.current.env).toEqual(before.env);
    expect(view.result.current.basemap).toBe(before.basemap);
  });

  it.each(["rejected", "refused", "malformed"])(
    "withdraws the hosted basemap while a refresh is %s and restores it afterwards",
    async (kind) => {
      const { initial, view } = renderEnv(hosted);
      const before = view.result.current.basemap;
      expect(before.basemapProvider).toBe("openfreemap");
      answer.mockImplementation(async () => {
        if (kind === "rejected") throw new Error("offline");
        return kind === "refused"
          ? new Response(null, { status: 503 })
          : Response.json({ onlineVectors: true });
      });
      await poll();
      expect(view.result.current.env).toMatchObject({
        basemapProvider: "selfhosted",
        basemapUnavailable: "unconfirmed",
        localQueriesOnly: true,
        mapStyleUrl: "/tiles",
        tilesUrl: "/tiles/data/openmapx.json",
      });
      expect(view.result.current.basemap).not.toBe(before);

      const withdrawn = view.result.current.env;
      await poll();
      expect(view.result.current.env).toBe(withdrawn);

      answer.mockImplementation(async () => Response.json(hosted));
      await poll();
      expect(view.result.current.env).toEqual(initial);
    },
  );

  it("asks again after ten seconds while the server does not answer, then every minute", async () => {
    vi.useFakeTimers();
    const { initial, view } = renderEnv(hosted);
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    answer.mockRejectedValue(new Error("offline"));
    await pass(59_999);
    expect(answer).not.toHaveBeenCalled();
    await pass(1);
    expect(view.result.current.env.basemapUnavailable).toBe("unconfirmed");

    answer.mockImplementation(async () => Response.json(hosted));
    await pass(10_000);
    expect(answer).toHaveBeenCalledTimes(2);
    expect(view.result.current.env).toEqual(initial);
    await pass(59_999);
    expect(answer).toHaveBeenCalledTimes(2);
    await pass(1);
    expect(answer).toHaveBeenCalledTimes(3);
  });

  it("leaves only the last of several requests running, and none after the page is gone", async () => {
    const { view } = renderEnv(hosted);
    answer.mockImplementation(() => new Promise(() => {}));
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("online"));
    });
    const stopped = () => answer.mock.calls.map(([, init]) => init?.signal?.aborted);
    expect(stopped()).toEqual([true, false]);
    view.unmount();
    expect(stopped()).toEqual([true, true]);
  });

  it("asks soon when the page itself was loaded without an answer", async () => {
    vi.useFakeTimers();
    answer.mockImplementation(async () => Response.json(hosted));
    const { view } = renderEnv(undefined);
    expect(view.result.current.env.basemapUnavailable).toBe("unconfirmed");
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(view.result.current.env.basemapProvider).toBe("openfreemap");
    expect(view.result.current.env.basemapUnavailable).toBeUndefined();
  });
});
