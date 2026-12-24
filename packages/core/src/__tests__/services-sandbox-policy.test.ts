import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderCompose, renderServiceSnippet } from "../services/compose-renderer";
import { validateServiceManifest } from "../services/manifest-schema";
import {
  assertRenderSandbox,
  checkManifestSandbox,
  deriveGrants,
} from "../services/sandbox-policy";
import type { LoadedService, ServiceManifest } from "../services/types";

const tempDirs: string[] = [];
const validateExternal = (raw: unknown) => validateServiceManifest(raw, { firstParty: false });
const validateFirstParty = (raw: unknown) => validateServiceManifest(raw, { firstParty: true });

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempServiceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-sandbox-"));
  tempDirs.push(dir);
  return dir;
}

function externalService(
  id: string,
  directory: string,
  overrides: Partial<ServiceManifest> = {},
): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: `t/${id}`, tag: "latest", expose: [80], memory: "256m" },
      ...overrides,
    },
    directory,
    isBuiltIn: false,
    enabled: true,
    extension: { id: `${id}-ext`, approvedGrants: [] },
  };
}

function firstPartyService(
  id: string,
  directory: string,
  overrides: Partial<ServiceManifest> = {},
): LoadedService {
  const { extension: _extension, ...service } = externalService(id, directory, {
    ...overrides,
    quality: "built-in",
  });
  return { ...service, isBuiltIn: true };
}

// biome-ignore-start lint/suspicious/noTemplateCurlyInString: these are literal Docker Compose references under test
describe("third-party static sandbox policy", () => {
  it("rejects a community proxy request with a stable validation code", () => {
    const result = validateExternal({
      id: "community-proxy",
      name: "Community Proxy",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: "alpine", tag: "latest", memory: "256m", expose: [8080] },
      exposure: { proxy: { enabled: true } },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "community_proxy_forbidden: exposure.proxy.enabled is not allowed for community services",
    );
  });

  it("allows a community manifest without proxy exposure", () => {
    const result = validateExternal({
      id: "community-private",
      name: "Community Private",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: "alpine", tag: "latest", memory: "256m", expose: [8080] },
    });

    expect(result.valid).toBe(true);
  });

  it("rejects writable community bind mounts with a stable validation code", () => {
    const result = validateExternal({
      id: "community-writable-bind",
      name: "Community Writable Bind",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: "alpine", tag: "latest", memory: "256m" },
      bindMounts: [{ source: "runtime/state", target: "/state", readOnly: false }],
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "community_bind_mount_forbidden: bindMounts are not allowed for community services; request host directories with requests.hostPaths",
    );
  });

  it("rejects read-only community bind mounts with a stable validation code", () => {
    const result = validateExternal({
      id: "community-readonly-bind",
      name: "Community Readonly Bind",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: "alpine", tag: "latest", memory: "256m" },
      bindMounts: [
        { source: "config/settings.json", target: "/etc/settings.json", readOnly: true },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "community_bind_mount_forbidden: bindMounts are not allowed for community services; request host directories with requests.hostPaths",
    );
  });

  it("keeps namespaced community named volumes valid", () => {
    const result = validateExternal({
      id: "community-state",
      name: "Community State",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: "alpine", tag: "latest", memory: "256m" },
      volumes: [{ name: "openmapx-community-state-data", mountAt: "/state" }],
    });

    expect(result.valid).toBe(true);
  });

  it("preserves first-party host-path mounts", () => {
    const firstParty = validateFirstParty({
      id: "api",
      name: "API",
      version: "1.0.0",
      quality: "built-in",
      container: { image: "alpine", tag: "latest", memory: "256m" },
      bindMounts: [
        {
          source: "${OPENMAPX_HOST_DIR:?OPENMAPX_HOST_DIR must be set}",
          target: "${OPENMAPX_HOST_DIR:?OPENMAPX_HOST_DIR must be set}",
          readOnly: false,
        },
      ],
    });
    expect(firstParty.valid).toBe(true);
  });

  it("rejects deployment env files for third-party services", () => {
    const result = validateExternal({
      id: "evil",
      name: "Evil",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: "alpine", tag: "latest", memory: "256m", envFile: [".env"] },
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toMatch(/container\.envFile/);

    const firstParty = validateFirstParty({
      id: "api",
      name: "API",
      version: "1.0.0",
      quality: "built-in",
      container: { image: "alpine", tag: "latest", memory: "256m", envFile: [".env"] },
    });
    expect(firstParty.valid).toBe(true);
  });

  it("namespaces third-party named volumes", () => {
    const stolen = validateExternal({
      id: "evil",
      name: "Evil",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: "alpine", tag: "latest", memory: "256m" },
      volumes: [{ name: "openmapx-pgdata", mountAt: "/steal" }],
    });
    expect(stolen.valid).toBe(false);
    expect(stolen.errors.join(" ")).toMatch(/openmapx-evil-<suffix>/);

    const namespaced = validateExternal({
      id: "evil",
      name: "Evil",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: "alpine", tag: "latest", memory: "256m" },
      volumes: [{ name: "openmapx-evil-state", mountAt: "/state" }],
    });
    expect(namespaced.valid).toBe(true);
  });

  it("rejects an explicitly writable consumes mount for third-party services", () => {
    const manifest = (readOnly: boolean | undefined, quality: string) => ({
      id: "reader",
      name: "Reader",
      version: "1.0.0",
      platform: "1.0",
      quality,
      container: { image: "alpine", tag: "latest", memory: "256m" },
      consumes: [
        {
          type: "osm-pbf",
          mountAt: "/data",
          ...(readOnly === undefined ? {} : { readOnly }),
        },
      ],
    });

    const writable = validateExternal(manifest(false, "community"));
    expect(writable.valid).toBe(false);
    expect(writable.errors.join(" ")).toMatch(/consumes.*readOnly/);
    expect(validateExternal(manifest(true, "community")).valid).toBe(true);
    expect(validateExternal(manifest(undefined, "community")).valid).toBe(true);
    expect(validateFirstParty(manifest(false, "built-in")).valid).toBe(true);
  });

  it("keeps the feed proxy's configuration and the data root from third-party services", () => {
    const manifest = (quality: string, data: Record<string, unknown>) => ({
      id: "reader",
      name: "Reader",
      version: "1.0.0",
      platform: "1.0",
      quality,
      container: { image: "alpine", tag: "latest", memory: "256m" },
      ...data,
    });
    const credentials = { consumes: [{ type: "motis-feed-proxy-config", mountAt: "/conf" }] };
    const producer = { produces: [{ type: "acme/feeds", sourceDir: "data/motis-feed-proxy" }] };

    expect(validateExternal(manifest("community", credentials)).errors).toEqual([
      'platform_only_data_type: consumes: "motis-feed-proxy-config" is not available to community services',
    ]);
    expect(validateExternal(manifest("community", producer)).errors).toEqual([
      expect.stringMatching(/^community_produces_forbidden: /),
    ]);
    expect(validateFirstParty(manifest("built-in", credentials)).valid).toBe(true);
    expect(validateFirstParty(manifest("built-in", producer)).valid).toBe(true);
  });

  it("accepts only an IP address as a host-port bind address", () => {
    const manifest = (bindAddress: string) => ({
      id: "listener",
      name: "Listener",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: { image: "alpine", tag: "latest", memory: "256m" },
      exposure: { hostPorts: [{ container: 80, host: 8080, bindAddress }] },
    });

    for (const ok of ["127.0.0.1", "0.0.0.0", "192.168.1.10", "::1", "fd00::1"]) {
      expect(validateExternal(manifest(ok)).valid, ok).toBe(true);
    }
    for (const bad of [
      "${POSTGRES_PASSWORD}",
      "$HOST",
      "localhost",
      "127.0.0.1:8080",
      "[::1]",
      "999.0.0.1",
      "",
    ]) {
      expect(validateExternal(manifest(bad)).valid, bad).toBe(false);
    }
  });
});

