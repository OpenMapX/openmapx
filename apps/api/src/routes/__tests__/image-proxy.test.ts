import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { installReviewImageSigner, reviewImage } from "@integrations/reviews-mangrove/media";
import { proxyImageUrl, withPhotoContributors } from "@openmapx/core";
import { HttpDestinationError } from "@openmapx/core/http/safe-fetch-error";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import Fastify, { type FastifyInstance } from "fastify";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { installProviderAccess } from "../../services/provider-access";
import { callArg } from "../../test/mock-calls";

// Upstream fetch is mocked so the proxy never hits
// the network; the variables are `mock`-prefixed so Vitest's hoisting allows
// them inside the (hoisted) vi.mock factories.
const mockFetchWithRedirects = vi.fn();
const mockLookup = vi.fn();

// The proxy's private-address guard resolves each hop's host itself; stubbing
// the resolver decides where a declared host "points".
vi.mock("node:dns/promises", () => ({
  lookup: (...args: unknown[]) => mockLookup(...args),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  fetchWithRedirects: (...args: unknown[]) => mockFetchWithRedirects(...args),
  USER_AGENT: "test-agent",
}));

import {
  controlledRequestLoggingOptions,
  corsOptions,
  registerControlledRequestLogging,
} from "../../server-wiring.js";
import { buildTestApp } from "../../test/app.js";
import { createSafePinoOptions } from "../../utils/safe-log-fields.js";
import {
  cameraMediaSourcesOf,
  imageRedirectAllowed,
  isAccountPictureHost,
  isAllowedImage,
  isCameraHost,
  projectPhoto,
  setCameraMediaSources,
  signImage,
} from "../image-hosts.js";
import { imageProxyRoute, withPublisherHeaders } from "../image-proxy.js";

const CAMERA_SOURCE = "fi-digitraffic-cameras";

function declareCameraHosts(hosts: readonly string[]): void {
  setCameraMediaSources(hosts.length > 0 ? [{ sourceId: CAMERA_SOURCE, mediaHosts: hosts }] : []);
}

const ALLOWED_REFERER = "http://localhost:3000/some/page";
const PICTURE = "https://pictures.example/places/x.png";
// The reference an integration's own image carries.
const ALLOWED = signImage(PICTURE, "photos-example") ?? "";
const DIGITRAFFIC_STILL = "https://weathercam.digitraffic.fi/C0150301.jpg";
const TFL_HOSTS = ["s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/"];
const TFL_STILL = "https://s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/00001.06514.jpg";
const CAMERA_HOSTS = ["weathercam.digitraffic.fi", "*.thb.gov.tw", ...TFL_HOSTS];

afterEach(() => {
  declareCameraHosts([]);
});

/** Applies the administrator's choices for the rest of the test. */
function installPolicy(policy: { denied?: string[]; enabled?: string[]; localOnly?: boolean }) {
  const snapshot = {
    ready: true,
    revision: "one",
    localOnly: policy.localOnly ?? false,
    denied: new Set(policy.denied),
    enabled: new Set(policy.enabled),
    blocked: new Set<string>(),
  };
  onTestFinished(installProviderAccess(() => snapshot));
  return snapshot;
}

describe("image-proxy account pictures (SSRF)", () => {
  it.each([
    "www.openstreetmap.org",
    "images.mapillary.com",
    "scontent-fra5-2.xx.fbcdn.net", // Mapillary regional CDN subdomain
    "www.gravatar.com", // OpenStreetMap pictures served via Gravatar
    "0.gravatar.com", // Gravatar CDN subdomain
    // OpenStreetMap's picture bucket: the redirect target of Active Storage URLs.
    "openstreetmap-user-avatars.s3.dualstack.eu-west-1.amazonaws.com", // observed (dualstack, eu-west-1)
    "openstreetmap-user-avatars.s3.amazonaws.com", // legacy global virtual-host form
    "openstreetmap-user-avatars.s3.eu-west-1.amazonaws.com", // non-dualstack regional form
  ])("serves the picture of a sign-in provider from %s", (host) => {
    expect(isAccountPictureHost(host)).toBe(true);
    expect(isAllowedImage(new URL(`https://${host}/a.jpg`))).toBe(true);
  });

  it.each([
    "gravatar.com.attacker.com", // suffix-spoof
    "xgravatar.com", // prefix without a label boundary
    "attacker.com",
    "fbcdn.net", // deliberately not listed wholesale
    "notlocalhost",
    "",
    "evil.amazonaws.com", // not the picture bucket: *.amazonaws.com stays closed
    "openstreetmap-user-avatars-evil.s3.amazonaws.com", // different bucket, leftmost label must match exactly
    "openstreetmap-user-avatars.s3.dualstack.eu-west-1.amazonaws.com.attacker.com", // suffix-spoof past .amazonaws.com
    // Pictures of integrations need a reference, and cameras a live source
    // that declares their host.
    "upload.wikimedia.org",
    "live.staticflickr.com",
    "api.panoramax.xyz",
    "files.mangrove.reviews",
    "weathercam.digitraffic.fi",
  ])("refuses an address on %s that a visitor made up", (host) => {
    expect(isAccountPictureHost(host)).toBe(false);
    expect(isAllowedImage(new URL(`https://${host}/a.jpg`))).toBe(false);
  });

  it("keeps a picture's redirects among the sign-in providers' hosts", () => {
    const picture = new URL("https://www.openstreetmap.org/rails/active_storage/x.png");
    const bucket = new URL("https://openstreetmap-user-avatars.s3.amazonaws.com/x.png");
    expect(imageRedirectAllowed(picture, bucket)).toBe(true);
    expect(imageRedirectAllowed(picture, new URL("https://attacker.com/x.png"))).toBe(false);
  });
});

