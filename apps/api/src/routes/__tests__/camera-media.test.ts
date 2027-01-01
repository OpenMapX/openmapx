import type { Camera, CameraProvider } from "@openmapx/integration-framework";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installProviderAccess } from "../../services/provider-access";
import { buildTestApp } from "../../test/app";
import { cameraMediaSourcesOf, setCameraMediaSources } from "../image-hosts";
import { imageProxyRoute } from "../image-proxy";

const { send } = vi.hoisted(() => ({ send: vi.fn<(url: string) => Promise<Response>>() }));
// Exercise the real redirect loop up to each outbound request, without DNS or sockets.
vi.mock("@openmapx/core/http/safe-download", async (original) => ({
  ...(await original<typeof import("@openmapx/core/http/safe-download")>()),
  resolvePublicConnectionAddresses: async () => [{ address: "192.0.2.1", family: 4 }],
  createPinnedFetchTransport: () => ({
    fetch: send,
    releaseResponse: async () => {},
    dispose: async () => {},
  }),
}));

const raw = "https://cams.example.org/1.jpg";
const still = `${raw}#camera=station&view=north&source=road`;
const record: Camera = {
  id: "station",
  name: "Road",
  type: "traffic",
  coordinates: [0, 0],
  views: [
    {
      key: "north",
      status: "online",
      stale: false,
      imageRedistribution: "allowed",
      imageUrl: still,
    },
  ],
  sources: ["road"],
  attributions: [],
};
const getCamera = vi.fn<CameraProvider["getCamera"]>();
const snapshot = {
  revision: "one",
  ready: true,
  localOnly: false,
  approved: new Set(["camera.road", "camera.other"]),
  denied: new Set<string>(),
  enabled: new Set(["catalogue"]),
  blocked: new Set<string>(),
};
const image = () =>
  new Response(new Uint8Array([1, 2]), { headers: { "content-type": "image/png" } });
const redirect = (url: string) => new Response(null, { status: 302, headers: { location: url } });
let app: Awaited<ReturnType<typeof buildTestApp>>;
beforeEach(async () => {
  vi.stubEnv("CORS_ORIGIN", "http://localhost:3000");
  snapshot.localOnly = false;
  snapshot.denied.clear();
  getCamera.mockReset().mockResolvedValue(record);
  send.mockReset().mockImplementation(async () => image());
  setCameraMediaSources(
    cameraMediaSourcesOf([
      {
        id: "catalogue",
        enabled: true,
        providers: new Map([["cameras", [{ getCamera }]]]),
        manifest: {
          dataSources: [
            { sourceId: "road", mediaHosts: ["cams.example.org", "delivery.example.org"] },
            { sourceId: "other", mediaHosts: ["cams.example.org", "other.example.org"] },
          ],
        },
      },
    ]),
  );
  app = await buildTestApp(imageProxyRoute);
  return installProviderAccess(() => snapshot);
});
afterEach(async () => {
  await app.close();
  setCameraMediaSources([]);
  vi.unstubAllEnvs();
});
const request = (url = still, method: "HEAD" | "GET" = "GET") =>
  app.inject({
    method,
    url: "/image-proxy",
    query: { url },
    headers: { referer: "http://localhost:3000/" },
  });

it("checks an open card without contacting a publisher, even after an earlier success", async () => {
  const ok = await request(still, "HEAD");
  expect(ok.statusCode).toBe(204);
  expect(ok.headers["cache-control"]).toContain("no-store");
  getCamera.mockResolvedValue(null);
  expect((await request(still, "HEAD")).statusCode).toBe(403);
  expect(send).not.toHaveBeenCalled();
});

it("checks the record at each dispatch, strips the reference and withholds after denial or lookup failure", async () => {
  send.mockResolvedValueOnce(redirect("https://delivery.example.org/file"));
  const ok = await request();
  expect(ok.statusCode).toBe(200);
  expect(ok.headers["cache-control"]).toContain("no-store");
  expect(send.mock.calls.map(([url]) => url)).toEqual([raw, "https://delivery.example.org/file"]);
  getCamera.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("unavailable"));
  expect((await request()).statusCode).toBe(403);
  expect((await request()).statusCode).toBe(403);
  expect(send).toHaveBeenCalledTimes(2);
});

it("rejects unbound or changed stills and cannot borrow another source's approval on a shared host", async () => {
  for (const url of [
    raw,
    still.replace("north", "south"),
    still.replace("station", "removed"),
    still.replace("1.jpg", "2.jpg"),
    still.replace("source=road", "source=other"),
  ]) {
    expect((await request(url)).statusCode, url).toBe(403);
  }
  snapshot.denied.add("road");
  const denied = await request();
  expect(denied.statusCode).toBe(403);
  expect(denied.headers["cache-control"]).toContain("no-store");
  expect(send).not.toHaveBeenCalled();
});

it("refuses a redirect only the shared host's other source declares", async () => {
  send.mockResolvedValueOnce(redirect("https://other.example.org/file"));
  expect((await request()).statusCode).not.toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
});

it("stops a redirect or late response when the source is withdrawn while loading", async () => {
  send.mockImplementationOnce(async () => {
    getCamera.mockResolvedValue(null);
    return redirect("https://delivery.example.org/file");
  });
  expect((await request()).statusCode).toBe(403);
  expect(send).toHaveBeenCalledTimes(1);
  getCamera.mockResolvedValueOnce(record);
  expect((await request()).statusCode).toBe(403);
  expect(send).toHaveBeenCalledTimes(2);
});

it("rechecks local-only mode after awaiting the camera", async () => {
  getCamera.mockImplementationOnce(async () => {
    snapshot.localOnly = true;
    return record;
  });
  expect((await request()).statusCode).toBe(403);
  expect(send).not.toHaveBeenCalled();
});
