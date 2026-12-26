import { MOBILE_PROTOCOL_MAX } from "@openmapx/core/navigation";
import { fetchDirections } from "@openmapx/core/navigation/api";
import { createNativeApiClient, probeInstance } from "./nativeApiClient";

describe("createNativeApiClient", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("calls the selected origin without cookies and names the mobile protocol", async () => {
    const fetchMock = jest.fn(
      async () =>
        new Response(JSON.stringify({ routes: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await fetchDirections(
      {
        waypoints: [
          [13.4, 52.5],
          [13.38, 52.51],
        ],
      },
      createNativeApiClient("https://openmapx.com"),
    );

    const [url, init] = (fetchMock.mock.calls as unknown as [string, RequestInit][])[0] ?? [];
    expect(new URL(url ?? "").origin).toBe("https://openmapx.com");
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("X-OpenMapX-Mobile-Protocol")).toBe(
      String(MOBILE_PROTOCOL_MAX),
    );
  });
});

describe("server check", () => {
  it.each([
    [200, JSON.stringify({ status: "ok", mobileProtocol: MOBILE_PROTOCOL_MAX }), "ok"],
    [202, JSON.stringify({ status: "ok", mobileProtocol: MOBILE_PROTOCOL_MAX }), "unreachable"],
    [200, '{"status":"ok"}', "unreachable"],
    [200, JSON.stringify({ status: "ok", mobileProtocol: MOBILE_PROTOCOL_MAX + 1 }), "unreachable"],
    [
      200,
      JSON.stringify({ status: "ok", mobileProtocol: String(MOBILE_PROTOCOL_MAX) }),
      "unreachable",
    ],
    [200, JSON.stringify({ status: "error", mobileProtocol: MOBILE_PROTOCOL_MAX }), "unreachable"],
    [200, "{}", "unreachable"],
    [426, "", "updateRequired"],
    [500, "", "unreachable"],
  ] as const)("checks GET /health for status %s", async (status, body, result) => {
    const signal = new AbortController().signal;
    const request = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(body, { status }));
    expect(await probeInstance("https://custom.example", signal)).toBe(result);
    expect(request).toHaveBeenCalledWith("https://custom.example/health", {
      method: "GET",
      credentials: "omit",
      headers: { "X-OpenMapX-Mobile-Protocol": String(MOBILE_PROTOCOL_MAX) },
      redirect: "error",
      signal,
    });
  });
});