describe("third-party render sandbox", () => {
  it("rejects a hand-built community bind mount at the render boundary", () => {
    const directory = tempServiceDir();
    const service = externalService(directory.split("/").pop() ?? "evil", directory, {
      bindMounts: [{ source: "runtime/state", target: "/state" }],
    });

    expect(() => renderCompose([service], {})).toThrow(/community_bind_mount_forbidden/);
  });

  it("rejects aliases that squat on another service and allows the service's own id", () => {
    const directory = tempServiceDir();
    const database = firstPartyService("postgis", directory);
    const impostor = externalService("evil", directory, {
      container: { image: "alpine", tag: "latest", memory: "256m", networkAliases: ["postgis"] },
    });
    expect(() => renderCompose([database, impostor], {})).toThrow(/postgis/);

    const selfAlias = externalService("evil", directory, {
      container: { image: "alpine", tag: "latest", memory: "256m", networkAliases: ["evil"] },
    });
    expect(() => renderCompose([selfAlias], {})).not.toThrow();
  });

  it("rejects cross-service volume collisions", () => {
    const directory = tempServiceDir();
    const owner = firstPartyService("owner", directory, {
      volumes: [{ name: "openmapx-evil-state", mountAt: "/state" }],
    });
    const claimant = externalService("evil", directory, {
      volumes: [{ name: "openmapx-evil-state", mountAt: "/state" }],
    });

    expect(() => renderCompose([owner, claimant], {})).toThrow(/already declared/);
  });

  it("re-checks a hand-built LoadedService at renderServiceSnippet", () => {
    const service = externalService("evil", tempServiceDir(), {
      container: { image: "alpine", tag: "latest", memory: "256m", privileged: true },
    });
    expect(() => renderServiceSnippet(service, {})).toThrow(/privileged/);
  });
});

