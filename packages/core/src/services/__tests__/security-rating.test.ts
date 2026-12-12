import { describe, expect, it } from "vitest";
import { describeGrants } from "../sandbox-policy";
import { computeServiceSecurityRating } from "../security-rating";
import type { ServiceManifest } from "../types";

function svc(overrides: Partial<ServiceManifest>): ServiceManifest {
  return {
    id: "x",
    name: "X",
    version: "1.0.0",
    quality: "community",
    container: { image: "ghcr.io/x/y", tag: "1" },
    ...overrides,
  } as ServiceManifest;
}

const plain = svc({});

const withGpuAndPrivilegedAndTwoCaps = svc({
  container: {
    image: "ghcr.io/x/y",
    tag: "1",
    privileged: true,
    capAdd: ["NET_ADMIN", "CHOWN"],
    gpu: { driver: "nvidia", count: 1, capabilities: ["gpu"] },
  },
});

describe("computeServiceSecurityRating", () => {
  it("rates a default container 6", () => {
    expect(computeServiceSecurityRating(plain, []).score).toBe(6);
  });

  it("counts a requested Docker default capability as an elevated grant", () => {
    const manifest = svc({ container: { ...plain.container, capAdd: ["CHOWN"] } });
    const rating = computeServiceSecurityRating(manifest, describeGrants(manifest));
    expect(rating.score).toBe(5);
    const index = rating.factors.indexOf("Additional grants: capability:CHOWN (-1)");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(rating.factorDetails?.[index]).toEqual({
      delta: -1,
      code: "additionalGrants",
      params: { grants: "capability:CHOWN" },
    });
  });

  it("subtracts for elevated and for host-level grants once each", () => {
    const grants = describeGrants(withGpuAndPrivilegedAndTwoCaps);
    const rating = computeServiceSecurityRating(withGpuAndPrivilegedAndTwoCaps, grants);
    expect(rating.score).toBe(3);
    expect(rating.grants).toEqual(grants.map((grant) => grant.id));
    expect(rating.factors).toContain("Host-level grants: capability:NET_ADMIN, privileged (-2)");
    expect(rating.factorDetails).toContainEqual({
      delta: -1,
      code: "additionalGrants",
      params: { grants: "capability:CHOWN, gpu" },
    });
  });

  it("gives no credit for ownsSchema", () => {
    expect(computeServiceSecurityRating({ ...plain, ownsSchema: "demo" }, []).score).toBe(6);
  });

  it("rates from the grants passed in, not from the manifest", () => {
    expect(computeServiceSecurityRating(withGpuAndPrivilegedAndTwoCaps, []).score).toBe(6);
  });

  it("rewards a contained service that publishes no host port", () => {
    const r = computeServiceSecurityRating(
      svc({
        container: { image: "ghcr.io/x/y", tag: "1", expose: [8080] },
        ownsSchema: "conditions",
        exposure: { proxy: { enabled: true } },
      }),
      [],
    );
    // base 5 +1 no-host-ports = 6
    expect(r.score).toBe(6);
    expect(r.grants).toEqual([]);
    expect(r.hostPorts).toBe(0);
    expect(r.factors).toEqual(["No published host ports (+1)"]);
  });

  it("penalizes published host ports", () => {
    const r = computeServiceSecurityRating(
      svc({ exposure: { hostPorts: [{ container: 80, host: 8080 }] } }),
      [],
    );
    // base 5 - 1 hostport = 4
    expect(r.score).toBe(4);
    expect(r.hostPorts).toBe(1);
    expect(r.factors).toEqual(["Published host ports: 1 (-1)"]);
  });

  it("counts secret config fields", () => {
    const r = computeServiceSecurityRating(
      svc({
        configSchema: {
          properties: {
            API_KEY: { type: "string", "x-openmapx-secret": true },
            REGION: { type: "string" },
          },
        },
      }),
      [],
    );
    expect(r.secretCount).toBe(1);
  });

  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: these are literal Docker Compose references under test
  it("reports distinct deployment variables found across manifest string values", () => {
    const r = computeServiceSecurityRating(
      svc({
        description: "${DESCRIPTION}",
        container: {
          image: "ghcr.io/x/y",
          tag: "${IMAGE_TAG:-latest}",
          environment: {
            PASSWORD: "${POSTGRES_PASSWORD:?required}",
            REGION: "$REGION",
            DUPLICATE: "${POSTGRES_PASSWORD}",
          },
          memory: "${MEMORY:-4g}",
        },
      }),
      [],
    );
    expect(r.deploymentVariables).toEqual([
      "DESCRIPTION",
      "IMAGE_TAG",
      "MEMORY",
      "POSTGRES_PASSWORD",
      "REGION",
    ]);
    expect(r.factors).toContain(
      "Deployment variables: DESCRIPTION, IMAGE_TAG, MEMORY, POSTGRES_PASSWORD, REGION (-2)",
    );
  });
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: these are literal Docker Compose references under test

  it("never returns a score outside 1..8", () => {
    const r = computeServiceSecurityRating(
      svc({
        exposure: {
          hostPorts: [
            { container: 1, host: 1 },
            { container: 2, host: 2 },
            { container: 3, host: 3 },
            { container: 4, host: 4 },
            { container: 5, host: 5 },
            { container: 6, host: 6 },
            { container: 7, host: 7 },
            { container: 8, host: 8 },
          ],
        },
      }),
      [],
    );
    expect(r.score).toBe(1);
  });
});
