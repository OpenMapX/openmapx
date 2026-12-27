import { afterEach, expect, it, vi } from "vitest";
import { createQueryWrapper, createTestQueryClient, render, screen, waitFor } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "https://api.test" }),
}));

import { PlaceHarborFacilities } from "./PlaceHarborFacilities";

afterEach(() => vi.unstubAllGlobals());

const answer = (tags: Array<Record<string, string>>) => ({
  facilities: tags.map((t, i) => ({
    osmId: `node/${i}`,
    seamarkType: t["seamark:type"] ?? "",
    lat: 54,
    lng: 10,
    tags: t,
  })),
  contributors: [],
});

it("names each kind of facility once", async () => {
  const berth = { "seamark:type": "berth" };
  const fetchMock = vi.fn(async () => Response.json(answer([berth, berth, { amenity: "fuel" }])));
  vi.stubGlobal("fetch", fetchMock);
  render(<PlaceHarborFacilities lat={54} lng={10} />, { wrapper: createQueryWrapper() });
  expect(await screen.findAllByText("nautical.facilityBerth")).toHaveLength(1);
  expect(screen.getByText("nautical.facilityFuel")).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledWith(
    "https://api.test/api/integrations/overlay-nautical/harbor-facilities?lat=54&lng=10",
    expect.anything(),
  );
});

it("takes no room where nothing is mapped", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(answer([]))),
  );
  const client = createTestQueryClient();
  const { container } = render(<PlaceHarborFacilities lat={54} lng={10} />, {
    wrapper: createQueryWrapper(client),
  });
  await waitFor(() => expect(client.getQueryCache().getAll()[0]?.state.status).toBe("success"));
  expect(container).toBeEmptyDOMElement();
});
