import { describe, expect, it, vi } from "vitest";
import { consumedEndpoint } from "../src/capability-endpoints.js";

const TOKEN_FILE = `/run/secrets/capability-${"a".repeat(32)}`;

function env(endpoints: unknown): NodeJS.ProcessEnv {
  return { OPENMAPX_CAPABILITY_ENDPOINTS: JSON.stringify(endpoints) };
}

describe("consumedEndpoint", () => {
  it("reads the endpoint and its token file", () => {
    const readFile = vi.fn(() => "tok\n");
    expect(
      consumedEndpoint("road-conditions-feed", {
        env: env({
          "road-conditions-feed": [
            {
              serviceId: "openconditions-ingest",
              url: "http://openmapx-openconditions-ingest:4100",
              tokenFile: TOKEN_FILE,
            },
          ],
        }),
        readFile,
      }),
    ).toEqual({
      serviceId: "openconditions-ingest",
      url: "http://openmapx-openconditions-ingest:4100",
      token: "tok",
    });
    expect(readFile).toHaveBeenCalledWith(TOKEN_FILE);
  });

  it("gives an empty token when no token file is named", () => {
    expect(
      consumedEndpoint("road-conditions-feed", {
        env: env({
          "road-conditions-feed": [
            {
              serviceId: "openconditions-ingest",
              url: "http://openmapx-openconditions-ingest:4100",
            },
          ],
        }),
        readFile: () => {
          throw new Error("no file to read");
        },
      }),
    ).toEqual({
      serviceId: "openconditions-ingest",
      url: "http://openmapx-openconditions-ingest:4100",
      token: "",
    });
  });

  it.each([undefined, "{}", '{"other-capability":[]}'])("returns null for %j", (value) => {
    expect(
      consumedEndpoint("road-conditions-feed", { env: { OPENMAPX_CAPABILITY_ENDPOINTS: value } }),
    ).toBeNull();
  });

  it.each([
    ["", "it is not JSON"],
    ["not json", "it is not JSON"],
    ["[]", "it is not an object"],
    ["null", "it is not an object"],
    ['{"road-conditions-feed":"x"}', '"road-conditions-feed" is not a list'],
    ['{"other-capability":{"serviceId":"a"}}', '"other-capability" is not a list'],
    ['{"road-conditions-feed":["x"]}', 'an entry of "road-conditions-feed" is not an object'],
  ])("refuses to start with the malformed value %j", (value, reason) => {
    expect(() =>
      consumedEndpoint("road-conditions-feed", { env: { OPENMAPX_CAPABILITY_ENDPOINTS: value } }),
    ).toThrow(
      `OPENMAPX_CAPABILITY_ENDPOINTS is not the JSON the platform renders: ${reason}. Apply the data-manager service again to render it`,
    );
  });

  it.each([
    ["another host", { serviceId: "openconditions-ingest", url: "http://evil.example:4100" }],
    [
      "a host that is not the service's own",
      { serviceId: "openconditions-ingest", url: "http://openmapx-api:4000" },
    ],
    [
      "a path",
      { serviceId: "openconditions-ingest", url: "http://openmapx-openconditions-ingest:4100/x" },
    ],
    [
      "credentials in the URL",
      { serviceId: "openconditions-ingest", url: "http://u:p@openmapx-openconditions-ingest:4100" },
    ],
    [
      "a token file outside the secrets",
      {
        serviceId: "openconditions-ingest",
        url: "http://openmapx-openconditions-ingest:4100",
        tokenFile: "/etc/passwd",
      },
    ],
  ])("refuses an endpoint with %s", (_name, endpoint) => {
    const warn = vi.fn();
    expect(
      consumedEndpoint("road-conditions-feed", {
        env: env({ "road-conditions-feed": [endpoint] }),
        readFile: () => "tok",
        warn,
      }),
    ).toBeNull();
  });

  it("uses the first of several providers and warns once", () => {
    const warn = vi.fn();
    const options = {
      env: env({
        "road-conditions-feed": [
          { serviceId: "a-feed", url: "http://openmapx-a-feed:80" },
          { serviceId: "b-feed", url: "http://openmapx-b-feed:80" },
        ],
      }),
      warn,
    };
    expect(consumedEndpoint("road-conditions-feed", options)?.serviceId).toBe("a-feed");
    consumedEndpoint("road-conditions-feed", options);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("road-conditions-feed: 2 services provide it; using a-feed");
  });

  it("never puts the token into a warning", () => {
    const warn = vi.fn();
    consumedEndpoint("road-conditions-feed", {
      env: env({
        "road-conditions-feed": [
          { serviceId: "a-feed", url: "http://openmapx-a-feed:80", tokenFile: TOKEN_FILE },
          { serviceId: "b-feed", url: "http://openmapx-b-feed:80" },
        ],
      }),
      readFile: () => "secret-token-value",
      warn,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token-value");
  });
});
