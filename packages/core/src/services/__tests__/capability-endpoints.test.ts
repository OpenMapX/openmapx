import { describe, expect, it } from "vitest";
import {
  CAPABILITY_ENDPOINTS_ENV,
  CAPABILITY_SECRET_PREFIX,
  capabilityEndpoints,
  capabilitySecretKey,
  PLATFORM_CAPABILITY_CONSUMERS,
} from "../capability-endpoints";
import type { LoadedService } from "../types";

function builtIn(id: string): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: { image: `example/${id}`, tag: "1" },
    } as LoadedService["manifest"],
    directory: `/services/${id}`,
    isBuiltIn: true,
    enabled: true,
  };
}

function community(
  id: string,
  overrides: Record<string, unknown> = {},
  loaded: Partial<LoadedService> = {},
): LoadedService {
  const { container, ...rest } = overrides as { container?: Record<string, unknown> };
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: {
        image: `ghcr.io/example/${id}`,
        tag: "1.0.0",
        digest: `sha256:${"a".repeat(64)}`,
        memory: "256m",
        ...container,
      },
      ...rest,
    } as LoadedService["manifest"],
    directory: `/community/${id}`,
    isBuiltIn: false,
    enabled: true,
    ...loaded,
  };
}

const provider = community(
  "openconditions-ingest",
  {
    container: { expose: [4100] },
    provides: ["road-conditions-feed"],
    requests: { reachableByPlatform: true },
  },
  { extension: { id: "openconditions", approvedGrants: ["reachable-by-platform"] } },
);

describe("capability endpoints", () => {
  it("names data-manager as the consumer of the road-conditions feed", () => {
    expect(PLATFORM_CAPABILITY_CONSUMERS).toEqual({ "data-manager": ["road-conditions-feed"] });
    expect(CAPABILITY_ENDPOINTS_ENV).toBe("OPENMAPX_CAPABILITY_ENDPOINTS");
    expect(CAPABILITY_SECRET_PREFIX).toBe("capability-");
  });

  it("lists reachable providers of a consumed capability, with the token key the consumer holds", () => {
    const key = capabilitySecretKey("road-conditions-feed", "openconditions");
    expect(key).toMatch(/^capability-[a-f0-9]{32}$/);
    expect(
      capabilityEndpoints(
        "data-manager",
        [builtIn("data-manager"), provider],
        new Map([["data-manager", [key]]]),
      ),
    ).toEqual([
      {
        capability: "road-conditions-feed",
        serviceId: "openconditions-ingest",
        url: "http://openmapx-openconditions-ingest:4100",
        tokenKey: key,
      },
    ]);
  });

  it("derives a distinct key per capability and extension", () => {
    expect(capabilitySecretKey("road-conditions-feed", "openconditions")).not.toBe(
      capabilitySecretKey("road-conditions-feed", "other"),
    );
    expect(capabilitySecretKey("road-conditions-feed", "openconditions")).toBe(
      capabilitySecretKey("road-conditions-feed", "openconditions"),
    );
  });

  it("reads a provider that declares the capability in either form the manifest allows", () => {
    const withMetadata = {
      ...provider,
      manifest: {
        ...provider.manifest,
        provides: [{ capability: "road-conditions-feed", metadata: { region: "de" } }],
      },
    } as LoadedService;
    const objectOnly = {
      ...provider,
      manifest: { ...provider.manifest, provides: [{ capability: "road-conditions-feed" }] },
    } as LoadedService;
    for (const candidate of [provider, withMetadata, objectOnly])
      expect(
        capabilityEndpoints("data-manager", [builtIn("data-manager"), candidate], new Map()).map(
          (endpoint) => endpoint.serviceId,
        ),
      ).toEqual(["openconditions-ingest"]);
  });

  it("omits the token key when the consumer holds no such secret", () => {
    expect(
      capabilityEndpoints("data-manager", [builtIn("data-manager"), provider], new Map())[0],
    ).not.toHaveProperty("tokenKey");
  });

  it("leaves out a provider without the grant, a disabled one, one without a port and one in host network mode", () => {
    const { container, ...manifest } = provider.manifest;
    for (const candidate of [
      { ...provider, extension: { id: "openconditions", approvedGrants: [] } },
      { ...provider, enabled: false },
      { ...provider, manifest: { ...manifest, container: { ...container, expose: [] } } },
      {
        ...provider,
        manifest: { ...manifest, container: { ...container, networkMode: "host" } },
      },
    ] as LoadedService[])
      expect(
        capabilityEndpoints("data-manager", [builtIn("data-manager"), candidate], new Map()),
      ).toEqual([]);
  });

  it("lists nothing for a service that consumes no capability", () => {
    expect(capabilityEndpoints("tileserver", [builtIn("tileserver"), provider], new Map())).toEqual(
      [],
    );
  });

  it("sorts several providers by service id", () => {
    const second = { ...provider, manifest: { ...provider.manifest, id: "a-feed" } };
    expect(
      capabilityEndpoints("data-manager", [provider, second], new Map()).map(
        (endpoint) => endpoint.serviceId,
      ),
    ).toEqual(["a-feed", "openconditions-ingest"]);
  });
});
