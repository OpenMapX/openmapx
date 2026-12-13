import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RenderContext, renderCompose, renderServiceSnippet } from "../compose-renderer";
import { CONTAINER_LOGGING_ENV, DEFAULT_CONTAINER_LOGGING } from "../container-logging";
import type { LoadedService } from "../types";

const servicesDir = join(__dirname, "..", "..", "..", "..", "..", "services");

function builtIn(id: string): LoadedService {
  const directory = join(servicesDir, id);
  return {
    manifest: JSON.parse(readFileSync(join(directory, "service.json"), "utf8")),
    directory,
    isBuiltIn: true,
    enabled: true,
  };
}

function community(id: string, container: Record<string, unknown> = {}): LoadedService {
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
        expose: [8080],
        ...container,
      },
    } as LoadedService["manifest"],
    directory: `/community/${id}`,
    isBuiltIn: false,
    enabled: true,
    extension: { id: `${id}-ext`, approvedGrants: [] },
  };
}

function renderAll(
  services: LoadedService[],
  ctx: Partial<RenderContext> = {},
): { services: Record<string, { logging?: unknown; pull_policy?: unknown }> } {
  // The data the built-ins consume comes from the data manager.
  const rendered = [builtIn("data-manager"), ...services];
  const { composeYaml } = renderCompose(rendered, {
    allServices: rendered,
    domain: "example.com",
    externalProxyNetwork: null,
    existsSync: () => true,
    infraDir: "/opt/openmapx/infra/docker",
    ...ctx,
  });
  return parseYaml(composeYaml) as {
    services: Record<string, { logging?: unknown; pull_policy?: unknown }>;
  };
}

function makeService(container: LoadedService["manifest"]["container"]): LoadedService {
  return {
    manifest: {
      id: "test-svc",
      name: "Test Service",
      version: "1.0.0",
      quality: "built-in",
      container,
    },
    directory: "/fake/services/test-svc",
    isBuiltIn: true,
    enabled: true,
  };
}

describe("renderServiceSnippet platform slots", () => {
  const recipients = [
    "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz",
    "age14g25eupeta6p0dk329dnvv9r0ayez2w78w49czy6w52vk2t2juzse76ye9",
  ];
  const agent = () =>
    makeService({
      image: "openmapx/ops-agent",
      tag: "latest",
      environment: {
        OPENMAPX_RELEASE: "${OPENMAPX_RELEASE:-stable}",
        BACKUP_RECIPIENTS: "${BACKUP_RECIPIENTS:-}",
        RETENTION_BACKUP_DAYS: "${RETENTION_BACKUP_DAYS:-30}",
      },
    });
  const values = {
    domain: "localhost",
    acmeEmail: "admin@example.com",
    defaultRegion: null,
    backupRetentionDays: 30,
    backupRecipients: recipients,
  };

  it("writes the adopted recipient list joined with commas", () => {
    const snippet = renderServiceSnippet(agent(), {
      existsSync: () => true,
      platform: { version: 1, backupRecipients: { source: "database", value: recipients } },
      platformValues: values,
    });
    expect(snippet.environment?.OPENMAPX_RELEASE).toBe("${OPENMAPX_RELEASE:-stable}");
    expect(snippet.environment?.BACKUP_RECIPIENTS).toBe(recipients.join(","));
    expect(snippet.environment?.RETENTION_BACKUP_DAYS).toBe("${RETENTION_BACKUP_DAYS:-30}");
  });

  it("writes an empty adopted list as an empty value", () => {
    const snippet = renderServiceSnippet(agent(), {
      existsSync: () => true,
      platform: { version: 1, backupRecipients: { source: "database", value: [] } },
      platformValues: { ...values, backupRecipients: [] },
    });
    expect(snippet.environment?.BACKUP_RECIPIENTS).toBe("");
  });

  it("keeps the host interpolation while the host owns the recipients", () => {
    const snippet = renderServiceSnippet(agent(), {
      existsSync: () => true,
      platform: { version: 1, backupRecipients: { source: "host" } },
      platformValues: values,
    });
    expect(snippet.environment?.BACKUP_RECIPIENTS).toBe("${BACKUP_RECIPIENTS:-}");
  });
});

describe("renderServiceSnippet GPU support", () => {
  it("renders a readable tag plus the immutable manifest digest", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const service = makeService({
      image: "vendor/image",
      tag: "1.2.3",
      digest,
    });

    const snippet = renderServiceSnippet(service, { existsSync: () => true });

    expect(snippet.image).toBe(`vendor/image:1.2.3@${digest}`);
  });

  it("emits deploy.resources.reservations.devices for a container with gpu", () => {
    const service = makeService({
      image: "ollama/ollama",
      tag: "latest",
      memory: "8g",
      gpu: { driver: "nvidia", count: "all", capabilities: ["gpu"] },
    });

    const snippet = renderServiceSnippet(service, { existsSync: () => true });

    expect(snippet.deploy?.resources?.reservations?.devices).toEqual([
      { driver: "nvidia", count: "all", capabilities: ["gpu"] },
    ]);
    expect(snippet.deploy?.resources?.limits?.memory).toBe("8g");
  });

  it("emits only limits when there is no gpu", () => {
    const service = makeService({
      image: "nginx",
      tag: "stable",
      memory: "512m",
    });

    const snippet = renderServiceSnippet(service, { existsSync: () => true });

    expect(snippet.deploy?.resources?.limits?.memory).toBe("512m");
    expect(snippet.deploy?.resources?.reservations).toBeUndefined();
  });

  it("omits deploy entirely when neither memory nor gpu is set", () => {
    const service = makeService({ image: "busybox", tag: "latest" });
    const snippet = renderServiceSnippet(service, { existsSync: () => true });
    expect(snippet.deploy).toBeUndefined();
  });
});

