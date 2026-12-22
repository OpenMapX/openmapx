import { integrationManifestSchema } from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { expect, it, vi } from "vitest";
import walk from "./__fixtures__/alexanderplatz-museum-island-walk.json";
import { setup } from "./index";
import manifest from "./manifest.json";

function hosted(options: Record<string, unknown> = {}) {
  const service = createMockIntegrationContext({
    id: manifest.id,
    manifest: integrationManifestSchema.parse(manifest),
    config: {
      overpassChMode: "primary",
      overpassChKey: "provider-key",
      overpassChPlan: "paid-approved",
      ...options,
    },
  });
  const post = vi.fn(async () => ({ status: 200, body: JSON.stringify(walk), headers: {} }));
  const runtime = {
    acquireLease: vi.fn(async () => ({ token: "lease" })),
    releaseLease: vi.fn(async () => {}),
    admitSharedRequest: vi.fn(async () => ({ allowed: true })),
    deferSharedRequests: vi.fn(async () => {}),
  };
  const denied = new Set<string>();
  Object.assign(service, {
    http: { postText: post },
    getDisallowedSourceIds: async () => denied,
    upstreamRuntime: runtime,
  });
  setup(service);
  return { post, runtime, denied, provider: service.registered.routing[0] };
}
const points: [number, number][] = [
  [13.4, 52.5],
  [13.41, 52.51],
];
it.each([{ overpassChKey: "" }, { overpassChPlan: "off" }, { overpassChMode: "off" }])(
  "requires all hosted grants %j",
  (options) => {
    const { provider, post } = hosted(options);
    expect(provider).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  },
);
it("meters only one basic walking call and captures the correct supplier", async () => {
  const { provider, post, runtime } = hosted();
  expect(provider?.getMatch).toBeUndefined();
  expect(provider?.getIsochrone).toBeUndefined();
  expect(provider?.getMatrix).toBeUndefined();
  expect(provider?.optimizeRoute).toBeUndefined();
  const result = await provider?.getRoute(points, "walking");
  expect(post).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledWith(
    "https://api.overpass.ch/v1/routing/route",
    expect.not.stringMatching(/openmapx_|alternates|elevation_interval|provider-key/),
    expect.objectContaining({
      redirect: "error",
      headers: { "X-API-Key": "provider-key", "Content-Type": "application/json" },
    }),
  );
  expect(result?.routes[0]?.contributors?.map((item) => item.sourceId)).toEqual([
    "overpass-ch-routing",
  ]);
  expect(runtime.releaseLease).toHaveBeenCalledWith("overpass-ch:routing", "lease");
});
it("rejects oversized trips and revoked, leased or exhausted accounts before dispatch", async () => {
  const { provider, post, runtime, denied } = hosted();
  await expect(provider?.getRoute(Array(21).fill(points[0]), "driving")).rejects.toThrow();
  denied.add("overpass-ch-routing");
  await expect(provider?.getRoute(points, "walking")).rejects.toThrow();
  denied.clear();
  runtime.acquireLease.mockResolvedValueOnce(null as never);
  await expect(provider?.getRoute(points, "walking")).rejects.toMatchObject({ status: 429 });
  runtime.admitSharedRequest.mockResolvedValueOnce({ allowed: false });
  await expect(provider?.getRoute(points, "walking")).rejects.toMatchObject({ status: 429 });
  expect(post).not.toHaveBeenCalled();
});
it("honors Retry-After for the shared product without exposing the upstream error", async () => {
  const { provider, post, runtime } = hosted();
  post.mockResolvedValueOnce({
    status: 429,
    headers: { "retry-after": "123" },
    body: "provider-key",
  });
  await expect(provider?.getRoute(points, "walking")).rejects.toThrow(/^Valhalla error 429$/);
  expect(runtime.deferSharedRequests).toHaveBeenCalledWith({
    scope: "overpass-ch",
    key: "routing",
    delayMs: 123000,
  });
  expect(post).toHaveBeenCalledOnce();
});

it("rechecks the captured geographic decision after quota and at the transport boundary", async () => {
  const { provider, post, runtime } = hosted();
  let allowed = true;
  const beforeDispatch = vi.fn(async () => {
    if (!allowed) throw Error("Changed generation");
  });
  const options = { beforeDispatch } as Parameters<NonNullable<typeof provider>["getRoute"]>[2];
  runtime.admitSharedRequest.mockImplementationOnce(async () => {
    allowed = false;
    return { allowed: true };
  });
  await expect(provider?.getRoute(points, "walking", options)).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
  allowed = true;
  await provider?.getRoute(points, "walking", options);
  expect(post).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.objectContaining({ beforeDispatch }),
  );
});
