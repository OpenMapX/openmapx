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
 * Gate C — host authority.
 *
 * Track 4 is complete only when a policy test AND a rendered stack jointly show
 * that the Docker socket, host repository write access, and Docker credentials
 * exist only in the operations agent. Searching source is not sufficient, so
 * this renders the full built-in stack and inspects the produced Compose
 * mounts, networks, and users rather than the manifests alone.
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

/** Violations of the agent-state rule alone; the control and secret rules have their own cases. */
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

describe("Gate C — host authority", () => {
  const services = renderFullStack();

  it("renders every built-in service so the inspection is meaningful", () => {
    const expectedIds = findServiceManifestDirs(join(ROOT, "services"))
      .map((directory) => JSON.parse(readFileSync(join(directory, "service.json"), "utf8")).id)
      .sort();
    expect(Object.keys(services).sort()).toEqual(expectedIds);
    expect(services[AUTHORITY_SERVICE]).toBeDefined();
  });

  it("grants the Docker socket to the operations agent alone in the rendered stack", () => {
    const holders = Object.entries(services)
      .filter(([, service]) =>
        (service.volumes ?? []).some((volume) => volume.includes("docker.sock")),
      )
      .map(([id]) => id);
    expect(holders).toEqual([AUTHORITY_SERVICE]);
  });

  it("grants Docker credentials to the operations agent alone in the rendered stack", () => {
    const holders = Object.entries(services)
      .filter(([, service]) =>
        (service.volumes ?? []).some((volume) => volume.includes("/.docker")),
      )
      .map(([id]) => id);
    expect(holders).toEqual([AUTHORITY_SERVICE]);
  });

  it("grants the host repository root to no service at all in the rendered stack", () => {
    // Host repository WRITE access was the third leg of Gate C. Every caller now
    // reaches `infra/docker/` through typed agent operations instead.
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

  it("keeps the operations agent's state out of every other service's reach in the rendered stack", () => {
    // The journal, configuration candidates and privacy scratch
    // live in infra/docker/state/ops-agent. data-manager, which mounts the
    // data directory read-write as the same uid, must not reach any of it.
    const state = "./state/ops-agent";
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
    expect(reaching.filter((entry) => !entry.startsWith(`${AUTHORITY_SERVICE} `))).toEqual([
      "api ./state/ops-agent/custom-integrations",
      "api ./state/ops-agent/integrations",
      "api ./state/ops-agent/community",
      "api ./state/ops-agent/extensions",
      "api ./state/ops-agent/release-updates",
      "api ./state/ops-agent/backup-status",
      "traefik ./state/ops-agent/configuration/current/traefik/traefik.yml",
      "traefik ./state/ops-agent/traefik/dynamic",
    ]);
    // Traefik reads its files; it never writes them.
    for (const volume of services.traefik?.volumes ?? []) {
      if (volume.startsWith("./state/")) expect(volume).toMatch(/:ro$/);
    }
    // The API reads the integrations the agent installed; it never writes them.
    const store = (services.api?.volumes ?? []).filter((volume) =>
      volume.startsWith("./state/ops-agent/custom-integrations:"),
    );
    expect(store).toHaveLength(1);
    expect(store[0]).toMatch(/\/app\/custom_integrations\}:ro$/);
    // And the agent's records of them, at a fixed path, to verify every file.
    expect(
      (services.api?.volumes ?? []).filter((volume) =>
        volume.startsWith("./state/ops-agent/integrations:"),
      ),
    ).toEqual(["./state/ops-agent/integrations:/var/lib/openmapx/integration-records:ro"]);
    expect(services.api?.volumes).toEqual(
      expect.arrayContaining([
        "./state/ops-agent/community:/app/infra/docker/state/ops-agent/community:ro",
        "./state/ops-agent/extensions:/app/infra/docker/state/ops-agent/extensions:ro",
        "./state/api/selection:/app/infra/docker/state/api/selection:ro",
        "./state/host-status:/app/infra/docker/state/host-status:ro",
        "./state/ops-agent/release-updates:/app/infra/docker/state/ops-agent/release-updates:ro",
        "./state/ops-agent/backup-status:/app/infra/docker/state/ops-agent/backup-status:ro",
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
    for (const { id, volume } of fromStore) {
      expect(volume).toMatch(/:ro$/);
      const owner = volume.slice(store.length).split("/")[0];
      // pelias-pip and pelias-placeholder read pelias's file, and the MOTIS
      // staging slot the primary's entrypoint, through @service:.
      expect(
        owner === id ||
          (owner === "pelias" && id.startsWith("pelias-")) ||
          (owner === "motis" && id === "motis-staging"),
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

  it("lets Traefik mount its own files from the agent's state read-only, and no one else", () => {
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
      const dynamic = "@infra:state/ops-agent/traefik/dynamic";
      const staticFile = "@infra:state/ops-agent/configuration/current/traefik/traefik.yml";
      const generation = "@infra:state/ops-agent/configuration/current";
      manifest("traefik", [{ source: dynamic }, { source: staticFile }, { source: generation }]);
      manifest("web", [{ source: dynamic }]);
      expect(findAuthorityViolations(root).map((violation) => violation.detail)).toEqual([
        `service "traefik" mounts the operations agent's state (${generation})`,
        `service "web" mounts the operations agent's state (${dynamic})`,
      ]);
      manifest("traefik", [{ source: dynamic, readOnly: false }]);
      expect(findAuthorityViolations(root).map((violation) => violation.detail)).toContain(
        `service "traefik" mounts the operations agent's state (${dynamic})`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "@infra:state/ops-agent/custom-integrations",
    "@infra:state/ops-agent/integrations",
    "@infra:state/ops-agent/community",
    "@infra:state/ops-agent/extensions",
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
        `service "data-manager" mounts the operations agent's state (${store})`,
        `service "web" mounts the operations agent's state (${store})`,
      ]);
      manifest("api", [{ source: store, readOnly: false }]);
      expect(findAuthorityViolations(root).map((violation) => violation.detail)).toContain(
        `service "api" mounts the operations agent's state (${store})`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["@infra:state/ops-agent/configuration", true],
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
        `service "data-manager" mounts the operations agent's state (${source})`,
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

  it("rejects a manifest that mounts the operations agent's state", () => {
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
      manifest("api", [
        "@infra:state/ops-agent/configuration-candidates",
        "@infra:state/ops-agent",
      ]);
      manifest("data-manager", ["@infra:data", "@infra:state", "@infra:."]);
      manifest("ops-agent", ["@infra:state/ops-agent/configuration-candidates"]);
      expect(stateDetails(findAuthorityViolations(root))).toEqual([
        `service "api" mounts the operations agent's state (@infra:state/ops-agent/configuration-candidates)`,
        `service "api" mounts the operations agent's state (@infra:state/ops-agent)`,
        `service "data-manager" mounts the operations agent's state (@infra:state)`,
        `service "data-manager" mounts the operations agent's state (@infra:.)`,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: literal Compose variable sources under test
  it("rejects the agent's state reached through any other form of source", () => {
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
        "${OPENMAPX_HOST_DIR}/infra/docker/state/ops-agent",
        "$OPENMAPX_HOST_DIR/infra/docker/state",
        "${OPENMAPX_HOST_DIR:-/srv/openmapx}/infra/docker",
        "${OPENMAPX_HOST_DIR}/infra/",
        "${OPENMAPX_HOST_DIR}/infra/docker/data/../.runtime-recovery",
        "${OPENMAPX_HOST_DIR}/infra/docker/data",
        "@infra:data/../state/ops-agent",
        "@infra:../..",
        "@service:pelias:../../infra/docker/state",
        "../../infra/docker/state/ops-agent/jobs.json",
        "config/data-manager.json",
      ]);
      manifest("photon", [
        "${OPENMAPX_STATE_DIR}/ops-agent",
        "${OPENMAPX_HOST_DIR}/${OPENMAPX_STATE_SUBDIR}",
        "@infra:data/${OPENMAPX_STATE_SUBDIR}",
        "/srv/openmapx/infra/docker/state",
      ]);
      manifest("ops-agent", ["${OPENMAPX_HOST_DIR}/infra/docker/state"]);
      expect(stateDetails(findAuthorityViolations(root))).toEqual([
        ...[
          "${OPENMAPX_HOST_DIR}/infra/docker/state/ops-agent",
          "$OPENMAPX_HOST_DIR/infra/docker/state",
          "${OPENMAPX_HOST_DIR:-/srv/openmapx}/infra/docker",
          "${OPENMAPX_HOST_DIR}/infra/",
          "${OPENMAPX_HOST_DIR}/infra/docker/data/../.runtime-recovery",
          "@infra:data/../state/ops-agent",
          "@infra:../..",
          "@service:pelias:../../infra/docker/state",
          "../../infra/docker/state/ops-agent/jobs.json",
        ].map((source) => `service "data-manager" mounts the operations agent's state (${source})`),
        ...[
          "${OPENMAPX_STATE_DIR}/ops-agent",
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
          'service "api" mounts the operations agent\'s state (@infra:state/data-manager/control)',
          'service "api" mounts the operations agent\'s state (@infra:state/leases)',
          'service "data-manager" mounts the operations agent\'s state (@infra:state/leases/..)',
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
            secret("data-manager-ops-agent-token"),
            secret("data-manager-host-cli-token"),
            secret("postgres-data-manager-password"),
          ],
        },
        api: {
          bindMounts: [
            secret("data-manager-api-token"),
            secret("data-manager-ops-agent-token"),
            secret("postgres-api-password"),
          ],
        },
        "ops-agent": {
          // The agent alone may mount the whole secrets directory.
          bindMounts: [
            secret("data-manager-ops-agent-token"),
            { source: "@infra:secrets", target: "/s" },
          ],
        },
        postgis: {
          bindMounts: [secret("postgres-api-password"), secret("postgres-data-manager-password")],
        },
        web: {
          bindMounts: [
            secret("data-manager-host-cli-token"),
            secret("data-manager-unknown-token"),
            secret("postgres-api-password"),
          ],
        },
        martin: { bindMounts: [{ source: "@infra:secrets", target: "/s" }] },
      },
      (details) =>
        expect(details.filter((detail) => !/ control /.test(detail)).sort()).toEqual(
          [
            'service "api" mounts data-manager-ops-agent-token (@infra:secrets/data-manager-ops-agent-token)',
            'service "web" mounts data-manager-host-cli-token (@infra:secrets/data-manager-host-cli-token)',
            'service "web" mounts an unknown data-manager token (@infra:secrets/data-manager-unknown-token)',
            'service "web" mounts postgres-api-password (@infra:secrets/postgres-api-password)',
            ...[
              "data-manager-api-token",
              "data-manager-ops-agent-token",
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

  it("declares no Docker provider anywhere in production service configuration", () => {
    // Traefik's socket provider was host authority by another name.
    const traefik = readFileSync(
      join(ROOT, "services", "traefik", "config", "traefik.yml"),
      "utf8",
    );
    expect(traefik).not.toContain("docker.sock");
    expect(traefik).not.toMatch(/^\s*docker:\s*$/m);
  });

  it("passes the standalone policy gate with no violations", () => {
    expect(findUnknownNamedServices(ROOT)).toEqual([]);
    expect(findAuthorityViolations(ROOT)).toEqual([]);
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