describe("renderServiceSnippet stop grace period", () => {
  it("gives a container the stop grace period its manifest declares, and Docker's default otherwise", () => {
    const declared = makeService({ image: "postgis/postgis", tag: "18", stopGracePeriod: "5m" });
    expect(renderServiceSnippet(declared, { existsSync: () => true }).stop_grace_period).toBe("5m");
    const undeclared = makeService({ image: "busybox", tag: "latest" });
    expect(renderServiceSnippet(undeclared, { existsSync: () => true })).not.toHaveProperty(
      "stop_grace_period",
    );
  });
});

describe("service secret mounts", () => {
  it("wires secret keys into the service's secret mounts + <KEY>_FILE env", () => {
    const service = makeService({ image: "ghcr.io/openconditions/ingest", tag: "latest" });
    const snippet = renderServiceSnippet(service, {
      existsSync: () => true,
      serviceSecretKeys: new Map([["test-svc", ["NH_API_KEY"]]]),
    });
    expect(snippet.secrets).toEqual([{ source: "test-svc__NH_API_KEY", target: "NH_API_KEY" }]);
    expect(snippet.environment?.NH_API_KEY_FILE).toBe("/run/secrets/NH_API_KEY");
  });
});

describe("narrowed render preserves the vault-secret record", () => {
  const keys = new Map([
    ["test-svc", ["NH_API_KEY"]],
    ["openconditions-ingest", ["SE_TRAFIKVERKET_API_KEY"]],
  ]);

  it("keeps top-level secrets entries for services outside the rendered subset", () => {
    // Only test-svc is rendered; openconditions-ingest is excluded (e.g.
    // `compose render --services ...`). Its secret record must survive so the
    // next full render can re-attach the mounts instead of silently dropping
    // the credentials.
    const service = makeService({ image: "t/x", tag: "latest" });
    const { composeYaml } = renderCompose([service], { serviceSecretKeys: keys });
    expect(composeYaml).toContain("test-svc__NH_API_KEY");
    expect(composeYaml).toContain("openconditions-ingest__SE_TRAFIKVERKET_API_KEY");
    expect(composeYaml).toContain(
      "./.generated-secrets/openconditions-ingest/SE_TRAFIKVERKET_API_KEY",
    );
    // The excluded service itself is NOT rendered — only its secret record.
    expect(composeYaml).not.toContain("openconditions-ingest:\n");
  });
});

describe("image pulls", () => {
  it("forbids Compose to pull for every service", () => {
    const { services } = renderAll([builtIn("valhalla"), community("demo")], {});
    expect(Object.keys(services)).toEqual(["data-manager", "valhalla", "demo"]);
    expect(Object.values(services).map((service) => service.pull_policy)).toEqual([
      "never",
      "never",
      "never",
    ]);
  });

  it("writes the pull policy right after the logging block", () => {
    const { services } = renderAll([community("demo")], { containerLogging: "local" });
    const keys = Object.keys(services.demo ?? {});
    expect(keys.indexOf("pull_policy")).toBe(keys.indexOf("logging") + 1);
  });
});

describe("container logging", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gives every built-in and community service the rotating default", () => {
    const { services } = renderAll([builtIn("valhalla"), builtIn("motis"), community("demo")], {
      containerLogging: "local",
    });
    for (const id of ["valhalla", "motis", "demo"])
      expect(services[id]?.logging).toEqual(DEFAULT_CONTAINER_LOGGING);
  });

  it("writes no logging block when the operator's daemon decides", () => {
    const { services } = renderAll([builtIn("valhalla"), community("demo")], {
      containerLogging: "daemon",
    });
    expect(Object.keys(services)).toEqual(expect.arrayContaining(["valhalla", "demo"]));
    expect(Object.values(services).every((service) => service.logging === undefined)).toBe(true);
  });

  it("keeps a manifest's own logging block in either mode", () => {
    const own = { driver: "syslog", options: { tag: "demo" } };
    const service = community("demo", { logging: own });
    service.extension = { id: "demo-ext", approvedGrants: ["logging"] };
    for (const containerLogging of ["local", "daemon"] as const)
      expect(renderAll([service], { containerLogging }).services.demo?.logging).toEqual(own);
  });

  it("reads the mode from the environment when the context leaves it out", () => {
    vi.stubEnv(CONTAINER_LOGGING_ENV, "daemon");
    expect(renderAll([builtIn("valhalla")]).services.valhalla?.logging).toBeUndefined();
    vi.stubEnv(CONTAINER_LOGGING_ENV, "");
    expect(renderAll([builtIn("valhalla")]).services.valhalla?.logging).toEqual(
      DEFAULT_CONTAINER_LOGGING,
    );
  });

  it("renders the default regardless of the environment when the context sets null", () => {
    vi.stubEnv(CONTAINER_LOGGING_ENV, "daemon");
    expect(
      renderAll([builtIn("valhalla")], { containerLogging: null }).services.valhalla?.logging,
    ).toEqual(DEFAULT_CONTAINER_LOGGING);
  });

  it("leaves no built-in manifest with a logging block of its own", () => {
    for (const id of [
      "brouter",
      "dawarich-app",
      "dawarich-sidekiq",
      "motis",
      "motis-staging",
      "overpass",
    ])
      expect(builtIn(id).manifest.container.logging).toBeUndefined();
  });
});