describe("image-proxy camera media hosts", () => {
  it("admits a declared camera host only once the live sources declared it", () => {
    const still = new URL(DIGITRAFFIC_STILL);
    expect(isAllowedImage(still)).toBe(false);
    declareCameraHosts(CAMERA_HOSTS);
    expect(isAllowedImage(still)).toBe(true);
    expect(isCameraHost(still)).toBe(true);
    expect(isAllowedImage(new URL("https://cctv1.thb.gov.tw/a.jpg"))).toBe(true);
    declareCameraHosts([]);
    expect(isAllowedImage(still)).toBe(false);
  });

  it("admits only the declared path prefix on a shared host", () => {
    declareCameraHosts(TFL_HOSTS);
    expect(isAllowedImage(new URL(TFL_STILL))).toBe(true);
    expect(
      isAllowedImage(new URL("https://s3-eu-west-1.amazonaws.com/other-bucket/secret.jpg")),
    ).toBe(false);
    expect(isAllowedImage(new URL("https://evil.amazonaws.com/jamcams.tfl.gov.uk/a.jpg"))).toBe(
      false,
    );
  });

  it("collects media hosts from the enabled integrations' live data sources only", () => {
    const owner = {
      id: "catalogue",
      providers: new Map(),
      enabled: true,
      manifest: {
        dataSources: [
          { sourceId: CAMERA_SOURCE, mediaHosts: ["weathercam.digitraffic.fi"] },
          { sourceId: "de-osm-cameras" },
          { sourceId: "gb-tfl-jamcams", mediaHosts: TFL_HOSTS },
          { sourceId: "xx-empty-cameras", mediaHosts: [] },
        ],
      },
    };
    const sources = cameraMediaSourcesOf([
      owner,
      {
        ...owner,
        enabled: false,
        manifest: {
          dataSources: [{ sourceId: "xx-off-cameras", mediaHosts: ["cams.example.org"] }],
        },
      },
      { ...owner, manifest: {} },
    ]);
    expect(sources).toEqual([
      { owner, sourceId: CAMERA_SOURCE, mediaHosts: ["weathercam.digitraffic.fi"] },
      { owner, sourceId: "gb-tfl-jamcams", mediaHosts: TFL_HOSTS },
    ]);
  });

  it("asks an integration's camera for one named view, and only while the integration is on", () => {
    const owner = {
      id: "catalogue",
      providers: new Map(),
      enabled: true,
      manifest: {
        dataSources: [
          {
            sourceId: CAMERA_SOURCE,
            mediaHosts: ["weathercam.digitraffic.fi", "images.example.org"],
          },
        ],
      },
    };
    setCameraMediaSources(cameraMediaSourcesOf([owner]));
    const policy = installPolicy({ enabled: ["catalogue"] });
    const named = (source: string) =>
      new URL(`${DIGITRAFFIC_STILL}#camera=station&view=north&source=${source}`);
    const moved = new URL("https://images.example.org/image.jpg");
    expect(isAllowedImage(new URL(DIGITRAFFIC_STILL))).toBe(false);
    expect(isAllowedImage(named("another-source"))).toBe(false);
    expect(isAllowedImage(named(CAMERA_SOURCE))).toBe(true);
    expect(imageRedirectAllowed(named(CAMERA_SOURCE), moved)).toBe(true);
    policy.enabled.clear();
    expect(isAllowedImage(named(CAMERA_SOURCE))).toBe(false);
    expect(imageRedirectAllowed(named(CAMERA_SOURCE), moved)).toBe(false);
  });

  it("follows the licence settings for the still and each redirect", () => {
    declareCameraHosts(["weathercam.digitraffic.fi", "images.example.org"]);
    const from = new URL(DIGITRAFFIC_STILL);
    const to = new URL("https://images.example.org/image.jpg");
    const policy = installPolicy({});
    expect(isAllowedImage(from)).toBe(true);
    expect(imageRedirectAllowed(from, to)).toBe(true);
    policy.denied.add(CAMERA_SOURCE);
    expect(isAllowedImage(from)).toBe(false);
    expect(isCameraHost(from)).toBe(false);
    expect(imageRedirectAllowed(from, to)).toBe(false);
  });

  it("admits a host another allowed source also declares", () => {
    setCameraMediaSources([
      { sourceId: CAMERA_SOURCE, mediaHosts: ["weathercam.digitraffic.fi"] },
      { sourceId: "fi-other-cameras", mediaHosts: ["weathercam.digitraffic.fi"] },
    ]);
    installPolicy({ denied: [CAMERA_SOURCE] });
    expect(isAllowedImage(new URL(DIGITRAFFIC_STILL))).toBe(true);
  });
});

