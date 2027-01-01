import { useNavigationStore } from "@openmapx/core";
import { expect, it, vi } from "vitest";
import { act, createTestQueryClient, renderHookWithQuery } from "@/test";
import { useStreetLevelProviders } from "./useStreetLevelProviders";

vi.mock("@/integration-api/runtime/EnvProvider", () => ({ useEnv: () => ({ apiUrl: "/test" }) }));

it("drops restricted coverage during guidance and restores the original cached providers afterwards", () => {
  const queryClient = createTestQueryClient();
  const providers = [
    { id: "mapillary", allowsNavigationUse: false },
    { id: "panoramax", allowsNavigationUse: true },
  ];
  queryClient.setQueryData(["street-level-imagery-providers", "/test"], providers);
  const { result } = renderHookWithQuery(useStreetLevelProviders, { queryClient });
  expect(result.current.providers).toEqual(providers);
  try {
    act(() => useNavigationStore.setState({ status: "navigating" }));
    expect(result.current.providers.map((p) => p.id)).toEqual(["panoramax"]);
  } finally {
    act(() => useNavigationStore.setState({ status: "idle" }));
  }
  expect(result.current.providers).toEqual(providers);
});