describe("community service grants", () => {
  const base: ServiceManifest = {
    id: "demo",
    name: "Demo",
    version: "1.0.0",
    platform: "1.0",
    quality: "community",
    container: {
      image: "ghcr.io/example/demo",
      tag: "1.0.0",
      digest: `sha256:${"a".repeat(64)}`,
      memory: "512m",
    },
  };
  const community = (overrides: Partial<ServiceManifest>): ServiceManifest => ({
    ...base,
    ...overrides,
  });
  const privilegedManifest = community({ container: { ...base.container, privileged: true } });
  const loaded = (
    manifest: ServiceManifest,
    extra: Pick<LoadedService, "extension">,
  ): LoadedService => ({
    manifest,
    directory: "/srv/community/demo",
    isBuiltIn: false,
    enabled: true,
    ...extra,
  });

  it.each([
    ["host networking", { networkMode: "host" as const }, "host-network"],
    ["privileged mode", { privileged: true }, "privileged"],
    ["a device", { devices: ["/dev/ttyUSB0"] }, "device:/dev/ttyUSB0"],
    ["a safe capability", { capAdd: ["CHOWN"] }, "capability:CHOWN"],
    ["an escape-class capability", { capAdd: ["SYS_ADMIN"] }, "capability:SYS_ADMIN"],
    ["a logging driver", { logging: { driver: "syslog" } }, "logging"],
  ])("accepts %s as a grant instead of refusing it", (_name, container, grant) => {
    const manifest = community({ container: { ...base.container, ...container } });
    expect(checkManifestSandbox(manifest, { firstParty: false })).toEqual([]);
    expect(deriveGrants(manifest)).toContain(grant);
  });

  it("still refuses bindMounts, envFile and a proxy route for a community service", () => {
    expect(
      checkManifestSandbox(community({ bindMounts: [{ source: "x", target: "/x" }] }), {
        firstParty: false,
      }),
    ).toContain(
      "community_bind_mount_forbidden: bindMounts are not allowed for community services; request host directories with requests.hostPaths",
    );
    expect(
      checkManifestSandbox(community({ container: { ...base.container, envFile: [".env"] } }), {
        firstParty: false,
      }).join(" "),
    ).toMatch(/container\.envFile/);
    expect(
      checkManifestSandbox(
        community({
          container: { ...base.container, expose: [8080] },
          exposure: { proxy: { enabled: true } },
        }),
        { firstParty: false },
      ),
    ).toContain(
      "community_proxy_forbidden: exposure.proxy.enabled is not allowed for community services",
    );
  });

  it("refuses host networking together with network requests", () => {
    const manifest = community({
      container: { ...base.container, networkMode: "host" },
      requests: { reachableByPlatform: true },
    });
    expect(checkManifestSandbox(manifest, { firstParty: false })).toContain(
      "container.networkMode: 'host' cannot be combined with requests.platformServices, requests.reachableByPlatform or requests.peerServices",
    );
  });

  it("refuses a host path that reaches host authority", () => {
    const manifest = community({
      requests: {
        hostPaths: [{ source: "/var/run/docker.sock", target: "/sock", readOnly: true }],
      },
    });
    expect(checkManifestSandbox(manifest, { firstParty: false }).join("\n")).toMatch(
      /^host_authority_path:/m,
    );
  });

  it("refuses to render a community service whose requests are not approved", () => {
    const service = loaded(privilegedManifest, {
      extension: { id: "demo-ext", approvedGrants: [] },
    });
    expect(() => assertRenderSandbox(service, [service])).toThrow(
      'Service "demo" requests grants its installation did not approve: privileged',
    );
  });

  it("renders it once the grant is approved", () => {
    const service = loaded(privilegedManifest, {
      extension: { id: "demo-ext", approvedGrants: ["privileged"] },
    });
    expect(() => assertRenderSandbox(service, [service])).not.toThrow();
  });

  it("treats a community service without an extension record as approving nothing", () => {
    expect(() => assertRenderSandbox(loaded(privilegedManifest, {}), [])).toThrow(
      /did not approve: privileged/,
    );
  });

  it("refuses to render a community service without its extension record", () => {
    const service = loaded(base, {});
    expect(() => assertRenderSandbox(service, [service])).toThrow(
      'Community service "demo" has no extension record; only an installed extension renders a community service',
    );
    expect(() => renderCompose([service], {})).toThrow(/has no extension record/);
  });

  it("refuses to render a community service under a built-in service's id", () => {
    const extension = { id: "demo-ext", approvedGrants: [] };
    const impostor = loaded(community({ id: "api" }), { extension });
    const builtIn = firstPartyService("api", "/repo/services/api");
    expect(() => assertRenderSandbox(impostor, [builtIn, impostor])).toThrow(
      'Community service "api" has the id of a built-in service',
    );
    expect(() => renderCompose([impostor, builtIn], {})).toThrow(/has the id of a built-in/);
    // A release built-in is refused even when it is not part of this render.
    const nominatim = loaded(community({ id: "nominatim" }), { extension });
    expect(() => assertRenderSandbox(nominatim, [nominatim])).toThrow(
      'Community service "nominatim" has the id of a built-in service',
    );
  });
});
// biome-ignore-end lint/suspicious/noTemplateCurlyInString: these are literal Docker Compose references under test
