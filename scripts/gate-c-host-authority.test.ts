import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { renderCompose } from "../packages/core/src/services/compose-renderer";
import { renderConfiguration } from "../packages/core/src/services/configuration-generation";
import { findServiceManifestDirs } from "../packages/core/src/services/manifest-discovery";
import { serviceManifestSchema } from "../packages/core/src/services/manifest-schema";
import type { LoadedService, ServiceManifest } from "../packages/core/src/services/types";
import { findAuthorityViolations, findUnknownNamedServices } from "./check-ops-authority";

/**
 * Gate C: host authority.
 *
 * Check the generated Compose mounts as well as the source manifests.
 */

const ROOT = join(import.meta.dirname, "..");
const AUTHORITY_SERVICE = "ops-agent";

interface RenderedService {
  volumes?: string[];
  networks?: string[] | Record<string, unknown>;
  user?: string;
  privileged?: boolean;
  cap_add?: string[];
  labels?: Record<string, string>;
}

function renderFullStack(): Record<string, RenderedService> {
  const loaded: LoadedService[] = findServiceManifestDirs(join(ROOT, "services")).map(
    (directory) => ({
      manifest: serviceManifestSchema.parse(
        JSON.parse(readFileSync(join(directory, "service.json"), "utf8")),
      ) as unknown as ServiceManifest,
      directory,
      isBuiltIn: true,
      enabled: true,
    }),
  );
  // Every optional source present, so each mount is rendered and inspected.
  const compose = renderCompose(loaded, { domain: "maps.example.test", existsSync: () => true });
  return renderedVolumes(compose.composeYaml);
}

function renderedVolumes(composeYaml: string): Record<string, RenderedService> {
  return (parseYaml(composeYaml) as { services: Record<string, RenderedService> }).services;
}

/** Violations of the host-state rule alone; the control and secret rules have their own cases. */
function stateDetails(violations: ReturnType<typeof findAuthorityViolations>): string[] {
  return violations
    .map((violation) => violation.detail)
    .filter((detail) => !/ control | reaches \S+ through /.test(detail));
}

