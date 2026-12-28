import { afterEach, expect, it, vi } from "vitest";
import { createQueryWrapper, createTestQueryClient, render, screen, waitFor } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "https://api.test" }),
}));

import { PlaceHarborFacilities } from "./PlaceHarborFacilities";

afterEach(() => vi.unstubAllGlobals());

it("names the facilities it knows in the order of the answer", async () => {
  const fetchMock = vi.fn(async () =>
    Response.json({ facilities: ["guestBerth", { osmId: "node/1" }, "sewage"], contributors: [] }),
  );
  vi.stubGlobal("fetch", fetchMock);
  render(<PlaceHarborFacilities lat={54} lng={10} />, { wrapper: createQueryWrapper() });
  expect(await screen.findByRole("heading")).toHaveTextContent("nautical.harborFacilitiesTitle");
  expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "nautical.facilities.guestBerth",
    "nautical.facilities.sewage",
  ]);
  expect(fetchMock).toHaveBeenCalledWith(
    "https://api.test/api/integrations/overlay-nautical/harbor-facilities?lat=54&lng=10",
    expect.anything(),
  );
});

it("takes no room where nothing is mapped", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ facilities: [], contributors: [] })),
  );
  const client = createTestQueryClient();
  const { container } = render(<PlaceHarborFacilities lat={54} lng={10} />, {
    wrapper: createQueryWrapper(client),
  });
  await waitFor(() => expect(client.getQueryCache().getAll()[0]?.state.status).toBe("success"));
  expect(container).toBeEmptyDOMElement();
});