describe("image-proxy publisher identification", () => {
  const headersOf = async (url: string): Promise<Headers> => {
    let sent = new Headers();
    const pinned = withPublisherHeaders(
      async (_input: string | URL, _addresses: unknown[], init) => {
        sent = new Headers(init.headers);
        return new Response(null);
      },
    );
    await pinned(url, [], { headers: { "User-Agent": "test-agent" } });
    return sent;
  };

  it("names the application to Digitraffic, whose image limit rises for identified clients", async () => {
    const sent = await headersOf("https://weathercam.digitraffic.fi/C0150301.jpg");
    expect(sent.get("Digitraffic-User")).toBe("test-agent");
    expect(sent.get("User-Agent")).toBe("test-agent");
  });

  it("sends the Digitraffic header to no other host, including a redirect target", async () => {
    for (const url of [
      "https://cwwp2.dot.ca.gov/data/d7/cctv/image/x.jpg",
      "https://digitraffic.fi.evil.example/a.jpg",
      "https://evildigitraffic.fi/a.jpg",
    ]) {
      const sent = await headersOf(url);
      expect(sent.has("Digitraffic-User"), url).toBe(false);
      expect(sent.get("User-Agent"), url).toBe("test-agent");
    }
  });
});

describe("image-proxy route", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.stubEnv("CORS_ORIGIN", "http://localhost:3000");
    mockFetchWithRedirects.mockReset();
    app = await buildTestApp(imageProxyRoute);
  });
  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  const inject = (opts: {
    url?: string;
    referer?: string;
    origin?: string;
    remoteAddress?: string;
  }) => {
    const headers: Record<string, string> = {};
    if (opts.referer) headers.referer = opts.referer;
    if (opts.origin) headers.origin = opts.origin;
    return app.inject({
      method: "GET",
      url: "/image-proxy",
      query: { url: opts.url ?? ALLOWED },
      headers,
      remoteAddress: opts.remoteAddress,
    });
  };

  async function rebuildApp(env: Record<string, string>): Promise<void> {
    await app.close();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    app = await buildTestApp(imageProxyRoute);
  }

  function imageResponse(bytes: number, declaredBytes: number | string = bytes): Response {
    return new Response(new Uint8Array(bytes), {
      headers: {
        "content-length": String(declaredBytes),
        "content-type": "image/png",
      },
    });
  }

  it("rejects a request with no Referer/Origin (not an open relay)", async () => {
    const res = await inject({});
    expect(res.statusCode).toBe(403);
    expect(mockFetchWithRedirects).not.toHaveBeenCalled();
  });

  it("rejects a Referer whose origin only prefix-matches a frontend origin", async () => {
    const res = await inject({ referer: "http://localhost:3000.attacker.com/x" });
    expect(res.statusCode).toBe(403);
  });

  it("accepts the Origin header when Referer is absent", async () => {
    mockFetchWithRedirects.mockResolvedValue({ ok: false, status: 404, headers: new Headers() });
    const res = await inject({ origin: "http://localhost:3000" });
    // Passed the referer guard and reached upstream (which we stubbed to 404).
    expect(res.statusCode).toBe(404);
  });

  it.each([
    ["whitespace around each entry", " https://web.example , http://second.test "],
    ["an uppercase scheme, host and default port", "HTTPS://Web.Example:443,http://second.test"],
    ["an empty value, which falls back to the default origin", ""],
    ["a blank value, which falls back to the default origin", "   "],
  ])("reads CORS_ORIGIN with %s the way the CORS setup does", async (_name, value) => {
    vi.stubEnv("CORS_ORIGIN", value);
    mockFetchWithRedirects.mockResolvedValue({ ok: false, status: 404, headers: new Headers() });
    const trusted = corsOptions().origin;
    expect(trusted.length).toBeGreaterThan(0);

    for (const origin of trusted) {
      const res = await inject({ referer: `${origin}/page` });
      expect(res.statusCode, origin).toBe(404);
    }
    const stranger = await inject({ referer: "https://stranger.example/page" });
    expect(stranger.statusCode).toBe(403);
  });

  it.each([
    ["a trailing slash", "https://web.example/"],
    ["a trailing comma", "https://web.example,"],
  ])(
    "serves no request when CORS_ORIGIN has %s, as the CORS setup refuses it",
    async (_name, value) => {
      vi.stubEnv("CORS_ORIGIN", value);
      expect(() => corsOptions()).toThrow(/CORS_ORIGIN/);
      const res = await inject({ referer: "https://web.example/page" });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Internal Server Error" });
      expect(mockFetchWithRedirects).not.toHaveBeenCalled();
    },
  );

  it("rejects a disallowed upstream host with 403", async () => {
    const res = await inject({ referer: ALLOWED_REFERER, url: "https://evil.attacker.com/a.png" });
    expect(res.statusCode).toBe(403);
    expect(mockFetchWithRedirects).not.toHaveBeenCalled();
  });

  it("rejects a non-HTTP(S) protocol with 400", async () => {
    const res = await inject({ referer: ALLOWED_REFERER, url: "ftp://upload.wikimedia.org/a.png" });
    expect(res.statusCode).toBe(400);
  });

  it("rejects an unparseable URL with 400", async () => {
    const res = await inject({ referer: ALLOWED_REFERER, url: "abcdefghij" });
    expect(res.statusCode).toBe(400);
  });

  it("rejects a non-image content-type with 415", async () => {
    let cancelled = false;
    mockFetchWithRedirects.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/html" }),
      body: new ReadableStream({
        cancel: () => {
          cancelled = true;
        },
      }),
    });
    const res = await inject({ referer: ALLOWED_REFERER });
    expect(res.statusCode).toBe(415);
    expect(cancelled).toBe(true);
  });

  it.each([
    "image/svg+xml",
    "IMAGE/SVG+XML; charset=utf-8",
    "image/svg+xml;charset=utf-8",
    "Image/Svg+Xml",
    "image/x, text/html",
    "image/png, image/svg+xml",
    "text/html; image/png",
    "image/",
    "image",
    "",
  ])("rejects the content-type %j with 415", async (contentType) => {
    let cancelled = false;
    mockFetchWithRedirects.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": contentType }),
      body: new ReadableStream({
        cancel: () => {
          cancelled = true;
        },
      }),
    });
    const res = await inject({ referer: ALLOWED_REFERER });
    expect(res.statusCode).toBe(415);
    expect(cancelled).toBe(true);
  });

  it("serves a raster image whatever the case or parameters of its content-type", async () => {
    mockFetchWithRedirects.mockResolvedValue({
      ok: true,
      status: 200,
      url: ALLOWED,
      headers: new Headers({ "content-type": "IMAGE/PNG; Foo=bar" }),
      body: new Response(new Uint8Array(4)).body,
    });
    const res = await inject({ referer: ALLOWED_REFERER });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
  });

  it("rejects an over-large image (by Content-Length) with 413", async () => {
    mockFetchWithRedirects.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "image/png", "content-length": "999999999" }),
      body: null,
    });
    const res = await inject({ referer: ALLOWED_REFERER });
    expect(res.statusCode).toBe(413);
  });

  it("limits actual image bytes per client and refills the budget", async () => {
    // The token bucket refills continuously: even 20 ms between requests can
    // replenish the missing byte. Keep its clock independent of runner load.
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      await rebuildApp({
        RATE_LIMIT_IMAGE_PROXY_MAX_BYTES: "5",
        RATE_LIMIT_IMAGE_PROXY_WINDOW_MS: "100",
      });
      mockFetchWithRedirects.mockImplementation(async () => imageResponse(3));
      const request = { referer: ALLOWED_REFERER, remoteAddress: "198.51.100.20" };

      const first = await inject(request);
      const exhausted = await inject(request);
      clock.mockReturnValue(110);
      const refilled = await inject(request);

      expect(first.statusCode).toBe(200);
      expect(first.rawPayload.byteLength).toBe(3);
      expect(exhausted.statusCode).toBe(429);
      expect(exhausted.headers["cache-control"]).toBe("private, no-store");
      expect(refilled.statusCode).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it("stops a stream that exceeds both its declared length and the remaining byte budget", async () => {
    await rebuildApp({
      RATE_LIMIT_IMAGE_PROXY_MAX_BYTES: "5",
      RATE_LIMIT_IMAGE_PROXY_WINDOW_MS: "60000",
    });
    mockFetchWithRedirects.mockResolvedValueOnce(imageResponse(6, 3));

    await expect(
      inject({ referer: ALLOWED_REFERER, remoteAddress: "198.51.100.24" }),
    ).rejects.toThrow(/byte budget/i);
  });

  it("charges completed responses by bytes streamed rather than an overstated length", async () => {
    await rebuildApp({
      RATE_LIMIT_IMAGE_PROXY_MAX_BYTES: "5",
      RATE_LIMIT_IMAGE_PROXY_WINDOW_MS: "60000",
    });
    mockFetchWithRedirects
      .mockResolvedValueOnce(imageResponse(2, 5))
      .mockResolvedValueOnce(imageResponse(3, 3));
    const request = { referer: ALLOWED_REFERER, remoteAddress: "198.51.100.25" };

    const overstated = await inject(request);
    const remainingBudget = await inject(request);

    expect(overstated.statusCode).toBe(200);
    expect(overstated.rawPayload.byteLength).toBe(2);
    expect(remainingBudget.statusCode).toBe(200);
    expect(remainingBudget.rawPayload.byteLength).toBe(3);
  });

  it("ignores an invalid Content-Length and enforces limits from streamed bytes", async () => {
    mockFetchWithRedirects.mockResolvedValueOnce(imageResponse(3, "3junk"));

    const response = await inject({ referer: ALLOWED_REFERER });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.byteLength).toBe(3);
    expect(response.headers["content-length"]).toBeUndefined();
  });

  it("omits an encoded Content-Length when it streams the decoded body", async () => {
    // Fetch decodes a compressed body but keeps the encoded Content-Length.
    mockFetchWithRedirects.mockResolvedValueOnce(
      new Response(new Uint8Array(20), {
        headers: {
          "content-encoding": "gzip",
          "content-length": "3",
          "content-type": "image/png",
        },
      }),
    );

    const response = await inject({ referer: ALLOWED_REFERER });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.byteLength).toBe(20);
    expect(response.headers["content-length"]).toBeUndefined();
  });

  it("asks the upstream for an unencoded image", async () => {
    mockFetchWithRedirects.mockResolvedValueOnce(imageResponse(4));

    await inject({ referer: ALLOWED_REFERER });

    const sent = new Headers(mockFetchWithRedirects.mock.calls[0]?.[1].headers);
    expect(sent.get("accept-encoding")).toBe("identity");
    expect(sent.get("user-agent")).toBe("test-agent");
  });

  it("forwards the Content-Length of an unencoded image", async () => {
    mockFetchWithRedirects.mockResolvedValueOnce(imageResponse(4));

    const response = await inject({ referer: ALLOWED_REFERER });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.byteLength).toBe(4);
    expect(response.headers["content-length"]).toBe("4");
  });

  it("caps concurrent streams per client and releases the slot after completion", async () => {
    await rebuildApp({
      RATE_LIMIT_IMAGE_PROXY_MAX_CONCURRENT_PER_CLIENT: "1",
      RATE_LIMIT_IMAGE_PROXY_MAX_CONCURRENT_GLOBAL: "10",
    });
    let finishFirst!: (response: Response) => void;
    const firstUpstream = new Promise<Response>((resolve) => {
      finishFirst = resolve;
    });
    mockFetchWithRedirects.mockReturnValueOnce(firstUpstream);
    const request = { referer: ALLOWED_REFERER, remoteAddress: "198.51.100.21" };
    const first = inject(request);
    await vi.waitFor(() => expect(mockFetchWithRedirects).toHaveBeenCalledTimes(1));

    let overlapping!: Awaited<ReturnType<typeof inject>>;
    try {
      overlapping = await inject(request);
    } finally {
      finishFirst(new Response(null, { status: 404 }));
    }

    expect(overlapping.statusCode).toBe(429);
    expect(await first).toMatchObject({ statusCode: 404 });
    mockFetchWithRedirects.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await inject(request)).statusCode).toBe(404);
  });

  it("caps concurrent streams across different clients", async () => {
    await rebuildApp({
      RATE_LIMIT_IMAGE_PROXY_MAX_CONCURRENT_PER_CLIENT: "10",
      RATE_LIMIT_IMAGE_PROXY_MAX_CONCURRENT_GLOBAL: "1",
    });
    let finishFirst!: (response: Response) => void;
    const firstUpstream = new Promise<Response>((resolve) => {
      finishFirst = resolve;
    });
    mockFetchWithRedirects.mockReturnValueOnce(firstUpstream);
    const first = inject({ referer: ALLOWED_REFERER, remoteAddress: "198.51.100.22" });
    await vi.waitFor(() => expect(mockFetchWithRedirects).toHaveBeenCalledTimes(1));

    let overlapping!: Awaited<ReturnType<typeof inject>>;
    try {
      overlapping = await inject({
        referer: ALLOWED_REFERER,
        remoteAddress: "198.51.100.23",
      });
    } finally {
      finishFirst(new Response(null, { status: 404 }));
    }

    expect(overlapping.statusCode).toBe(429);
    expect(await first).toMatchObject({ statusCode: 404 });
  });

  it("cancels the upstream fetch when the client disconnects", async () => {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address() as AddressInfo;
    let finishUpstream!: (response: Response) => void;
    let upstreamCancelled = false;
    mockFetchWithRedirects.mockImplementation(
      async (_url: string, options: { signal?: AbortSignal }) =>
        new Promise<Response>((resolve, reject) => {
          finishUpstream = resolve;
          options.signal?.addEventListener(
            "abort",
            () => {
              upstreamCancelled = true;
              reject(options.signal?.reason);
            },
            { once: true },
          );
        }),
    );
    const request = get(
      `http://127.0.0.1:${address.port}/image-proxy?url=${encodeURIComponent(ALLOWED)}`,
      { headers: { referer: ALLOWED_REFERER } },
    );
    request.on("error", () => {});
    await vi.waitFor(() => expect(mockFetchWithRedirects).toHaveBeenCalledOnce());

    try {
      request.destroy();
      await vi.waitFor(() => expect(upstreamCancelled).toBe(true));
    } finally {
      finishUpstream?.(new Response(null, { status: 499 }));
    }
  });

  it("cancels an active upstream body when the client disconnects after streaming starts", async () => {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address() as AddressInfo;
    let upstreamCancelled = false;
    let finishStream: (() => void) | undefined;
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        finishStream = () => controller.close();
      },
      cancel() {
        upstreamCancelled = true;
      },
    });
    mockFetchWithRedirects.mockResolvedValue(
      new Response(upstreamBody, { headers: { "content-type": "image/png" } }),
    );
    const request = get(
      `http://127.0.0.1:${address.port}/image-proxy?url=${encodeURIComponent(ALLOWED)}`,
      { headers: { referer: ALLOWED_REFERER } },
      (response) => {
        response.once("data", () => response.destroy());
      },
    );
    request.on("error", () => {});

    try {
      await vi.waitFor(() => expect(upstreamCancelled).toBe(true));
    } finally {
      if (!upstreamCancelled) finishStream?.();
      request.destroy();
    }
  });

  it("refuses a camera still before the sources load and serves it uncached after", async () => {
    const before = await inject({ referer: ALLOWED_REFERER, url: DIGITRAFFIC_STILL });
    expect(before.statusCode).toBe(403);
    expect(mockFetchWithRedirects).not.toHaveBeenCalled();

    declareCameraHosts(CAMERA_HOSTS);
    mockFetchWithRedirects.mockResolvedValueOnce(imageResponse(3));
    const after = await inject({ referer: ALLOWED_REFERER, url: DIGITRAFFIC_STILL });
    expect(after.statusCode).toBe(200);
    expect(after.headers["cache-control"]).toBe("private, no-store");
  });

  it("asks no camera while only local queries are allowed", async () => {
    declareCameraHosts(CAMERA_HOSTS);
    installPolicy({ localOnly: true });
    const res = await inject({ referer: ALLOWED_REFERER, url: DIGITRAFFIC_STILL });
    expect(res.statusCode).toBe(403);
    expect(mockFetchWithRedirects).not.toHaveBeenCalled();
  });

  it("refuses a camera still whose source the data-use policy disallows", async () => {
    declareCameraHosts(CAMERA_HOSTS);
    installPolicy({ denied: [CAMERA_SOURCE] });
    const res = await inject({ referer: ALLOWED_REFERER, url: DIGITRAFFIC_STILL });
    expect(res.statusCode).toBe(403);
    expect(mockFetchWithRedirects).not.toHaveBeenCalled();
  });

  it("admits the declared TfL bucket and refuses another bucket on the same host", async () => {
    declareCameraHosts(TFL_HOSTS);
    mockFetchWithRedirects.mockResolvedValueOnce(imageResponse(3));
    const tfl = await inject({ referer: ALLOWED_REFERER, url: TFL_STILL });
    expect(tfl.statusCode).toBe(200);
    expect(tfl.headers["cache-control"]).toBe("private, no-store");

    const other = await inject({
      referer: ALLOWED_REFERER,
      url: "https://s3-eu-west-1.amazonaws.com/other-bucket/secret.jpg",
    });
    expect(other.statusCode).toBe(403);
    expect(mockFetchWithRedirects).toHaveBeenCalledTimes(1);
  });

  it("re-checks a camera still's redirects against the declared hosts", async () => {
    declareCameraHosts(CAMERA_HOSTS);
    mockFetchWithRedirects.mockResolvedValue({ ok: false, status: 502, headers: new Headers() });
    await inject({ referer: ALLOWED_REFERER, url: TFL_STILL });
    const opts = callArg(mockFetchWithRedirects, 0, 1) as {
      validateRedirectUrl: (url: URL) => boolean;
    };
    expect(
      opts.validateRedirectUrl(
        new URL("https://s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/00002.jpg"),
      ),
    ).toBe(true);
    expect(opts.validateRedirectUrl(new URL("https://weathercam.digitraffic.fi/a.jpg"))).toBe(true);
    expect(
      opts.validateRedirectUrl(new URL("https://s3-eu-west-1.amazonaws.com/other-bucket/a.jpg")),
    ).toBe(false);
    expect(opts.validateRedirectUrl(new URL("https://cams.undeclared.example/a.jpg"))).toBe(false);
    expect(opts.validateRedirectUrl(new URL("ftp://weathercam.digitraffic.fi/a.jpg"))).toBe(false);
  });

  it("refuses a declared host that resolves to a private address, on every hop", async () => {
    declareCameraHosts(CAMERA_HOSTS);
    // Stand in for fetchWithRedirects' contract: every hop's addresses come
    // from the proxy's resolver before a socket is opened.
    mockFetchWithRedirects.mockImplementation(
      async (url: string, opts: { resolveConnectionAddresses: (u: URL) => Promise<unknown> }) => {
        await opts.resolveConnectionAddresses(new URL(url));
        return imageResponse(3);
      },
    );

    mockLookup.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    const privateTarget = await inject({ referer: ALLOWED_REFERER, url: DIGITRAFFIC_STILL });
    expect(privateTarget.statusCode).toBe(502);

    mockLookup.mockResolvedValue([{ address: "::1", family: 6 }]);
    const loopback = await inject({ referer: ALLOWED_REFERER, url: DIGITRAFFIC_STILL });
    expect(loopback.statusCode).toBe(502);

    mockLookup.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
    const linkLocal = await inject({ referer: ALLOWED_REFERER, url: TFL_STILL });
    expect(linkLocal.statusCode).toBe(502);

    mockLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const publicTarget = await inject({ referer: ALLOWED_REFERER, url: DIGITRAFFIC_STILL });
    expect(publicTarget.statusCode).toBe(200);
    expect(mockLookup).toHaveBeenLastCalledWith("weathercam.digitraffic.fi", expect.anything());
  });

  it("pins every hop's socket to the addresses it checked", async () => {
    mockFetchWithRedirects.mockResolvedValue({ ok: false, status: 404, headers: new Headers() });
    await inject({ referer: ALLOWED_REFERER });
    const opts = callArg(mockFetchWithRedirects, 0, 1) as Record<string, unknown>;
    expect(typeof opts.resolveConnectionAddresses).toBe("function");
    expect(typeof opts.pinnedFetchImplementation).toBe("function");
    expect(typeof opts.releaseResponse).toBe("function");
  });

  it("checks the address again when it opens a connection for later requests to share", async () => {
    mockFetchWithRedirects.mockResolvedValue({ ok: false, status: 404, headers: new Headers() });
    await inject({ referer: ALLOWED_REFERER });
    await inject({ referer: ALLOWED_REFERER });
    type Options = {
      pinnedFetchImplementation: (url: string, a: unknown[], init: object) => Promise<Response>;
      releaseResponse: unknown;
    };
    const first = callArg(mockFetchWithRedirects, 0, 1) as Options;
    const second = callArg(mockFetchWithRedirects, 1, 1) as Options;
    expect(second.releaseResponse).toBe(first.releaseResponse);

    // The host answered with a public address before, and rebinds now.
    mockLookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const checked = [{ address: "93.184.216.34", family: 4 }];
    const refused = second.pinnedFetchImplementation(ALLOWED, checked, {});
    await expect(refused).rejects.toMatchObject({ cause: new HttpDestinationError() });
  });

  it("lets an integration's image move to any public HTTPS address, and nowhere else", async () => {
    // Panoramax, for one, sends a picture on to whichever member holds it. The
    // visitor cannot choose the address, and every hop still connects to
    // public addresses only.
    mockFetchWithRedirects.mockResolvedValue({ ok: false, status: 502, headers: new Headers() });
    await inject({ referer: ALLOWED_REFERER });
    expect(callArg(mockFetchWithRedirects, 0, 0)).toBe(PICTURE);
    const { validateRedirectUrl } = callArg(mockFetchWithRedirects, 0, 1) as {
      validateRedirectUrl: (url: URL) => boolean;
    };
    expect(validateRedirectUrl(new URL("https://panoramax.ign.fr/derivates/x.jpg"))).toBe(true);
    for (const target of [
      "http://panoramax.ign.fr/derivates/x.jpg",
      "https://panoramax.ign.fr:8443/x.jpg",
      "https://user:secret@panoramax.ign.fr/x.jpg",
      "ftp://panoramax.ign.fr/x.jpg",
    ])
      expect(validateRedirectUrl(new URL(target)), target).toBe(false);
  });

  it.each([
    "https://photos.app.goo.gl/valid-share-id",
    "https://photos.google.com/share/abc",
    "https://lh3.googleusercontent.com/preview",
    "https://live.staticflickr.com/image.jpg",
    "https://upload.wikimedia.org/wikipedia/commons/a/ab/Test.jpg",
    "https://files.mangrove.reviews/a.jpg",
    "https://api.panoramax.xyz/api/pictures/00000000-0000-0000-0000-000000000001/sd.jpg",
    "https://api.entur.io/mobility/assets/image.png",
    "https://tile.openstreetmap.org/1/1/1.png",
  ])("rejects %s without a reference, even while its integration is on", async (url) => {
    installPolicy({
      enabled: ["photos-flickr", "photos-panoramax", "reviews-mangrove", "photos-wikimedia"],
    });
    const res = await inject({ referer: ALLOWED_REFERER, url });
    expect(res.statusCode).toBe(403);
    expect(mockFetchWithRedirects).not.toHaveBeenCalled();
  });

  it("previews Mangrove's own files and drops the reference upstream", async () => {
    const policy = installPolicy({ enabled: ["reviews-mangrove"] });
    installReviewImageSigner(signImage);
    const src = "https://files.mangrove.reviews/photo-1.jpg";
    const request = (url: string) => inject({ referer: ALLOWED_REFERER, url });
    for (const invalid of [
      "https://attacker.example/photo",
      "https://other.files.mangrove.reviews/photo",
      "https://files.mangrove.reviews/folder/photo",
      "https://files.mangrove.reviews/photo?redirect=1",
      "https://files.mangrove.reviews/photo#external",
      "https://upload.mangrove.reviews/photo",
    ])
      expect(reviewImage(invalid)).toEqual({ src: invalid });
    const preview = reviewImage(src).previewSrc;
    if (!preview) throw new Error("Missing review preview");
    expect((await request(preview.replace("photo-1", "photo-2"))).statusCode).toBe(403);
    mockFetchWithRedirects.mockResolvedValueOnce(imageResponse(20));
    expect((await request(preview)).statusCode).toBe(200);
    expect(callArg(mockFetchWithRedirects, 0, 0)).toBe(src);
    policy.enabled.clear();
    expect((await request(preview)).statusCode).toBe(403);
    expect(mockFetchWithRedirects).toHaveBeenCalledTimes(1);
  });

  it("binds the proxy and its cache to the exact result of an integration, expiry and policy", async () => {
    // An installed extension's photo gets the same treatment as a built-in's.
    const policy = installPolicy({ enabled: ["community-photos"] });
    const photo = withPhotoContributors(
      {
        url: "https://cdn.community.example/1_id.jpg",
        thumbnailUrl: "https://cdn.community.example/1_small.jpg",
        source: "community",
        licensing: licensingFromDeclaration(
          "CC BY 4.0",
          "https://creativecommons.org/licenses/by/4.0/",
        ),
      },
      "Community",
    );
    const request = (url: string) => inject({ referer: ALLOWED_REFERER, url });
    try {
      expect(projectPhoto(photo)).toBeNull();
      expect(projectPhoto(photo, "switched-off")).toBeNull();
      expect(projectPhoto({ ...photo, contributors: [] }, "community-photos")).toBeNull();
      const projected = projectPhoto(photo, "community-photos");
      if (!projected?.thumbnailUrl) throw new Error("Missing signed photo");
      const target = new URL(proxyImageUrl(projected.url), "https://localhost").searchParams.get(
        "url",
      );
      expect(target).toBe(projected.url);
      expect(isAllowedImage(new URL(projected.thumbnailUrl))).toBe(true);
      expect((await request(projected.url.replace("1_id", "2_id"))).statusCode).toBe(403);
      mockFetchWithRedirects.mockResolvedValueOnce(imageResponse(20));
      const response = await request(projected.url);
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(callArg(mockFetchWithRedirects, 0, 0)).toBe(photo.url);
      policy.denied.add("community");
      expect(projectPhoto(projected)).toBeNull();
      policy.denied.clear();
      policy.localOnly = true;
      expect((await request(projected.url)).statusCode).toBe(403);
      policy.localOnly = false;
      policy.revision = "v2";
      expect(projectPhoto(projected)).toBeNull();
      expect((await request(projected.url)).statusCode).toBe(403);
      policy.revision = "one";
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.advanceTimersByTime(16 * 60_000);
      expect((await request(projected.url)).statusCode).toBe(403);
      expect(mockFetchWithRedirects).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs only a branded host/digest summary and safe error class for a failed source", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const logger = pino(createSafePinoOptions("info"), stream);
    const secureApp = Fastify(controlledRequestLoggingOptions(logger));
    registerControlledRequestLogging(secureApp, { now: () => 1 });
    await secureApp.register(imageProxyRoute);
    await secureApp.ready();
    const privateUrl =
      "https://fixture-user:fixture-pass@upload.wikimedia.org/sensitive/path/share-id?token=fixture-token#fixture-fragment";
    mockFetchWithRedirects.mockRejectedValue(
      new TypeError(`fetch failed at ${privateUrl} with Bearer fixture-bearer-token`),
    );

    const response = await secureApp.inject({
      method: "GET",
      url: "/image-proxy",
      query: {
        url:
          signImage(
            "https://upload.wikimedia.org/sensitive/path/share-id?token=fixture-token",
            "photos-example",
          ) ?? "",
      },
      headers: { referer: ALLOWED_REFERER },
    });
    await secureApp.close();

    expect(response.statusCode).toBe(502);
    const records = chunks
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const warning = records.find((record) => record.msg === "Image proxy fetch failed");
    expect(warning).toMatchObject({
      imageSource: {
        host: "upload.wikimedia.org",
        digest: expect.stringMatching(/^[a-f0-9]{32}$/),
      },
      errorClass: "TypeError",
    });
    const output = chunks.join("");
    for (const marker of [
      "fixture-user",
      "fixture-pass",
      "sensitive/path",
      "share-id",
      "fixture-token",
      "fixture-fragment",
      "fixture-bearer-token",
    ]) {
      expect(output).not.toContain(marker);
    }
  });
});
