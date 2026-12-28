import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnvProvider } from "@/integration-api/runtime/EnvProvider";
import type { ClientEnv } from "@/integration-api/runtime/env";
import { Providers } from "./providers";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const navigation = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => navigation.pathname }));

/**
 * The phone and car trees boot sessions, storage and integrations that jsdom
 * cannot run; each is replaced by a pass-through that marks where it rendered.
 */
const { passThrough, empty } = vi.hoisted(() => ({
  passThrough:
    (name: string) =>
    ({ children }: { children?: ReactNode }) => <div data-provider={name}>{children}</div>,
  empty: () => null,
}));

vi.mock("./car/CarProviders", () => ({ CarProviders: passThrough("car") }));
vi.mock("@/components/admin/AdminDraftProvider", () => ({ AdminDraftRoot: passThrough("phone") }));
vi.mock("../components/admin/ImpersonationBanner", () => ({ ImpersonationBanner: empty }));
vi.mock("../components/auth/AuthPromptHost", () => ({ AuthPromptHost: empty }));
vi.mock("../components/FileSaveNotice", () => ({ FileSaveNotice: passThrough("file-save") }));
vi.mock("../components/MutationErrorNotice", () => ({ MutationErrorNotice: empty }));
vi.mock("../components/pwa/SavedPlacesMirror", () => ({ SavedPlacesMirror: empty }));
vi.mock("../components/pwa/ThemeColorSync", () => ({ ThemeColorSync: empty }));
vi.mock("../lib/mobile/CarDestinationsPublisher", () => ({ CarDestinationsPublisher: empty }));
vi.mock("../lib/mobile/MobileRuntimeProvider", () => ({
  MobileRuntimeProvider: passThrough("mobile-runtime"),
}));
vi.mock("../lib/navigation/trip/ArrivalShareGuard", () => ({ ArrivalShareGuard: empty }));
vi.mock("../lib/navigation/trip/TripSettingsSync", () => ({ TripSettingsSync: empty }));
vi.mock("../lib/queryPersister", () => ({ createIdbPersister: () => null }));
vi.mock("../lib/recentMapDataCache", () => ({
  enforceRecentMapDataCachePreference: async () => {},
  isRecentMapDataQueryKey: () => false,
  QUERY_CACHE_BUSTER: "test",
  QUERY_CACHE_KEY: "test",
}));
vi.mock("../providers/IntegrationProvider", () => ({
  IntegrationProvider: passThrough("integrations"),
}));
vi.mock("../providers/KeypairSessionGuard", () => ({ KeypairSessionGuard: empty }));
vi.mock("../providers/MangroveSignerSessionGuard", () => ({ MangroveSignerSessionGuard: empty }));
vi.mock("../providers/MangroveTransportProvider", () => ({
  MangroveTransportProvider: passThrough("mangrove"),
}));
vi.mock("../providers/PersonalTimelineSessionGuard", () => ({
  PersonalTimelineSessionGuard: empty,
}));
vi.mock("../providers/SessionAuthorityBoundary", () => ({
  SessionAuthorityBoundary: passThrough("session"),
}));

const API_URL = "https://maps.example.test";
const FAILED =
  "The update to v1.1.0 did not complete. An administrator must run “openmapx update status” on the host.";

const env: ClientEnv = {
  apiUrl: API_URL,
  mapStyleUrl: "",
  tilesUrl: "",
  styleProvider: "openmapx",
  trafficTileUrlTemplate: "",
  cyclOsmTileUrlTemplate: "",
  terrainDemTilejsonUrl: "",
  terrainDemTileUrlTemplate: "",
  terrainDemEncoding: "mapbox",
  terrainContourMode: "vector",
  terrainContourTilejsonUrl: "",
  terrainAttributionName: "",
  terrainAttributionUrl: "",
  martinBaseUrl: "",
  streetDetailTilesUrl: "",
};

function stubFetch(apiStatus: number): void {
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `${API_URL}/api/status`) {
      return Promise.resolve(
        new Response("Bad Gateway", {
          status: apiStatus,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    if (url === "/update-status") {
      return Promise.resolve(Response.json({ version: 1, state: "failed", toRelease: "v1.1.0" }));
    }
    return Promise.reject(new TypeError(`Unexpected request ${url}`));
  });
}

function renderProviders() {
  return render(
    <EnvProvider config={env}>
      <Providers>
        <div>app</div>
      </Providers>
    </EnvProvider>,
  );
}

beforeEach(() => {
  navigation.pathname = "/";
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Providers", () => {
  it.each([
    ["phone", "/"],
    ["car", "/car"],
  ])("replaces the %s tree with the maintenance page while the API is down", async (tree, path) => {
    navigation.pathname = path;
    stubFetch(502);
    const { container } = renderProviders();
    expect(container.querySelector(`[data-provider="${tree}"]`)).not.toBeNull();
    expect(await screen.findByText(FAILED)).toBeVisible();
    expect(screen.queryByText("app")).toBeNull();
    expect(container.querySelector(`[data-provider="${tree}"]`)).toBeNull();
  });

  it("renders the app inside its tree while the API answers", async () => {
    stubFetch(200);
    const { container } = renderProviders();
    expect(await screen.findByText("app")).toBeVisible();
    expect(
      container.querySelector('[data-provider="phone"] [data-provider="integrations"]'),
    ).not.toBeNull();
    // A file that waits to be saved must not outlive the account it belongs to.
    expect(
      container.querySelector('[data-provider="session"] [data-provider="file-save"]'),
    ).not.toBeNull();
  });
});
