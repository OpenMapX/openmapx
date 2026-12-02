import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFrameworkStrings } from "@/lib/frameworkStringsContext";
import { useIntegrationDisclosures } from "@/lib/integrationDisclosuresContext";
import { invalidateIntegrationRuntime } from "@/lib/integrationRuntimeQuery";
import { IntegrationProvider, useIntegrationSafeMode } from "./IntegrationProvider";

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "https://api.example.test" }),
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const COMMUNITY_INTEGRATION = {
  id: "community-layer",
  name: "Community layer",
  enabled: true,
  domains: ["map-overlay"],
  isBuiltIn: false,
  frontend: { mapLayer: true },
};

const fetchMock = vi.fn();
let runtimeMetadata: Record<string, unknown>;

function MetadataProbe() {
  const registry = useIntegrationRegistry();
  const disclosures = useIntegrationDisclosures();
  const strings = useFrameworkStrings();
  const safeMode = useIntegrationSafeMode();
  return (
    <>
      <span>{registry.get(COMMUNITY_INTEGRATION.id) ? "metadata-loaded" : "metadata-pending"}</span>
      <span data-testid="safe-mode">{String(safeMode)}</span>
      <span data-testid="disclosures">
        {disclosures === undefined ? "pending" : JSON.stringify(disclosures)}
      </span>
      <span data-testid="strings">{JSON.stringify(strings)}</span>
    </>
  );
}

function renderProvider({ publicOnly = false }: { publicOnly?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <IntegrationProvider publicOnly={publicOnly}>
          <span>child</span>
          <MetadataProbe />
        </IntegrationProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("IntegrationProvider runtime metadata", () => {
  beforeEach(() => {
    runtimeMetadata = {
      revision: "a".repeat(64),
      integrations: [COMMUNITY_INTEGRATION],
      frameworkStrings: {},
      disclosures: [],
      safeMode: false,
    };
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => Response.json(runtimeMetadata));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("provides the safe mode the payload reports", async () => {
    runtimeMetadata.safeMode = true;
    const { findByText, getByTestId } = renderProvider();
    expect(getByTestId("safe-mode").textContent).toBe("false");
    await findByText("metadata-loaded");
    expect(getByTestId("safe-mode").textContent).toBe("true");
  });

  it("replaces runtime metadata when an admin invalidates the shared query", async () => {
    const { client, findByText } = renderProvider();
    await findByText("metadata-loaded");

    runtimeMetadata = {
      revision: "b".repeat(64),
      integrations: [],
      frameworkStrings: {},
      disclosures: [],
      safeMode: false,
    };
    await act(() => invalidateIntegrationRuntime(client, "https://api.example.test"));

    await findByText("metadata-pending");
  });

  it("rejects malformed initial metadata instead of publishing it", async () => {
    runtimeMetadata = {
      integrations: [COMMUNITY_INTEGRATION],
      frameworkStrings: {},
      disclosures: [],
      safeMode: false,
    };
    const { client, queryByText } = renderProvider();
    await waitFor(() =>
      expect(client.getQueryState(["integrations", "https://api.example.test"])?.status).toBe(
        "error",
      ),
    );
    expect(queryByText("metadata-loaded")).toBeNull();
  });

  it("retains the last valid registry when a refreshed response is malformed", async () => {
    runtimeMetadata.frameworkStrings = { en: { nested: [true, null, 7] } };
    runtimeMetadata.disclosures = [
      { type: "email", provider: "smtp", vendorName: "", countryCode: "", transfer: "none" },
    ];
    const { client, findByText, getByTestId } = renderProvider();
    await findByText("metadata-loaded");
    const strings = getByTestId("strings").textContent;
    const disclosures = getByTestId("disclosures").textContent;
    runtimeMetadata = { integrations: [], frameworkStrings: {}, disclosures: [], safeMode: false };
    await act(() => invalidateIntegrationRuntime(client, "https://api.example.test"));
    await waitFor(() =>
      expect(client.getQueryState(["integrations", "https://api.example.test"])?.status).toBe(
        "error",
      ),
    );
    await findByText("metadata-loaded");
    expect(getByTestId("strings").textContent).toBe(strings);
    expect(getByTestId("disclosures").textContent).toBe(disclosures);
  });

  it.each([
    [false, 1],
    [true, 0],
  ])("with publicOnly %s, requests %i message files", async (publicOnly, expected) => {
    runtimeMetadata.integrations = [
      {
        ...COMMUNITY_INTEGRATION,
        files: { digest: "1".repeat(64), webEntry: "dist/web/index.mjs", messageLocales: ["en"] },
      },
    ];
    const messageRequests = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/messages/"));
    const { findByText } = renderProvider({ publicOnly });
    await findByText("metadata-loaded");
    if (expected > 0) await waitFor(() => expect(messageRequests()).toHaveLength(expected));
    await act(async () => {});
    expect(messageRequests()).toHaveLength(expected);
  });

  it("keeps disclosures pending during acquisition and permits fallback after initial failure", async () => {
    let fail!: (error: Error) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const { client, getByTestId } = renderProvider();
    expect(getByTestId("disclosures").textContent).toBe("pending");
    await act(async () => fail(new Error("offline")));
    await waitFor(() =>
      expect(client.getQueryState(["integrations", "https://api.example.test"])?.status).toBe(
        "error",
      ),
    );
    expect(getByTestId("disclosures").textContent).toBe("[]");
    expect(getByTestId("strings").textContent).toBe("{}");
  });
});