/** A checkout holding only the given manifests, for the gate's rule cases. */
function withManifests(
  manifests: Record<string, Record<string, unknown>>,
  check: (details: string[]) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
  try {
    for (const [id, manifest] of Object.entries(manifests)) {
      mkdirSync(join(root, "services", id), { recursive: true });
      writeFileSync(
        join(root, "services", id, "service.json"),
        JSON.stringify({ id, ...manifest }),
      );
    }
    check(findAuthorityViolations(root).map((violation) => violation.detail));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Gate C: host authority", () => {
  const services = renderFullStack();

  it("renders every built-in service so the inspection is meaningful", () => {
    const expectedIds = findServiceManifestDirs(join(ROOT, "services"))
      .map((directory) => JSON.parse(readFileSync(join(directory, "service.json"), "utf8")).id)
      .sort();
    expect(Object.keys(services).sort()).toEqual(expectedIds);
    expect(services[AUTHORITY_SERVICE]).toBeUndefined();
  });

  it("rejects privileged mounts and listeners even on a newly named service", () => {
    withManifests(
      {
        worker: {
          container: { expose: [4300] },
          bindMounts: [
            { source: "@docker-socket", target: "/run/engine" },
            { source: "${DOCKER_CONFIG}", target: "/run/config", readOnly: true },
          ],
        },
      },
      (details) =>
        expect(details).toEqual(
          expect.arrayContaining([
            'service "worker" mounts the Docker socket',
            'service "worker" mounts Docker credentials',
            "declares a host control listener or Docker configuration",
          ]),
        ),
    );
  });

  it("grants the Docker socket to no service in the rendered stack", () => {
    const holders = Object.entries(services)
      .filter(([, service]) =>
        (service.volumes ?? []).some((volume) => volume.includes("docker.sock")),
      )
      .map(([id]) => id);
    expect(holders).toEqual([]);
  });

  it("grants Docker credentials to no service in the rendered stack", () => {
    const holders = Object.entries(services)
      .filter(([, service]) =>
        (service.volumes ?? []).some((volume) => volume.includes("/.docker")),
      )
      .map(([id]) => id);
    expect(holders).toEqual([]);
  });

  it("grants the host repository root to no service at all in the rendered stack", () => {
    const holders = Object.entries(services)
      .filter(([, service]) =>
        (service.volumes ?? []).some((volume) => {
          const [source = "", target = ""] = volume.split(":");
          // The repository root mounted at itself; a narrower subdirectory
          // (extension artifacts) is application data, not the checkout.
          return source !== "" && source === target && /openmapx/i.test(source);
        }),
      )
      .map(([id]) => id);
    expect(holders).toEqual([]);
  });

  it("keeps protected host state out of every other service's reach in the rendered stack", () => {
    // The journal, configuration candidates and privacy scratch
    // live in infra/docker/state/host. data-manager, which mounts the
    // data directory read-write as the same uid, must not reach any of it.
    const state = "./state/host";
    const reaching = Object.entries(services).flatMap(([id, service]) =>
      (service.volumes ?? [])
        .map((volume) => volume.split(":")[0] ?? "")
        .filter(
          (source) =>
            source === "." ||
            source === "./" ||
            source === "./state" ||
            source === state ||
            source.startsWith(`${state}/`),
        )
        .map((source) => `${id} ${source}`),
    );
    expect(reaching).toEqual([
      "api ./state/host/custom-integrations",
      "api ./state/host/integrations",
      "api ./state/host/community",
      "api ./state/host/extensions",
      "api ./state/host/release-updates",
      "api ./state/host/backup-status",
      "traefik ./state/host/configuration/current/traefik/traefik.yml",
      "traefik ./state/host/traefik/dynamic",
    ]);
    // Traefik reads its files; it never writes them.
    for (const volume of services.traefik?.volumes ?? []) {
      if (volume.startsWith("./state/")) expect(volume).toMatch(/:ro$/);
    }
    // The API reads the integrations the operator installed; it never writes them.
    const store = (services.api?.volumes ?? []).filter((volume) =>
      volume.startsWith("./state/host/custom-integrations:"),
    );
    expect(store).toHaveLength(1);
    expect(store[0]).toMatch(/\/app\/custom_integrations\}:ro$/);
    // And the installation records of them, at a fixed path, to verify every file.
    expect(
      (services.api?.volumes ?? []).filter((volume) =>
        volume.startsWith("./state/host/integrations:"),
      ),
    ).toEqual(["./state/host/integrations:/var/lib/openmapx/integration-records:ro"]);
    expect(services.api?.volumes).toEqual(
      expect.arrayContaining([
        "./state/host/community:/app/infra/docker/state/host/community:ro",
        "./state/host/extensions:/app/infra/docker/state/host/extensions:ro",
        "./state/api/erasure:/var/lib/openmapx/erasure",
        "./state/api/runtime:/var/lib/openmapx/runtime",
        "./state/api/selection:/app/infra/docker/state/api/selection:ro",
        "./state/host-status:/app/infra/docker/state/host-status:ro",
        "./state/host/release-updates:/app/infra/docker/state/host/release-updates:ro",
        "./state/host/backup-status:/app/infra/docker/state/host/backup-status:ro",
        "./backups:/app/infra/docker/backups:ro",
      ]),
    );
    expect(services["data-manager"]?.volumes).toContain(
      "./state/host-status:/app/infra/docker/state/host-status:ro",
    );
    expect(services["data-manager"]?.volumes).toContain("./data:/data");
    expect(services["data-manager"]?.volumes).toContain(
      "./state/data-manager/applied:/var/lib/openmapx/state/data-manager/applied:ro",
    );
  });

  it("mounts each service's release files from its own store tree, read-only, in a generation", () => {
    const loaded: LoadedService[] = findServiceManifestDirs(join(ROOT, "services")).map(
      (directory) => ({
        manifest: serviceManifestSchema.parse(
          JSON.parse(readFileSync(join(directory, "service.json"), "utf8")),
        ) as unknown as ServiceManifest,
        directory,
        isBuiltIn: true,
        enabled: true,
      }),
    );
    const {
      rendered: { composeYaml },
    } = renderConfiguration({
      infraDir: join(ROOT, "infra", "docker"),
      services: loaded,
      input: {
        domain: "maps.example.test",
        selectedRoots: loaded.map((service) => service.manifest.id),
        serviceConfigs: [],
        serviceSecrets: [
          { serviceId: "dawarich-postgis", values: { POSTGRES_PASSWORD: "test-db" } },
          ...["dawarich-app", "dawarich-sidekiq"].map((serviceId) => ({
            serviceId,
            values: {
              DATABASE_PASSWORD: "test-db",
              SECRET_KEY_BASE: "test-rails",
              OIDC_CLIENT_SECRET: "test-oidc",
            },
          })),
        ],
      },
    });
    const rendered = renderedVolumes(composeYaml);
    const store = "../../service-files/";
    const fromStore = Object.entries(rendered).flatMap(([id, service]) =>
      (service.volumes ?? [])
        .filter((volume) => volume.startsWith(store))
        .map((volume) => ({ id, volume })),
    );
    expect(fromStore.length).toBeGreaterThan(0);
    // Both Valkey services share just this entrypoint from the release store.
    const valkeyScript = fromStore.find(({ id }) => id === "redis")?.volume;
    expect(valkeyScript).toMatch(
      /\/redis\/[a-f0-9]{64}\/scripts\/openmapx-entrypoint\.sh:\/opt\/openmapx\/openmapx-entrypoint\.sh:ro$/,
    );
    expect(fromStore).toContainEqual({ id: "redis-control", volume: valkeyScript });
    for (const { id, volume } of fromStore) {
      expect(volume).toMatch(/:ro$/);
      const owner = volume.slice(store.length).split("/")[0];
      // pelias-pip and pelias-placeholder read pelias's file, and the MOTIS
      // staging slot the primary's entrypoint, through @service:.
      expect(
        owner === id ||
          (owner === "pelias" && id.startsWith("pelias-")) ||
          (owner === "motis" && id === "motis-staging") ||
          (id === "redis-control" && volume === valkeyScript),
      ).toBe(true);
    }
    // Nothing of a service's directory is mounted from the checkout any more.
    for (const service of Object.values(rendered)) {
      for (const volume of service.volumes ?? []) {
        expect(volume.startsWith("../../../../../services/")).toBe(false);
      }
    }
    // valhalla.json, which Valhalla rewrites, from its writable copy.
    expect(
      rendered.valhalla?.volumes?.filter((volume) => volume.includes("valhalla.json")),
    ).toEqual(["../../../../data/valhalla/config/valhalla.json:/custom_files/valhalla.json"]);
  });

  it("lets Traefik mount its own files from host state read-only, and no one else", () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
    try {
      const manifest = (id: string, mounts: Array<{ source: string; readOnly?: boolean }>) => {
        mkdirSync(join(root, "services", id), { recursive: true });
        writeFileSync(
          join(root, "services", id, "service.json"),
          JSON.stringify({
            id,
            bindMounts: mounts.map((mount) => ({ ...mount, target: `/mnt/${id}` })),
          }),
        );
      };
      const dynamic = "@infra:state/host/traefik/dynamic";
      const staticFile = "@infra:state/host/configuration/current/traefik/traefik.yml";
      const generation = "@infra:state/host/configuration/current";
      manifest("traefik", [{ source: dynamic }, { source: staticFile }, { source: generation }]);
      manifest("web", [{ source: dynamic }]);
      expect(findAuthorityViolations(root).map((violation) => violation.detail)).toEqual([
        `service "traefik" mounts protected host state (${generation})`,
        `service "web" mounts protected host state (${dynamic})`,
      ]);
      manifest("traefik", [{ source: dynamic, readOnly: false }]);
      expect(findAuthorityViolations(root).map((violation) => violation.detail)).toContain(
        `service "traefik" mounts protected host state (${dynamic})`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "@infra:state/host/custom-integrations",
    "@infra:state/host/integrations",
    "@infra:state/host/community",
    "@infra:state/host/extensions",
    "@infra:state/api/selection",
  ])("allows only read-only API access to %s", (store) => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
    try {
      const manifest = (id: string, mounts: Array<{ source: string; readOnly?: boolean }>) => {
        mkdirSync(join(root, "services", id), { recursive: true });
        writeFileSync(
          join(root, "services", id, "service.json"),
          JSON.stringify({
            id,
            bindMounts: mounts.map((mount) => ({ ...mount, target: `/mnt/${id}` })),
          }),
        );
      };
      manifest("api", [{ source: store, readOnly: true }, { source: store }]);
      manifest("web", [{ source: store, readOnly: true }]);
      manifest("data-manager", [{ source: store, readOnly: false }]);
      expect(findAuthorityViolations(root).map((violation) => violation.detail)).toEqual([
        `service "data-manager" mounts protected host state (${store})`,
        `service "web" mounts protected host state (${store})`,
      ]);
      manifest("api", [{ source: store, readOnly: false }]);
      expect(findAuthorityViolations(root).map((violation) => violation.detail)).toContain(
        `service "api" mounts protected host state (${store})`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["@infra:state/host/configuration", true],
    ["@infra:state/data-manager/applied", false],
  ] as const)("refuses unsafe Data Manager access to %s", (source, readOnly) => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
    try {
      const dir = join(root, "services", "data-manager");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "service.json"),
        JSON.stringify({
          id: "data-manager",
          bindMounts: [
            { source, target: "/var/lib/openmapx/state/data-manager/applied", readOnly },
          ],
        }),
      );
      expect(findAuthorityViolations(root).map((v) => v.detail)).toContain(
        `service "data-manager" mounts protected host state (${source})`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses the removed shared admission directory anywhere in code, tests or scripts", () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
    try {
      const name = [".admin", "target", "control"].join("-");
      mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
      mkdirSync(join(root, "scripts", "node_modules", "dep"), { recursive: true });
      const pods = join(root, "apps", "mobile", "ios", "Pods");
      mkdirSync(pods, { recursive: true });
      writeFileSync(join(pods, "generated.js"), `"${name}"\n`);
      writeFileSync(join(root, "apps", "mobile", "source.ts"), `"${name}"\n`);
      writeFileSync(join(root, "packages", "core", "src", "lease.ts"), `const dir = "${name}";\n`);
      writeFileSync(join(root, "scripts", "smoke.sh"), `rmdir "$DATA/${name}"\n`);
      writeFileSync(join(root, "scripts", "node_modules", "dep", "index.js"), `"${name}"\n`);
      writeFileSync(join(root, "packages", "core", "src", "notes.md"), `${name}\n`);
      expect(
        findAuthorityViolations(root)
          .filter((violation) => violation.detail.includes(name))
          .map((violation) => violation.file)
          .sort(),
      ).toEqual(["apps/mobile/source.ts", "packages/core/src/lease.ts", "scripts/smoke.sh"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a manifest that mounts protected host state", () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
    try {
      const manifest = (id: string, sources: string[]) => {
        mkdirSync(join(root, "services", id), { recursive: true });
        writeFileSync(
          join(root, "services", id, "service.json"),
          JSON.stringify({
            id,
            bindMounts: sources.map((source) => ({ source, target: `/mnt/${id}` })),
          }),
        );
      };
      manifest("api", ["@infra:state/host/configuration-candidates", "@infra:state/host"]);
      manifest("data-manager", ["@infra:data", "@infra:state", "@infra:."]);
      expect(stateDetails(findAuthorityViolations(root))).toEqual([
        `service "api" mounts protected host state (@infra:state/host/configuration-candidates)`,
        `service "api" mounts protected host state (@infra:state/host)`,
        `service "data-manager" mounts protected host state (@infra:state)`,
        `service "data-manager" mounts protected host state (@infra:.)`,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: literal Compose variable sources under test
  it("rejects host state reached through any other form of source", () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
    try {
      const manifest = (id: string, sources: string[]) => {
        mkdirSync(join(root, "services", id), { recursive: true });
        writeFileSync(
          join(root, "services", id, "service.json"),
          JSON.stringify({
            id,
            bindMounts: sources.map((source) => ({ source, target: `/mnt/${id}` })),
          }),
        );
      };
      manifest("api", ["${OPENMAPX_HOST_DIR:?OPENMAPX_HOST_DIR must be set}/custom_integrations"]);
      manifest("data-manager", [
        "${OPENMAPX_HOST_DIR}/infra/docker/state/host",
        "$OPENMAPX_HOST_DIR/infra/docker/state",
        "${OPENMAPX_HOST_DIR:-/srv/openmapx}/infra/docker",
        "${OPENMAPX_HOST_DIR}/infra/",
        "${OPENMAPX_HOST_DIR}/infra/docker/data/../.runtime-recovery",
        "${OPENMAPX_HOST_DIR}/infra/docker/data",
        "@infra:data/../state/host",
        "@infra:../..",
        "@service:pelias:../../infra/docker/state",
        "../../infra/docker/state/host/jobs.json",
        "config/data-manager.json",
      ]);
      manifest("photon", [
        "${OPENMAPX_STATE_DIR}/host",
        "${OPENMAPX_HOST_DIR}/${OPENMAPX_STATE_SUBDIR}",
        "@infra:data/${OPENMAPX_STATE_SUBDIR}",
        "/srv/openmapx/infra/docker/state",
      ]);
      expect(stateDetails(findAuthorityViolations(root))).toEqual([
        'service "api" mounts a host path this gate cannot place in the checkout (${OPENMAPX_HOST_DIR:?OPENMAPX_HOST_DIR must be set}/custom_integrations)',
        ...[
          "${OPENMAPX_HOST_DIR}/infra/docker/state/host",
          "$OPENMAPX_HOST_DIR/infra/docker/state",
          "${OPENMAPX_HOST_DIR:-/srv/openmapx}/infra/docker",
          "${OPENMAPX_HOST_DIR}/infra/",
          "${OPENMAPX_HOST_DIR}/infra/docker/data/../.runtime-recovery",
          "${OPENMAPX_HOST_DIR}/infra/docker/data",
        ].map(
          (source) =>
            `service "data-manager" mounts a host path this gate cannot place in the checkout (${source})`,
        ),
        ...[
          "@infra:data/../state/host",
          "@infra:../..",
          "@service:pelias:../../infra/docker/state",
          "../../infra/docker/state/host/jobs.json",
        ].map((source) => `service "data-manager" mounts protected host state (${source})`),
        ...[
          "${OPENMAPX_STATE_DIR}/host",
          "${OPENMAPX_HOST_DIR}/${OPENMAPX_STATE_SUBDIR}",
          "@infra:data/${OPENMAPX_STATE_SUBDIR}",
          "/srv/openmapx/infra/docker/state",
        ].map(
          (source) =>
            `service "photon" mounts a host path this gate cannot place in the checkout (${source})`,
        ),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: literal Compose variable sources under test

  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: literal Compose variable sources under test
  it("limits the local backup mount to read-only access by the API", () => {
    withManifests(
      {
        api: { bindMounts: [{ source: "@infra:backups", target: "/backups", readOnly: false }] },
        "data-manager": {
          bindMounts: [{ source: "@infra:backups", target: "/backups", readOnly: true }],
        },
      },
      (details) =>
        expect(details.sort()).toEqual([
          'service "api" exceeds read-only API backup access (@infra:backups)',
          'service "data-manager" exceeds read-only API backup access (@infra:backups)',
        ]),
    );
  });
  it("lets data-manager mount its own records, host status, the applied plan and the lease directory", () => {
    withManifests(
      {
        "data-manager": {
          bindMounts: [
            { source: "@infra:state/data-manager/control", target: "/var/lib/openmapx/control" },
            { source: "@infra:state/leases", target: "/var/lib/openmapx/leases" },
            { source: "@infra:state/leases/..", target: "/mnt/state" },
          ],
        },
        api: {
          bindMounts: [
            { source: "@infra:state/data-manager/control", target: "/mnt/records" },
            { source: "@infra:state/leases", target: "/mnt/leases" },
          ],
        },
      },
      (details) =>
        expect(details.sort()).toEqual([
          'service "api" mounts protected host state (@infra:state/data-manager/control)',
          'service "api" mounts protected host state (@infra:state/leases)',
          'service "data-manager" mounts protected host state (@infra:state/leases/..)',
        ]),
    );
  });

  it("keeps data-manager tokens and database role passwords with their holders", () => {
    const secret = (name: string) => ({
      source: `@infra:secrets/${name}`,
      target: `/run/secrets/${name}`,
    });
    withManifests(
      {
        "data-manager": {
          bindMounts: [
            secret("data-manager-api-token"),
            secret("data-manager-host-cli-token"),
            secret("postgres-data-manager-password"),
          ],
        },
        api: {
          bindMounts: [secret("data-manager-api-token"), secret("postgres-api-password")],
        },
        postgis: {
          bindMounts: [secret("postgres-api-password"), secret("postgres-data-manager-password")],
        },
        web: {
          bindMounts: [
            secret("data-manager-host-cli-token"),
            secret("data-manager-unknown-token"),
            secret("conditions-administration-token"),
            secret("postgres-api-password"),
          ],
        },
        martin: { bindMounts: [{ source: "@infra:secrets", target: "/s" }] },
      },
      (details) =>
        expect(details.filter((detail) => !/ control /.test(detail)).sort()).toEqual(
          [
            'service "web" mounts data-manager-host-cli-token (@infra:secrets/data-manager-host-cli-token)',
            'service "web" mounts an unknown data-manager token (@infra:secrets/data-manager-unknown-token)',
            'service "web" mounts conditions-administration-token (@infra:secrets/conditions-administration-token)',
            'service "web" mounts postgres-api-password (@infra:secrets/postgres-api-password)',
            ...[
              "conditions-administration-token",
              "data-manager-api-token",
              "data-manager-host-cli-token",
              "postgres-api-password",
              "postgres-data-manager-password",
            ].map((name) => `service "martin" reaches ${name} through @infra:secrets`),
          ].sort(),
        ),
    );
  });

  it("keeps the database superuser to PostGIS and the API and data-manager on their own roles", () => {
    const own = (
      role: string,
      password: string,
      url = `postgresql://${role}@postgis:5432/openmapx`,
    ) => ({
      container: {
        environment: { DATABASE_URL: url, DATABASE_PASSWORD_FILE: `/run/secrets/${password}` },
      },
      bindMounts: [{ source: `@infra:secrets/${password}`, target: `/run/secrets/${password}` }],
    });
    const url = (value: string) => ({ container: { environment: { DATABASE_URL: value } } });
    withManifests(
      {
        postgis: { container: { environment: { POSTGRES_USER: "postgres" } } },
        api: own(
          "openmapx_api",
          "postgres-api-password",
          "postgresql://openmapx_data_manager@postgis:5432/openmapx",
        ),
        "data-manager": url("postgresql://openmapx_data_manager:secret@postgis:5432/openmapx"),
        openconditions: url("postgresql://postgres:secret@postgis:5432/openmapx"),
        martin: url("postgresql://openmapx_tiles:${MARTIN_DB_PASSWORD}@postgis:5432/openmapx"),
      },
      (details) =>
        expect([...details].sort()).toEqual(
          [
            'service "api" must connect to PostgreSQL as openmapx_api, without a password in the URL',
            'service "data-manager" must connect to PostgreSQL as openmapx_data_manager, without a password in the URL',
            'service "data-manager" must read its database password from its own mounted postgres-data-manager-password',
            'service "openconditions" connects to PostgreSQL as the superuser',
          ].sort(),
        ),
    );
    // A container without DATABASE_URL would fall back to the superuser default.
    withManifests({ api: { container: { environment: {} } } }, (details) =>
      expect(details).toEqual([
        'service "api" must connect to PostgreSQL as openmapx_api, without a password in the URL',
        'service "api" must read its database password from its own mounted postgres-api-password',
      ]),
    );
    withManifests(
      {
        api: own("openmapx_api", "postgres-api-password"),
        "data-manager": own("openmapx_data_manager", "postgres-data-manager-password"),
      },
      (details) => expect(details).toEqual([]),
    );
  });

  it("hands the database superuser's password to PostGIS alone", () => {
    const environment = (values: Record<string, string>) => ({
      container: { environment: values },
    });
    withManifests(
      {
        postgis: environment({ POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?must be set}" }),
        nominatim: environment({ NOMINATIM_PASSWORD: "${POSTGRES_PASSWORD:?must be set}" }),
        photon: environment({ SCRIPT: "echo $POSTGRES_PASSWORD" }),
        // Blanking the variable, and another database's own key, are not references.
        api: {
          container: {
            environment: {
              DATABASE_URL: "postgresql://openmapx_api@postgis:5432/openmapx",
              DATABASE_PASSWORD_FILE: "/run/secrets/postgres-api-password",
              POSTGRES_PASSWORD: "",
            },
          },
          bindMounts: [
            {
              source: "@infra:secrets/postgres-api-password",
              target: "/run/secrets/postgres-api-password",
            },
          ],
        },
        "dawarich-postgis": {
          configSchema: { properties: { POSTGRES_PASSWORD: { "x-openmapx-secret": true } } },
        },
        martin: environment({ NOMINATIM_PASSWORD: "${NOMINATIM_DB_PASSWORD:?must be set}" }),
      },
      (details) =>
        expect([...details].sort()).toEqual(
          [
            'service "nominatim" receives the PostgreSQL superuser password',
            'service "photon" receives the PostgreSQL superuser password',
          ].sort(),
        ),
    );
  });
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: literal Compose variable sources under test

  it("rejects a Docker provider in nested configuration of another service", () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
    try {
      const dir = join(root, "services", "other", "config", "proxy");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "nested.yaml"), "providers:\n  docker: {}\n");
      expect(findAuthorityViolations(root)).toEqual([
        {
          file: "services/other/config/proxy/nested.yaml",
          detail: "Service configuration declares a Docker provider",
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed when a rule names a service no manifest declares", () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-authority-"));
    try {
      mkdirSync(join(root, "services", "postgis"), { recursive: true });
      writeFileSync(join(root, "services", "postgis", "service.json"), '{"id":"postgis"}');
      expect(
        findUnknownNamedServices(root, ["postgis", "renamed-api"]).map((v) => v.detail),
      ).toEqual(['names service "renamed-api", which has no services/renamed-api/service.json']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ships no Docker CLI in the API image", () => {
    const dockerfile = readFileSync(join(ROOT, "apps", "api", "Dockerfile"), "utf8");
    expect(dockerfile).not.toMatch(/\bdocker-cli\b/);
    expect(dockerfile).not.toMatch(/\bdocker-cli-compose\b/);
    // And it must not run as root.
    expect(dockerfile).toMatch(/^USER node$/m);
  });

  it("keeps every production image off the root user", () => {
    const dockerfiles = readdirSync(join(ROOT, "apps"))
      .map((name) => join(ROOT, "apps", name, "Dockerfile"))
      .filter((path) => {
        try {
          return statSync(path).isFile();
        } catch {
          return false;
        }
      });
    expect(dockerfiles.length).toBeGreaterThan(0);
    for (const path of dockerfiles) {
      // `USER node`, `USER nextjs`, and `USER node:node` are all non-root.
      expect(readFileSync(path, "utf8"), path).toMatch(/^USER (?!root\b)[\w:-]+$/m);
    }
  });
});
