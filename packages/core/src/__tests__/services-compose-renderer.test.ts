import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";
import { describe, expect, it, vi } from "vitest";
import { capabilitySecretKey } from "../services/capability-endpoints";
import {
  hostPortVariable,
  renderCompose,
  renderServiceSnippet,
  resolveProxyHost,
} from "../services/compose-renderer";
import { serviceContainerName, serviceNetworkAlias } from "../services/core-service-ids";
import { CURRENT_CONFIGURATION } from "../services/deployment";
import {
  DEFAULT_EXTENSIONS_SUBNET,
  EXTENSION_NETWORK_TARGETS,
  EXTENSION_PLATFORM_MEMBER_IDS,
  EXTENSIONS_SUBNET_ENV,
  hostPathTouchesCheckout,
  readExtensionsSubnet,
} from "../services/extension-networks";
import type { LoadedService } from "../services/types";

function svc(id: string, opts: Partial<LoadedService["manifest"]> = {}): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: { image: `t/${id}`, tag: "latest", expose: [80] },
      ...opts,
    },
    directory: `/repo/services/${id}`,
    isBuiltIn: true,
    enabled: true,
  };
}

/** A service's rendered networks: on each, it answers to its project-unique name. */
function onNetworks(id: string, networks: string[], declared: Record<string, string[]> = {}) {
  return Object.fromEntries(
    networks.map((network) => [
      network,
      { aliases: [`openmapx-${id}`, ...(declared[network] ?? [])] },
    ]),
  );
}

function communitySvc(id: string, opts: Partial<LoadedService["manifest"]> = {}): LoadedService {
  const service = svc(id, { ...opts, quality: "community" });
  return {
    ...service,
    // A community service must declare the memory it may use.
    manifest: {
      ...service.manifest,
      container: { memory: "256m", ...service.manifest.container },
    },
    isBuiltIn: false,
    extension: { id: `${id}-ext`, approvedGrants: [] },
  };
}

describe("renderServiceSnippet", () => {
  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation under test
  it("escapes Compose interpolation in every community-controlled command and environment scalar", () => {
    const snippet = renderServiceSnippet(
      communitySvc("community-env", {
        container: {
          image: "t/community-env",
          tag: "latest",
          command: ["echo", "${POSTGRES_PASSWORD}", "$POSTGRES_PASSWORD"],
          entrypoint: ["sh", "-c", "echo ${POSTGRES_PASSWORD} $POSTGRES_PASSWORD"],
          environment: {
            "${POSTGRES_PASSWORD}": "$POSTGRES_PASSWORD",
            PLAIN_KEY: "prefix-${POSTGRES_PASSWORD}-$POSTGRES_PASSWORD",
          },
          healthcheck: {
            type: "exec",
            command: ["sh", "-c", "echo ${POSTGRES_PASSWORD} $POSTGRES_PASSWORD"],
          },
        },
      }),
      {
        resolvedServiceConfigs: new Map([
          ["community-env", { $OPERATOR_KEY: "${OPERATOR_VALUE} $OPERATOR_VALUE" }],
        ]),
      },
    );

    expect(snippet.command).toEqual(["echo", "$${POSTGRES_PASSWORD}", "$$POSTGRES_PASSWORD"]);
    expect(snippet.entrypoint).toEqual([
      "sh",
      "-c",
      "echo $${POSTGRES_PASSWORD} $$POSTGRES_PASSWORD",
    ]);
    expect(snippet.environment).toEqual({
      "$${POSTGRES_PASSWORD}": "$$POSTGRES_PASSWORD",
      PLAIN_KEY: "prefix-$${POSTGRES_PASSWORD}-$$POSTGRES_PASSWORD",
      $$OPERATOR_KEY: "$${OPERATOR_VALUE} $$OPERATOR_VALUE",
    });
    expect(snippet.healthcheck?.test).toEqual([
      "CMD",
      "sh",
      "-c",
      "echo $${POSTGRES_PASSWORD} $$POSTGRES_PASSWORD",
    ]);
  });

  it("delivers an extension setting's exact bytes to a community container, interpolating nothing", () => {
    const value = 'a$b ${HOME} "q"';
    const service = communitySvc("demo", {
      container: { image: "t/demo", tag: "1" },
      configSchema: {
        type: "object",
        properties: { INSTANCE_LABEL: { type: "string" } },
      },
    });
    const plain = renderServiceSnippet(service, {
      resolvedServiceConfigs: new Map([["demo", { INSTANCE_LABEL: value }]]),
    });
    expect(plain.environment?.INSTANCE_LABEL).toBe('a$$b $${HOME} "q"');

    const reserved = `${value}\nnext line ?x=1&y=#%2F@:`;
    const { composeYaml } = renderCompose([service], {
      domain: "example.com",
      externalProxyNetwork: null,
      existsSync: () => true,
      resolvedServiceConfigs: new Map([["demo", { INSTANCE_LABEL: reserved }]]),
    });
    const rendered = (
      parseYaml(composeYaml) as {
        services: Record<string, { environment?: Record<string, string> }>;
      }
    ).services.demo?.environment?.INSTANCE_LABEL;
    // Compose turns `$$` into `$` and nothing else: the container reads the value as entered.
    expect(rendered?.replaceAll("$$", "$")).toBe(reserved);

    const secret = renderServiceSnippet(service, {
      serviceSecretKeys: new Map([["demo", ["INSTANCE_LABEL"]]]),
    });
    expect(secret.environment).toEqual({ INSTANCE_LABEL_FILE: "/run/secrets/INSTANCE_LABEL" });
    expect(JSON.stringify(secret)).not.toContain("HOME");
  });

  it("preserves Compose interpolation for equivalent first-party command and environment scalars", () => {
    const snippet = renderServiceSnippet(
      svc("first-party-env", {
        container: {
          image: "t/first-party-env",
          tag: "latest",
          command: ["echo", "${NAME}"],
          entrypoint: ["sh", "-c", "echo ${NAME}"],
          environment: { "${NAME}": "${NAME}" },
          healthcheck: { type: "exec", command: ["echo", "${NAME}"] },
        },
      }),
      {},
    );

    expect(snippet.command).toEqual(["echo", "${NAME}"]);
    expect(snippet.entrypoint).toEqual(["sh", "-c", "echo ${NAME}"]);
    expect(snippet.environment).toEqual({ "${NAME}": "${NAME}" });
    expect(snippet.healthcheck?.test).toEqual(["CMD", "echo", "${NAME}"]);
  });

  /** Every string and every object key reachable from a rendered snippet. */
  function stringLeaves(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(stringLeaves);
    if (value && typeof value === "object") {
      return Object.entries(value).flatMap(([key, child]) => [key, ...stringLeaves(child)]);
    }
    return [];
  }

  /** A community service with the marker in every manifest string that reaches the snippet. */
  function everyStringFieldWith(marker: string): LoadedService {
    const path = `/mnt/${marker}`;
    const service = communitySvc("probe", {
      container: {
        image: "t/probe",
        tag: "latest",
        expose: [80],
        command: [marker, `--flag=${marker}`],
        entrypoint: [marker],
        environment: { [marker]: marker, PLAIN_KEY: `a-${marker}-b` },
        workingDir: path,
        user: marker,
        shmSize: marker,
        memory: "256m",
        healthcheck: {
          type: "exec",
          command: ["sh", "-c", marker],
          interval: marker,
          timeout: marker,
          startPeriod: marker,
        },
        dependsOn: [{ service: marker, condition: "service_started" }],
        gpu: { driver: marker, count: "all", capabilities: [marker] },
      },
      volumes: [{ name: "openmapx-probe-data", mountAt: path }],
      consumes: [{ type: "osm-pbf", mountAt: path, readOnly: true }],
      exposure: { hostPorts: [{ container: 80, host: 8080, bindAddress: marker }] },
    } as never);
    return {
      ...service,
      extension: { id: "probe", approvedGrants: ["gpu", "platform-data:osm-pbf"] },
    };
  }

  it("leaves no single $ in any string or key of a community snippet", () => {
    const snippet = renderServiceSnippet(everyStringFieldWith("${POSTGRES_PASSWORD}"), {
      consumesPaths: new Map([["osm-pbf", "./data/probe"]]),
    });

    // Each field is present, so an unrendered field cannot pass vacuously.
    expect(snippet.working_dir).toBe("/mnt/$${POSTGRES_PASSWORD}");
    expect(snippet.user).toBe("$${POSTGRES_PASSWORD}");
    expect(snippet.shm_size).toBe("$${POSTGRES_PASSWORD}");
    expect(snippet.ports).toEqual(["$${POSTGRES_PASSWORD}:8080:80"]);
    expect(snippet.volumes).toEqual([
      "openmapx-probe-data:/mnt/$${POSTGRES_PASSWORD}",
      "./data/probe:/mnt/$${POSTGRES_PASSWORD}:ro",
    ]);
    expect(snippet.command).toEqual(["$${POSTGRES_PASSWORD}", "--flag=$${POSTGRES_PASSWORD}"]);
    expect(snippet.entrypoint).toEqual(["$${POSTGRES_PASSWORD}"]);
    expect(snippet.environment).toEqual({
      "$${POSTGRES_PASSWORD}": "$${POSTGRES_PASSWORD}",
      PLAIN_KEY: "a-$${POSTGRES_PASSWORD}-b",
    });
    expect(snippet.healthcheck).toMatchObject({
      test: ["CMD", "sh", "-c", "$${POSTGRES_PASSWORD}"],
      interval: "$${POSTGRES_PASSWORD}",
      timeout: "$${POSTGRES_PASSWORD}",
      start_period: "$${POSTGRES_PASSWORD}",
    });
    expect(snippet.depends_on).toEqual({
      "$${POSTGRES_PASSWORD}": { condition: "service_started" },
    });
    expect(snippet.deploy?.resources?.limits?.memory).toBe("256m");
    expect(snippet.deploy?.resources?.reservations?.devices).toEqual([
      { driver: "$${POSTGRES_PASSWORD}", count: "all", capabilities: ["$${POSTGRES_PASSWORD}"] },
    ]);

    for (const value of stringLeaves(snippet)) {
      expect(value.replaceAll("$$", ""), value).not.toContain("$");
    }
  });

  it("does not double-escape $$ authored in a community value", () => {
    const snippet = renderServiceSnippet(
      communitySvc("probe", {
        container: { image: "t/probe", tag: "latest", command: ["echo", "$$X"] },
      }),
      {},
    );

    // Compose reads `$$$$X` back as the literal text `$$X`.
    expect(snippet.command).toEqual(["echo", "$$$$X"]);
  });

  it("keeps interpolation in built-in services", () => {
    const marker = "${POSTGRES_PASSWORD}";
    const snippet = renderServiceSnippet(
      svc("probe", {
        container: {
          image: "t/probe",
          tag: "latest",
          command: [marker],
          environment: { PLAIN_KEY: marker },
          workingDir: `/mnt/${marker}`,
          dependsOn: [{ service: "db", condition: "service_started" }],
        },
      } as never),
      {},
    );

    expect(snippet.command).toEqual([marker]);
    expect(snippet.environment).toEqual({ PLAIN_KEY: marker });
    expect(snippet.working_dir).toBe(`/mnt/${marker}`);
  });

  it("keeps platform service-config references for community services", () => {
    const snippet = renderServiceSnippet(
      communitySvc("probe", {
        container: {
          image: "t/probe",
          tag: "latest",
          environment: { PLAIN_KEY: "${POSTGRES_PASSWORD}" },
        },
        configSchema: {
          type: "object",
          properties: { REGION: { type: "string" }, "bad-key": { type: "string" } },
        },
      }),
      { serviceConfigEnvKeys: new Map([["probe", ["REGION", "bad-key"]]]) },
    );

    expect(snippet.environment).toEqual({
      PLAIN_KEY: "$${POSTGRES_PASSWORD}",
      REGION: "${SERVICE_PROBE_REGION:-}",
      // `SERVICE_PROBE_bad-key` is not a name Compose can interpolate.
      "bad-key": "$${SERVICE_PROBE_bad-key:-}",
    });
  });

  it("mounts every community consumes entry read-only, including one that omits readOnly", () => {
    const snippet = renderServiceSnippet(
      {
        ...communitySvc("probe", {
          consumes: [{ type: "osm-pbf", mountAt: "/custom_files" }],
        }),
        extension: { id: "probe-ext", approvedGrants: ["platform-data:osm-pbf"] },
      },
      { consumesPaths: new Map([["osm-pbf", "./data/probe"]]) },
    );

    expect(snippet.volumes).toEqual(["./data/probe:/custom_files:ro"]);
  });

  it("refuses to render platform data its installation did not approve", () => {
    const service = {
      ...communitySvc("probe", {
        consumes: [
          { type: "osm-pbf", mountAt: "/osm", required: true },
          { type: "gtfs", mountAt: "/gtfs", required: true },
        ],
      }),
      extension: { id: "probe-ext", approvedGrants: ["platform-data:osm-pbf" as const] },
    };
    const producer = svc("data-manager", {
      produces: [
        { type: "osm-pbf", sourceDir: "data/osm" },
        { type: "gtfs", sourceDir: "data/gtfs" },
      ],
    });

    expect(() => renderCompose([producer, service], { domain: "example.com" })).toThrow(
      /did not approve: platform-data:gtfs$/,
    );
  });

  it("rejects a hand-built community service that asks for a writable consumes mount or an unapproved logging driver", () => {
    expect(() =>
      renderServiceSnippet(
        communitySvc("probe", {
          consumes: [{ type: "osm-pbf", mountAt: "/custom_files", readOnly: false }],
        }),
        { consumesPaths: new Map([["osm-pbf", "./data/probe"]]) },
      ),
    ).toThrow(/failed sandbox validation.*consumes/);
    expect(() =>
      renderServiceSnippet(
        communitySvc("probe", {
          container: { image: "t/probe", tag: "latest", logging: { driver: "syslog" } },
        }),
        {},
      ),
    ).toThrow(/did not approve: logging/);
  });

  it("keeps logging and writable consumes mounts for built-in services", () => {
    const snippet = renderServiceSnippet(
      svc("probe", {
        container: { image: "t/probe", tag: "latest", logging: { driver: "local" } },
        consumes: [{ type: "osm-pbf", mountAt: "/custom_files", readOnly: false }],
      }),
      { consumesPaths: new Map([["osm-pbf", "./data/probe"]]) },
    );

    expect(snippet.logging).toEqual({ driver: "local" });
    expect(snippet.volumes).toEqual(["./data/probe:/custom_files"]);
  });

  it("brackets an IPv6 community bind address in the published port", () => {
    const snippet = renderServiceSnippet(
      communitySvc("probe", {
        exposure: { hostPorts: [{ container: 80, host: 8080, bindAddress: "::1" }] },
      }),
      {},
    );

    expect(snippet.ports).toEqual(["[::1]:8080:80"]);
  });
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation under test

  it("routes a custom host by itself or with an explicit path and reuses it for additional routes", () => {
    const service = svc("timeline", {
      container: { image: "t/timeline", tag: "latest", expose: [3000] },
      exposure: {
        proxy: {
          enabled: true,
          host: { default: "timeline.{domain}", configKey: "APPLICATION_HOSTS" },
          pathPrefix: "/app",
          additionalRoutes: [{ path: "/health" }],
        },
      } as never,
    });
    const labels = renderServiceSnippet(service, {
      domain: "Example.COM",
      resolvedServiceConfigs: new Map([
        ["timeline", { APPLICATION_HOSTS: "Timeline.Operator.EXAMPLE." }],
      ]),
    }).labels as Record<string, string>;

    expect(labels["traefik.http.routers.openmapx-timeline.rule"]).toBe(
      "Host(`timeline.operator.example`) && PathPrefix(`/app`)",
    );
    expect(labels["traefik.http.routers.openmapx-timeline-r1.rule"]).toBe(
      "Host(`timeline.operator.example`) && Path(`/health`)",
    );

    const hostOnly = renderServiceSnippet(
      svc("timeline", {
        exposure: { proxy: { enabled: true, host: { default: "timeline.{domain}" } } } as never,
      }),
      { domain: "example.com" },
    ).labels as Record<string, string>;
    expect(hostOnly["traefik.http.routers.openmapx-timeline.rule"]).toBe(
      "Host(`timeline.example.com`)",
    );
  });

  it("rejects unsafe resolved custom host values before emitting Traefik labels", () => {
    const service = svc("timeline", {
      exposure: {
        proxy: {
          enabled: true,
          host: { default: "timeline.example.com", configKey: "APPLICATION_HOSTS" },
        },
      } as never,
    });
    expect(() =>
      renderServiceSnippet(service, {
        resolvedServiceConfigs: new Map([
          ["timeline", { APPLICATION_HOSTS: "evil`) || PathPrefix(`/" }],
        ]),
      }),
    ).toThrow(/Invalid proxy hostname/);
  });

  it("refuses a proxy host whose config key is only an env reference, not its default", () => {
    // The renderer writes `${SERVICE_TIMELINE_APPLICATION_HOSTS:-}` into the
    // container env; Traefik would route the default host instead.
    const service = svc("timeline", {
      configSchema: { properties: { APPLICATION_HOSTS: { type: "string" } } },
      exposure: {
        proxy: {
          enabled: true,
          host: { default: "timeline.{domain}", configKey: "APPLICATION_HOSTS" },
        },
      },
    } as never);
    const ctx = {
      domain: "example.com",
      serviceConfigEnvKeys: new Map([["timeline", ["APPLICATION_HOSTS"]]]),
    };
    expect(() => resolveProxyHost(service.manifest, ctx)).toThrow(/APPLICATION_HOSTS/);
    expect(() => renderServiceSnippet(service, ctx)).toThrow(/APPLICATION_HOSTS/);
  });

  it("renders the default path-based proxy rule when no custom host is declared", () => {
    const service = svc("alpha", { exposure: { proxy: { enabled: true } } });
    expect(resolveProxyHost(service.manifest, { domain: "example.com" })).toBeUndefined();
    expect(
      renderServiceSnippet(service, { domain: "example.com" }).labels?.[
        "traefik.http.routers.openmapx-alpha.rule"
      ],
    ).toBe("Host(`example.com`) && PathPrefix(`/alpha`)");
  });

  it("forwards the complete MOTIS pipeline environment contract", () => {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), "services/data-manager/service.json"), "utf-8"),
    ) as LoadedService["manifest"];
    const environment = renderServiceSnippet(
      { ...svc("data-manager"), manifest: { ...manifest, bindMounts: [] } },
      {},
    ).environment;
    for (const key of [
      "TRANSITOUS_API_KEYS_PATH",
      "TRANSITOUS_FEEDS_OVERLAY_PATH",
      "MOTIS_ELEVATORS_URL",
      "MOTIS_ELEVATORS_AUTH",
      "MOTIS_OSR_FOOTPATH",
      "MOTIS_TILES",
      "MOTIS_INCREMENTAL_RT_UPDATE",
      "MOTIS_IMPORT_TIMEOUT_MS",
      "MOTIS_HEALTH_BBOX_MIN_LAT",
      "MOTIS_HEALTH_BBOX_MIN_LNG",
      "MOTIS_HEALTH_BBOX_MAX_LAT",
      "MOTIS_HEALTH_BBOX_MAX_LNG",
      "MOTIS_HEALTH_PLAN_FROM_LAT",
      "MOTIS_HEALTH_PLAN_FROM_LNG",
      "MOTIS_HEALTH_PLAN_TO_LAT",
      "MOTIS_HEALTH_PLAN_TO_LNG",
    ]) {
      expect(environment?.[key]).toBe(`\${${key}:-}`);
    }
  });
  it("renders image:tag, expose, restart, network", () => {
    const snippet = renderServiceSnippet(
      svc("alpha", {
        container: {
          image: "t/alpha",
          tag: "1.2.3",
          expose: [80, 81],
          restart: "unless-stopped",
          memory: "512m",
        },
      }),
      {},
    );
    expect(snippet.image).toBe("t/alpha:1.2.3");
    expect(snippet.expose).toEqual(["80", "81"]);
    expect(snippet.restart).toBe("unless-stopped");
    expect(snippet.networks).toEqual(onNetworks("alpha", ["openmapx"]));
    expect(snippet.deploy?.resources?.limits?.memory).toBe("512m");
  });

  it("isolates each community service on one deterministic private network", () => {
    const { composeYaml } = renderCompose(
      [svc("redis"), communitySvc("weather-feed"), communitySvc("bike-share")],
      {},
    );
    const doc = parseYaml(composeYaml) as {
      services: Record<string, { networks: Record<string, unknown> }>;
      networks: Record<string, unknown>;
    };

    expect(doc.services.redis?.networks).toEqual(onNetworks("redis", ["openmapx"]));
    expect(doc.services["weather-feed"]?.networks).toEqual(
      onNetworks("weather-feed", ["openmapx-community-weather-feed"]),
    );
    expect(doc.services["bike-share"]?.networks).toEqual(
      onNetworks("bike-share", ["openmapx-community-bike-share"]),
    );
    expect(doc.networks).toHaveProperty("openmapx-community-weather-feed");
    expect(doc.networks).toHaveProperty("openmapx-community-bike-share");
    expect(doc.services["weather-feed"]?.networks).not.toHaveProperty("openmapx");
    expect(doc.services["bike-share"]?.networks).not.toHaveProperty("openmapx");
  });

  it("keeps a private bundle off openmapx and bridges only its declared peers", () => {
    const bundle = { platformNetwork: false, privateNetworks: ["bundle"] };
    const { composeYaml } = renderCompose(
      [
        svc("bundle-web", {
          platformNetwork: false,
          privateNetworks: ["bundle", "bundle-ingress"],
        }),
        svc("bundle-worker", bundle),
        svc("bundle-db", {
          ...bundle,
          container: { image: "t/db", tag: "1", networkAliases: ["db"] },
        }),
        svc("gateway", { privateNetworks: ["bundle-ingress"] }),
        svc("redis"),
      ],
      {},
    );
    const doc = parseYaml(composeYaml) as {
      services: Record<string, { networks: unknown }>;
      networks: Record<string, { enable_ipv6?: boolean; ipam?: { config: { subnet: string }[] } }>;
    };

    expect(doc.services["bundle-web"]?.networks).toEqual(
      onNetworks("bundle-web", ["openmapx-private-bundle", "openmapx-private-bundle-ingress"]),
    );
    expect(doc.services["bundle-worker"]?.networks).toEqual(
      onNetworks("bundle-worker", ["openmapx-private-bundle"]),
    );
    expect(doc.services["bundle-db"]?.networks).toEqual(
      onNetworks("bundle-db", ["openmapx-private-bundle"], { "openmapx-private-bundle": ["db"] }),
    );
    expect(doc.services.gateway?.networks).toEqual(
      onNetworks("gateway", ["openmapx", "openmapx-private-bundle-ingress"]),
    );
    expect(doc.services.redis?.networks).toEqual(onNetworks("redis", ["openmapx"]));
    const bundleNet = doc.networks["openmapx-private-bundle"];
    const ingressNet = doc.networks["openmapx-private-bundle-ingress"];
    expect(bundleNet?.enable_ipv6).toBe(true);
    expect(bundleNet?.ipam?.config[0]?.subnet).toMatch(/^fd4d:5058:0:[0-9a-f]{1,4}::\/64$/);
    expect(bundleNet?.ipam?.config[0]?.subnet).not.toBe(ingressNet?.ipam?.config[0]?.subnet);
  });

  it("joins a bridge to a private network only while another enabled member declares it", () => {
    const gateway = svc("gateway", { privateNetworks: ["bundle-ingress"] });
    const disabledWeb = {
      ...svc("bundle-web", { platformNetwork: false, privateNetworks: ["bundle-ingress"] }),
      enabled: false,
    };
    const doc = parseYaml(renderCompose([gateway, disabledWeb], {}).composeYaml) as {
      services: Record<string, { networks: unknown }>;
      networks: Record<string, unknown>;
    };

    expect(doc.services.gateway?.networks).toEqual(onNetworks("gateway", ["openmapx"]));
    expect(doc.networks).not.toHaveProperty("openmapx-private-bundle-ingress");
  });

  it("rejects private networks on a community service and a bundle member without one", () => {
    expect(() =>
      renderServiceSnippet(communitySvc("community-bundle", { privateNetworks: ["bundle"] }), {}),
    ).toThrow(/private_network_forbidden/);
    expect(() => renderServiceSnippet(svc("orphan", { platformNetwork: false }), {})).toThrow(
      /requires at least one privateNetworks/,
    );
  });

  it("fails closed when different community ids normalize to the same network", () => {
    expect(() =>
      renderCompose([communitySvc("weather.feed"), communitySvc("weather-feed")], {}),
    ).toThrow(/network.*collision/i);
  });

  it("renders an immutable image digest while retaining the human-readable tag", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const snippet = renderServiceSnippet(
      svc("alpha", {
        container: { image: "t/alpha", tag: "1.2.3", digest },
      }),
      {},
    );

    expect(snippet.image).toBe(`t/alpha:1.2.3@${digest}`);
  });

  it("names every container after its network alias", () => {
    expect(renderServiceSnippet(svc("alpha"), {}).container_name).toBe("openmapx-alpha");
    expect(renderServiceSnippet(svc("motis-staging"), {}).container_name).toBe(
      serviceContainerName("motis-staging"),
    );
    expect(serviceContainerName("motis-staging")).toBe(serviceNetworkAlias("motis-staging"));
  });

  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation under test
  it("renders host port mapping when exposure.hostPorts is set", () => {
    const snippet = renderServiceSnippet(
      svc("alpha", {
        exposure: {
          hostPorts: [{ container: 80, host: 8080, protocol: "tcp", bindAddress: "127.0.0.1" }],
        },
      }),
      {},
    );
    expect(snippet.ports).toEqual(["127.0.0.1:${ALPHA_HOST_PORT:-8080}:80/tcp"]);
  });

  it("names one host-port variable per published container port", () => {
    const single = svc("data-manager", {
      exposure: { hostPorts: [{ container: 4000, host: 4000 }] },
    }).manifest;
    const multi = svc("traefik", {
      exposure: {
        hostPorts: [
          { container: 80, host: 80 },
          { container: 443, host: 443 },
          { container: 443, host: 443, protocol: "udp" },
        ],
      },
    }).manifest;

    expect(hostPortVariable(single, 4000)).toBe("DATA_MANAGER_HOST_PORT");
    expect(hostPortVariable(multi, 443)).toBe("TRAEFIK_HOST_PORT_443");
    expect(hostPortVariable(multi, 8080)).toBeUndefined();
  });

  it("defaults community host ports to loopback", () => {
    const snippet = renderServiceSnippet(
      communitySvc("community-port", {
        exposure: { hostPorts: [{ container: 80, host: 8080 }] },
      }),
      {},
    );

    expect(snippet.ports).toEqual(["127.0.0.1:8080:80"]);
  });

  it("preserves an explicit community host-port bind address", () => {
    const snippet = renderServiceSnippet(
      communitySvc("community-port", {
        exposure: {
          hostPorts: [{ container: 80, host: 8080, bindAddress: "0.0.0.0" }],
        },
      }),
      {},
    );

    expect(snippet.ports).toEqual(["0.0.0.0:8080:80"]);
  });

  it("renders a UDP host port mapping (HTTP/3 / QUIC)", () => {
    const snippet = renderServiceSnippet(
      svc("alpha", {
        exposure: {
          hostPorts: [
            { container: 443, host: 443 },
            { container: 443, host: 443, protocol: "udp" },
          ],
        },
      }),
      {},
    );
    expect(snippet.ports).toEqual([
      "${ALPHA_HOST_PORT:-443}:443",
      "${ALPHA_HOST_PORT:-443}:443/udp",
    ]);
  });

  it("renders Traefik labels when exposure.proxy.enabled", () => {
    const snippet = renderServiceSnippet(
      svc("alpha", {
        exposure: { proxy: { enabled: true, pathPrefix: "/alpha", stripPrefix: true } },
        container: { image: "t/alpha", tag: "latest", expose: [3000] },
      }),
      { domain: "example.com" },
    );
    const labels = snippet.labels as Record<string, string>;
    expect(labels["traefik.enable"]).toBe("true");
    expect(labels["traefik.http.routers.openmapx-alpha.rule"]).toContain("PathPrefix(`/alpha`)");
    expect(labels["traefik.http.routers.openmapx-alpha.entrypoints"]).toBe(
      "${OPENMAPX_PROXY_ENTRYPOINT:-websecure}",
    );
    expect(labels["traefik.http.routers.openmapx-alpha.tls.certresolver"]).toBe(
      "${OPENMAPX_PROXY_CERT_RESOLVER:-letsencrypt}",
    );
    expect(labels["traefik.http.middlewares.openmapx-alpha-strip.stripprefix.prefixes"]).toBe(
      "/alpha",
    );
    expect(labels["traefik.http.services.openmapx-alpha.loadbalancer.server.port"]).toBe("3000");
    expect(labels["traefik.docker.network"]).toBeUndefined();
  });

  it("namespaces the label router, service and middleware names for a shared Traefik", () => {
    const labels = renderServiceSnippet(
      svc("api", {
        container: { image: "t/api", tag: "latest", expose: [3001] },
        exposure: {
          proxy: {
            enabled: true,
            pathPrefix: "/api",
            stripPrefix: true,
            middleware: ["sw-no-cache@file"],
            additionalRoutes: [{ path: "/health", middleware: ["internal-only@file"] }],
          },
        },
      }),
      { domain: "example.com", externalProxyNetwork: "proxy" },
    ).labels as Record<string, string>;

    expect(labels).toEqual({
      "traefik.enable": "true",
      "traefik.docker.network": "proxy",
      "traefik.http.routers.openmapx-api.rule": "Host(`example.com`) && PathPrefix(`/api`)",
      "traefik.http.routers.openmapx-api.entrypoints": "${OPENMAPX_PROXY_ENTRYPOINT:-websecure}",
      "traefik.http.routers.openmapx-api.tls.certresolver":
        "${OPENMAPX_PROXY_CERT_RESOLVER:-letsencrypt}",
      "traefik.http.routers.openmapx-api.middlewares": "openmapx-api-strip,sw-no-cache@file",
      "traefik.http.middlewares.openmapx-api-strip.stripprefix.prefixes": "/api",
      "traefik.http.services.openmapx-api.loadbalancer.server.port": "3001",
      "traefik.http.routers.openmapx-api-r1.rule": "Host(`example.com`) && Path(`/health`)",
      "traefik.http.routers.openmapx-api-r1.entrypoints": "${OPENMAPX_PROXY_ENTRYPOINT:-websecure}",
      "traefik.http.routers.openmapx-api-r1.tls.certresolver":
        "${OPENMAPX_PROXY_CERT_RESOLVER:-letsencrypt}",
      "traefik.http.routers.openmapx-api-r1.service": "openmapx-api",
      "traefik.http.routers.openmapx-api-r1.middlewares": "internal-only@file",
    });
  });

  it("points a route at the service's own middleware under its namespaced name", () => {
    const martin = JSON.parse(
      readFileSync(join(process.cwd(), "services/martin/service.json"), "utf-8"),
    ) as LoadedService["manifest"];
    const labels = renderServiceSnippet(
      svc("martin", {
        container: { image: "t/martin", tag: "latest", expose: [3000] },
        exposure: martin.exposure,
      }),
      { domain: "example.com", externalProxyNetwork: "proxy" },
    ).labels as Record<string, string>;

    expect(labels).toEqual({
      "traefik.enable": "true",
      "traefik.docker.network": "proxy",
      "traefik.http.routers.openmapx-martin.rule": "Host(`example.com`) && PathPrefix(`/martin`)",
      "traefik.http.routers.openmapx-martin.entrypoints": "${OPENMAPX_PROXY_ENTRYPOINT:-websecure}",
      "traefik.http.routers.openmapx-martin.tls.certresolver":
        "${OPENMAPX_PROXY_CERT_RESOLVER:-letsencrypt}",
      "traefik.http.routers.openmapx-martin.middlewares": "openmapx-martin-strip,tiles-cache@file",
      "traefik.http.middlewares.openmapx-martin-strip.stripprefix.prefixes": "/martin",
      "traefik.http.services.openmapx-martin.loadbalancer.server.port": "3000",
      "traefik.http.routers.openmapx-martin-r1.rule":
        "Host(`example.com`) && PathPrefix(`/martin/segment_flow`)",
      "traefik.http.routers.openmapx-martin-r1.entrypoints":
        "${OPENMAPX_PROXY_ENTRYPOINT:-websecure}",
      "traefik.http.routers.openmapx-martin-r1.tls.certresolver":
        "${OPENMAPX_PROXY_CERT_RESOLVER:-letsencrypt}",
      "traefik.http.routers.openmapx-martin-r1.service": "openmapx-martin",
      "traefik.http.routers.openmapx-martin-r1.middlewares":
        "openmapx-martin-strip,tiles-cache-live@file",
    });
  });
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation under test

  it("joins routed first-party services to an operator-run proxy network", () => {
    const routed = svc("alpha", {
      exposure: { proxy: { enabled: true, pathPrefix: "/alpha" } },
      container: { image: "t/alpha", tag: "latest", expose: [3000], networkAliases: ["a"] },
    });
    const internal = svc("beta");

    const result = renderCompose([routed, internal], {
      domain: "example.com",
      externalProxyNetwork: "proxy",
    });
    const doc = parseYaml(result.composeYaml) as {
      services: Record<string, { networks: unknown; labels?: Record<string, string> }>;
      networks: Record<string, unknown>;
    };

    // The project-unique name and declared aliases stay off the shared network,
    // where another project's containers resolve names too.
    expect(doc.services.alpha?.networks).toEqual({
      openmapx: { aliases: ["openmapx-alpha", "a"] },
      "openmapx-proxy": {},
    });
    expect(doc.services.alpha?.labels?.["traefik.docker.network"]).toBe("proxy");
    expect(doc.services.beta?.networks).toEqual(onNetworks("beta", ["openmapx"]));
    expect(doc.networks["openmapx-proxy"]).toEqual({ name: "proxy", external: true });
  });

  it("keeps the bundled proxy layout when no external network is configured", () => {
    const routed = svc("alpha", { exposure: { proxy: { enabled: true, pathPrefix: "/alpha" } } });

    const result = renderCompose([routed], { domain: "example.com", externalProxyNetwork: null });
    const doc = parseYaml(result.composeYaml) as {
      services: Record<string, { networks: unknown }>;
      networks: Record<string, unknown>;
    };

    expect(doc.services.alpha?.networks).toEqual(onNetworks("alpha", ["openmapx"]));
    expect(doc.networks["openmapx-proxy"]).toBeUndefined();
  });

  it("overlays resolvedServiceConfigs on top of the manifest environment", () => {
    const snippet = renderServiceSnippet(
      svc("alpha", {
        container: {
          image: "t/alpha",
          tag: "latest",
          environment: { LOG_LEVEL: "info", MEMORY: "1g" },
        },
      }),
      {
        resolvedServiceConfigs: new Map([["alpha", { MEMORY: "4g", EXTRA: "from-admin" }]]),
      },
    );
    // MEMORY overridden, LOG_LEVEL preserved, EXTRA added.
    expect(snippet.environment).toEqual({
      LOG_LEVEL: "info",
      MEMORY: "4g",
      EXTRA: "from-admin",
    });
  });

  it("coerces non-string resolved config values to strings for compose env", () => {
    const snippet = renderServiceSnippet(svc("alpha"), {
      resolvedServiceConfigs: new Map([["alpha", { WORKERS: 4, DEBUG: true }]]),
    });
    expect(snippet.environment).toEqual({ WORKERS: "4", DEBUG: "true" });
  });

  it("skips null/undefined resolved values so partial maps don't blank manifest env", () => {
    const snippet = renderServiceSnippet(
      svc("alpha", {
        container: { image: "t/alpha", tag: "latest", environment: { KEEP: "me" } },
      }),
      {
        resolvedServiceConfigs: new Map([
          ["alpha", { KEEP: undefined as unknown as string, OTHER: null as unknown as string }],
        ]),
      },
    );
    expect(snippet.environment).toEqual({ KEEP: "me" });
  });

  it("renders volumes (named) and bind mounts for consumes/config", () => {
    const snippet = renderServiceSnippet(
      svc("alpha", {
        volumes: [{ name: "openmapx-alpha-data", mountAt: "/data" }],
        consumes: [{ type: "osm-pbf", mountAt: "/custom_files", required: true }],
      }),
      {
        consumesPaths: new Map([["osm-pbf", "./data/alpha"]]),
      },
    );
    expect(snippet.volumes).toEqual(
      expect.arrayContaining(["openmapx-alpha-data:/data", "./data/alpha:/custom_files"]),
    );
  });

  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: strings are literal compose-substitution syntax, not JS template placeholders
  it("passes through ${VAR}-prefixed bindMount sources verbatim for compose substitution", () => {
    // A service opts into a host-path-agreeing bind mount (docker-outside-of-
    // docker admin control) by pointing both sides at the same operator-set
    // env var. The renderer must not try to resolve `${OPENMAPX_HOST_DIR}`
    // relative to the service directory.
    const snippet = renderServiceSnippet(
      svc("api", {
        bindMounts: [
          {
            source: "${OPENMAPX_HOST_DIR:-/tmp/openmapx-host-not-configured}",
            target: "${OPENMAPX_HOST_DIR:-/tmp/openmapx-host-not-configured}",
            readOnly: false,
          },
        ],
      }),
      { composeOutDir: "/repo/infra/docker" },
    );
    expect(snippet.volumes).toEqual([
      "${OPENMAPX_HOST_DIR:-/tmp/openmapx-host-not-configured}:${OPENMAPX_HOST_DIR:-/tmp/openmapx-host-not-configured}",
    ]);
  });
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: strings are literal compose-substitution syntax, not JS template placeholders

  it("rejects Docker control mounts", () => {
    for (const source of ["@docker-socket", "/run/docker.sock", "/home/node/.docker"]) {
      expect(() =>
        renderServiceSnippet(svc("worker", { bindMounts: [{ source, target: "/private" }] }), {}),
      ).toThrow("Services cannot mount");
    }
  });

  it("does not add group_add for services that don't mount the docker socket", () => {
    const snippet = renderServiceSnippet(
      svc("plain", { bindMounts: [{ source: "config/x.json", target: "/etc/x.json" }] }),
      {},
    );
    expect(snippet.group_add).toBeUndefined();
  });

  it("renders a relative-path bindMount as compose-relative when composeOutDir provided", () => {
    const snippet = renderServiceSnippet(
      svc("traefik", {
        bindMounts: [{ source: "config/traefik.yml", target: "/etc/traefik/traefik.yml" }],
      }),
      { composeOutDir: "/repo/infra/docker" },
    );
    // service directory is /repo/services/traefik
    // relative from /repo/infra/docker to /repo/services/traefik/config/traefik.yml
    expect(snippet.volumes).toEqual([
      "../../services/traefik/config/traefik.yml:/etc/traefik/traefik.yml:ro",
    ]);
  });

  it("honors readOnly: false for bindMounts (writable)", () => {
    const snippet = renderServiceSnippet(
      svc("svc", {
        bindMounts: [{ source: "config/data", target: "/var/data", readOnly: false }],
      }),
      { composeOutDir: "/repo/infra/docker" },
    );
    expect(snippet.volumes?.[0]).not.toMatch(/:ro$/);
    expect(snippet.volumes?.[0]).toMatch(/:\/var\/data$/);
  });

  it("emits absolute bindMount source when composeOutDir is not provided", () => {
    const snippet = renderServiceSnippet(
      svc("svc", {
        bindMounts: [{ source: "config/file.json", target: "/etc/file.json" }],
      }),
      {},
    );
    expect(snippet.volumes).toEqual(["/repo/services/svc/config/file.json:/etc/file.json:ro"]);
  });

  it("keeps @infra authority rooted at infra when compose output lives in an atomic generation", () => {
    const snippet = renderServiceSnippet(
      svc("data-manager", {
        bindMounts: [{ source: "@infra:data/osm", target: "/data/osm", readOnly: false }],
      }),
      {
        composeOutDir: `/repo/infra/docker/${CURRENT_CONFIGURATION}`,
        infraDir: "/repo/infra/docker",
      },
    );
    expect(snippet.volumes).toEqual(["../../../../data/osm:/data/osm"]);
  });

  it("reads env files from the infra root, wherever the compose file lives", () => {
    const service = svc("api", {
      container: { image: "t/api", tag: "latest", expose: [80], envFile: [".env"] },
    });
    expect(
      renderServiceSnippet(service, {
        composeOutDir: `/repo/infra/docker/${CURRENT_CONFIGURATION}`,
        infraDir: "/repo/infra/docker",
      }).env_file,
    ).toEqual(["../../../../.env"]);
    expect(renderServiceSnippet(service, { composeOutDir: "/repo/infra/docker" }).env_file).toEqual(
      [".env"],
    );
  });

  describe("optional bindMounts", () => {
    it("emits an optional bindMount when its host source exists", () => {
      const warnings: string[] = [];
      const snippet = renderServiceSnippet(
        svc("data-manager", {
          bindMounts: [
            {
              source: "@infra:secrets/transitous-feed-proxy.age",
              target: "/secrets/transitous-feed-proxy.age",
              readOnly: true,
              optional: true,
            },
          ],
        }),
        {
          composeOutDir: "/repo/infra/docker",
          existsSync: (p) => p === "/repo/infra/docker/secrets/transitous-feed-proxy.age",
          warnings,
        },
      );
      expect(snippet.volumes).toEqual([
        "./secrets/transitous-feed-proxy.age:/secrets/transitous-feed-proxy.age:ro",
      ]);
      expect(warnings).toEqual([]);
    });

    it("skips an optional bindMount and emits an advisory when its host source is missing", () => {
      const warnings: string[] = [];
      const snippet = renderServiceSnippet(
        svc("data-manager", {
          bindMounts: [
            {
              source: "@infra:secrets/transitous-feed-proxy.age",
              target: "/secrets/transitous-feed-proxy.age",
              readOnly: true,
              optional: true,
            },
          ],
        }),
        {
          composeOutDir: "/repo/infra/docker",
          existsSync: () => false,
          warnings,
        },
      );
      // The optional mount was skipped → no volumes for this service.
      expect(snippet.volumes).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("skipping optional bind-mount");
      expect(warnings[0]).toContain("@infra:secrets/transitous-feed-proxy.age");
      expect(warnings[0]).toContain("/repo/infra/docker/secrets/transitous-feed-proxy.age");
    });

    it("still emits a non-optional mount whose checkout source is missing, with an advisory", () => {
      const warnings: string[] = [];
      const snippet = renderServiceSnippet(
        svc("svc", {
          bindMounts: [
            {
              source: "config/missing.json",
              target: "/etc/missing.json",
            },
          ],
        }),
        {
          composeOutDir: "/repo/infra/docker",
          existsSync: () => false,
          warnings,
        },
      );
      // No `optional` flag → emit the mount unchanged, and say the checkout
      // lacks the file the release's manifest mounts.
      expect(snippet.volumes).toEqual([
        "../../services/svc/config/missing.json:/etc/missing.json:ro",
      ]);
      expect(warnings).toEqual([
        'service "svc": bind-mount source config/missing.json is not present at /repo/services/svc/config/missing.json; update the checkout to the selected release',
      ]);
    });

    it("does not report missing sources outside the checkout's service directories", () => {
      const warnings: string[] = [];
      renderServiceSnippet(
        svc("svc", {
          bindMounts: [
            { source: "@infra:data/svc", target: "/data", readOnly: false },
            { source: "/etc/localtime", target: "/etc/localtime" },
            // biome-ignore lint/suspicious/noTemplateCurlyInString: literal docker-compose variable interpolation
            { source: "${HOST_DIR}/custom", target: "/custom" },
          ],
        }),
        { composeOutDir: "/repo/infra/docker", existsSync: () => false, warnings },
      );
      expect(warnings).toEqual([]);
    });
  });
});

describe("renderCompose", () => {
  it("produces valid YAML containing services, networks, and volumes sections", () => {
    const services = [
      svc("alpha", { volumes: [{ name: "openmapx-alpha-data", mountAt: "/d" }] }),
      svc("beta"),
    ];
    const result = renderCompose(services, { domain: "example.com" });
    const parsed = parseYaml(result.composeYaml) as Record<string, unknown>;

    expect(parsed.services).toBeDefined();
    expect((parsed.services as Record<string, unknown>).alpha).toBeDefined();
    expect((parsed.services as Record<string, unknown>).beta).toBeDefined();
    expect(parsed.networks).toEqual({
      openmapx: {
        driver: "bridge",
        enable_ipv6: true,
        ipam: { config: [{ subnet: "fd4d:5058::/64" }] },
      },
    });
    expect(parsed.volumes).toEqual({ "openmapx-alpha-data": null });
    expect(result.warnings).toBeUndefined();
  });

  it("forwards resolvedServiceConfigs into each service's rendered environment", () => {
    const services = [
      svc("alpha", {
        container: {
          image: "t/alpha",
          tag: "latest",
          environment: { LOG_LEVEL: "info" },
        },
      }),
      svc("beta"),
    ];
    const result = renderCompose(services, {
      domain: "example.com",
      resolvedServiceConfigs: new Map([
        ["alpha", { LOG_LEVEL: "debug", NEW_KEY: "x" }],
        ["beta", { SOMETHING: "y" }],
      ]),
    });
    const parsed = parseYaml(result.composeYaml) as Record<string, { environment?: unknown }>;
    const composeServices = parsed.services as Record<string, { environment?: unknown }>;
    expect(composeServices.alpha?.environment).toEqual({ LOG_LEVEL: "debug", NEW_KEY: "x" });
    expect(composeServices.beta?.environment).toEqual({ SOMETHING: "y" });
  });

  it("orders producers before consumers and emits the matching default-instance hardlink and mount", () => {
    const services = [
      svc("valhalla", {
        consumes: [{ type: "osm-data", mountAt: "/custom_files", required: true }],
      }),
      svc("data-manager", {
        provides: ["osm-data"],
        produces: [{ type: "osm-data", sourceDir: "data/osm" }],
      }),
    ];
    const result = renderCompose(services, { domain: "example.com" });
    expect(result.hardlinkPlan).toEqual([
      {
        source: "data/osm",
        target: "data/valhalla/osm-data",
        consumerService: "valhalla",
        dataType: "osm-data",
      },
    ]);
    const doc = parseYaml(result.composeYaml) as {
      services: Record<string, { volumes: string[] }>;
    };
    const ids = Object.keys(doc.services);
    expect(ids.indexOf("data-manager")).toBeLessThan(ids.indexOf("valhalla"));
    expect(doc.services.valhalla?.volumes).toContain("./data/valhalla/osm-data:/custom_files");
  });

  it("records each consumer's hardlink target for render to create, built-in and community", () => {
    const services = [
      svc("valhalla", {
        consumes: [{ type: "osm-data", mountAt: "/custom_files", required: true }],
      }),
      {
        ...communitySvc("probe", {
          consumes: [{ type: "osm-data", mountAt: "/custom_files" }],
        }),
        extension: { id: "probe-ext", approvedGrants: ["platform-data:osm-data" as const] },
      },
      svc("data-manager", {
        provides: ["osm-data"],
        produces: [{ type: "osm-data", sourceDir: "data/osm" }],
      }),
      // Not mounted without a producer, so not created either.
      svc("orphan", {
        consumes: [{ type: "missing-data", mountAt: "/data", required: false }],
      }),
    ];
    const result = renderCompose(services, {
      domain: "example.com",
      infraDir: "/repo/infra/docker",
      composeOutDir: `/repo/infra/docker/${CURRENT_CONFIGURATION}`,
    });
    expect(result.writableBindDirs).toEqual(
      expect.arrayContaining([
        "/repo/infra/docker/data/valhalla/osm-data",
        "/repo/infra/docker/data/probe/osm-data",
      ]),
    );
    expect(result.writableBindDirs?.some((dir) => dir.includes("orphan"))).toBe(false);
    // The producer's own source is not a consumer target.
    expect(result.writableBindDirs).not.toContain("/repo/infra/docker/data/osm");
  });

  it("passes consumes targetFilename through to the hardlink plan", () => {
    const services = [
      svc("data-manager", {
        produces: [{ type: "osm-pbf", sourceDir: "data/osm" }],
      }),
      svc("nominatim", {
        consumes: [
          {
            type: "osm-pbf",
            mountAt: "/nominatim/data",
            targetFilename: "data.osm.pbf",
            required: true,
          },
        ],
      }),
    ];
    const result = renderCompose(services, { domain: "example.com" });
    expect(result.hardlinkPlan).toEqual([
      {
        source: "data/osm",
        target: "data/nominatim/osm-pbf",
        consumerService: "nominatim",
        dataType: "osm-pbf",
        targetFilename: "data.osm.pbf",
      },
    ]);
    expect(result.composeYaml).toContain("./data/nominatim/osm-pbf:/nominatim/data");
  });

  it("nests host paths by consumed type when a service consumes multiple types", () => {
    const services = [
      svc("dm", {
        provides: ["osm-data", "gtfs-data"],
        produces: [
          { type: "osm-data", sourceDir: "data/osm" },
          { type: "gtfs-data", sourceDir: "data/gtfs" },
        ],
      }),
      svc("motis", {
        consumes: [
          { type: "osm-data", mountAt: "/motis-data/osm", required: true },
          { type: "gtfs-data", mountAt: "/motis-data/gtfs", required: true },
        ],
      }),
    ];
    const result = renderCompose(services, { domain: "example.com" });
    // Hardlink plan: distinct host targets per consumed type.
    expect(result.hardlinkPlan).toEqual([
      {
        source: "data/osm",
        target: "data/motis/osm-data",
        consumerService: "motis",
        dataType: "osm-data",
      },
      {
        source: "data/gtfs",
        target: "data/motis/gtfs-data",
        consumerService: "motis",
        dataType: "gtfs-data",
      },
    ]);
    // Compose volumes: distinct mount sources.
    expect(result.composeYaml).toContain("./data/motis/osm-data:/motis-data/osm");
    expect(result.composeYaml).toContain("./data/motis/gtfs-data:/motis-data/gtfs");
  });

  it("emits one Traefik router per additionalRoutes entry, all bound to the same backend", () => {
    const list = [
      svc("api", {
        container: { image: "ghcr.io/x/api", tag: "latest", expose: [3001] },
        exposure: {
          proxy: {
            enabled: true,
            pathPrefix: "/api",
            additionalRoutes: [{ path: "/health" }],
          },
        },
      }),
    ];
    const result = renderCompose(list, { domain: "example.com" });
    expect(result.composeYaml).toContain("traefik.http.routers.openmapx-api.rule");
    expect(result.composeYaml).toContain("traefik.http.routers.openmapx-api-r1.rule");
    expect(result.composeYaml).toContain("Path(`/health`)");
    // Secondary router routes to the SAME backend service.
    expect(result.composeYaml).toContain(
      "traefik.http.routers.openmapx-api-r1.service: openmapx-api",
    );
  });

  it("resolves @service:<slug>:<path> bindMounts against the named service's directory", () => {
    const pelias = svc("pelias", {});
    const placeholder = svc("pelias-placeholder", {
      bindMounts: [{ source: "@service:pelias:config/pelias.json", target: "/code/pelias.json" }],
    });
    const result = renderCompose([pelias, placeholder], {
      domain: "example.com",
      composeOutDir: "/repo/infra/docker",
    });
    expect(result.composeYaml).toContain(
      "../../services/pelias/config/pelias.json:/code/pelias.json:ro",
    );
  });

  it("rejects @service:<slug>:<path> when the target service is unknown at render time", () => {
    const orphan = svc("placeholder", {
      bindMounts: [{ source: "@service:nonexistent:config/x.json", target: "/code/x.json" }],
    });
    expect(() => renderCompose([orphan], { domain: "example.com" })).toThrow(/not found/);
  });

  it("can resolve @service:<slug>:<path> against installed services outside the rendered subset", () => {
    const pelias = svc("pelias", {});
    const placeholder = svc("pelias-placeholder", {
      bindMounts: [{ source: "@service:pelias:config/pelias.json", target: "/code/pelias.json" }],
    });
    const result = renderCompose([placeholder], {
      domain: "example.com",
      composeOutDir: "/repo/infra/docker",
      allServices: [pelias, placeholder],
    });
    expect(result.composeYaml).toContain(
      "../../services/pelias/config/pelias.json:/code/pelias.json:ro",
    );
    expect(result.composeYaml).not.toContain("pelias:\n");
  });

  describe("multi-instance produces / consumes", () => {
    it("matches a (type, instance)-keyed consumer to the corresponding producer instance", () => {
      const producer = svc("data", {
        produces: [
          { type: "osm-pbf", instance: "europe", sourceDir: "data/osm/europe" },
          { type: "osm-pbf", instance: "north-america", sourceDir: "data/osm/north-america" },
        ],
      });
      const valhallaEu = svc("valhalla-eu", {
        consumes: [
          { type: "osm-pbf", instance: "europe", mountAt: "/custom_files", required: true },
        ],
      });
      const valhallaNa = svc("valhalla-na", {
        consumes: [
          {
            type: "osm-pbf",
            instance: "north-america",
            mountAt: "/custom_files",
            required: true,
          },
        ],
      });
      const result = renderCompose([producer, valhallaEu, valhallaNa], {
        domain: "example.com",
      });
      const targets = result.hardlinkPlan.map((e) => ({
        source: e.source,
        target: e.target,
        instance: e.instance,
      }));
      expect(targets).toEqual([
        {
          source: "data/osm/europe",
          target: "data/valhalla-eu/osm-pbf/europe",
          instance: "europe",
        },
        {
          source: "data/osm/north-america",
          target: "data/valhalla-na/osm-pbf/north-america",
          instance: "north-america",
        },
      ]);
      expect(result.composeYaml).toContain("./data/valhalla-eu/osm-pbf/europe:/custom_files");
      expect(result.composeYaml).toContain(
        "./data/valhalla-na/osm-pbf/north-america:/custom_files",
      );
    });

    it("falls back to the only instanced producer when consumer omits instance", () => {
      // Single instanced producer + consumer with no instance: implicit pick.
      const producer = svc("data", {
        produces: [{ type: "osm-pbf", instance: "europe", sourceDir: "data/osm/europe" }],
      });
      const consumer = svc("valhalla", {
        consumes: [{ type: "osm-pbf", mountAt: "/custom_files", required: true }],
      });
      const result = renderCompose([producer, consumer], { domain: "example.com" });
      expect(result.hardlinkPlan).toHaveLength(1);
      expect(result.hardlinkPlan[0]?.source).toBe("data/osm/europe");
      // The consumer didn't pick an instance, so its mount path stays at the
      // type-level dir (no instance subdir on the consumer side).
      expect(result.hardlinkPlan[0]?.target).toBe("data/valhalla/osm-pbf");
    });

    it("throws when consumer references a missing instance", () => {
      const producer = svc("data", {
        produces: [{ type: "osm-pbf", instance: "europe", sourceDir: "data/osm/europe" }],
      });
      const consumer = svc("valhalla", {
        consumes: [{ type: "osm-pbf", instance: "asia", mountAt: "/custom_files", required: true }],
      });
      expect(() => renderCompose([producer, consumer], { domain: "example.com" })).toThrow(
        /no producer with that instance/,
      );
    });

    it("throws when a required consumer has no producer", () => {
      const consumer = svc("valhalla", {
        consumes: [{ type: "osm-pbf", mountAt: "/custom_files", required: true }],
      });
      expect(() => renderCompose([consumer], { domain: "example.com" })).toThrow(
        /consumes required data type "osm-pbf" but no producer is installed/,
      );
    });

    it("throws on ambiguous resolution (multiple instances, consumer omits instance)", () => {
      const producer = svc("data", {
        produces: [
          { type: "osm-pbf", instance: "europe", sourceDir: "data/osm/europe" },
          { type: "osm-pbf", instance: "north-america", sourceDir: "data/osm/north-america" },
        ],
      });
      const consumer = svc("valhalla", {
        consumes: [{ type: "osm-pbf", mountAt: "/custom_files", required: true }],
      });
      expect(() => renderCompose([producer, consumer], { domain: "example.com" })).toThrow(
        /multiple producer instances/,
      );
    });

    it("throws on duplicate (type, instance) across producer services", () => {
      const a = svc("data-a", {
        produces: [{ type: "osm-pbf", instance: "europe", sourceDir: "a/europe" }],
      });
      const b = svc("data-b", {
        produces: [{ type: "osm-pbf", instance: "europe", sourceDir: "b/europe" }],
      });
      expect(() => renderCompose([a, b], { domain: "example.com" })).toThrow(
        /Multiple producers for/,
      );
    });

    it("surfaces optional-bindMount skip advisories on RenderResult.warnings", () => {
      const services = [
        svc("data-manager", {
          bindMounts: [
            {
              source: "@infra:secrets/transitous-feed-proxy.age",
              target: "/secrets/transitous-feed-proxy.age",
              readOnly: true,
              optional: true,
            },
          ],
        }),
      ];
      const result = renderCompose(services, {
        domain: "example.com",
        composeOutDir: "/repo/infra/docker",
        existsSync: () => false,
      });
      expect(result.warnings).toBeDefined();
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings?.[0]).toContain("skipping optional bind-mount");
      // The skipped mount must not appear in the compose YAML.
      expect(result.composeYaml).not.toContain("/secrets/transitous-feed-proxy.age");
    });

    it("silently skips a missing producer when consumer is required: false", () => {
      const consumer = svc("orphan", {
        consumes: [
          { type: "osm-pbf", instance: "asia", mountAt: "/custom_files", required: false },
        ],
      });
      // No producer, but required: false -> no plan entry, no mount, no throw.
      const result = renderCompose([consumer], { domain: "example.com" });
      expect(result.hardlinkPlan).toEqual([]);
      expect(result.composeYaml).not.toContain("/custom_files");
    });
  });
});

describe("renderServiceSnippet healthcheck", () => {
  it("renders an http healthcheck that works without curl and on IPv4-only servers", () => {
    const snippet = renderServiceSnippet(
      svc("alpha", {
        container: {
          image: "t/alpha",
          tag: "latest",
          expose: [8080],
          healthcheck: { type: "http", path: "/api/v1/health", port: 8080 },
        },
      }),
      {},
    );
    const test = (snippet.healthcheck as { test: string[] }).test;
    expect(test[0]).toBe("CMD-SHELL");
    const cmd = test[1];
    // IPv4 literal, not `localhost`: `localhost` resolves to `::1` first and is
    // refused by IPv4-only servers (e.g. MOTIS binds 0.0.0.0 = IPv4 only).
    expect(cmd).toContain("http://127.0.0.1:8080/api/v1/health");
    expect(cmd).not.toContain("localhost");
    // Falls back to wget when the image ships no curl (e.g. the MOTIS image).
    expect(cmd).toContain("wget");
  });
});

describe("service secret (file-based) delivery", () => {
  const ctxWithSecrets = {
    serviceSecretKeys: new Map([["ingest", ["NY_511_API_KEY", "LTA_ACCOUNT_KEY"]]]),
  };

  it("mounts each vault key as a Docker secret and points <KEY>_FILE at it, never the value", () => {
    const snippet = renderServiceSnippet(svc("ingest"), ctxWithSecrets);
    expect(snippet.secrets).toEqual([
      { source: "ingest__NY_511_API_KEY", target: "NY_511_API_KEY" },
      { source: "ingest__LTA_ACCOUNT_KEY", target: "LTA_ACCOUNT_KEY" },
    ]);
    expect(snippet.environment?.NY_511_API_KEY_FILE).toBe("/run/secrets/NY_511_API_KEY");
    expect(snippet.environment?.LTA_ACCOUNT_KEY_FILE).toBe("/run/secrets/LTA_ACCOUNT_KEY");
    // The secret VALUE must never appear in the environment.
    expect(snippet.environment?.NY_511_API_KEY).toBeUndefined();
  });

  it("emits a top-level secrets block with per-service file sources", () => {
    const { composeYaml } = renderCompose([svc("ingest")], ctxWithSecrets);
    const doc = parseYaml(composeYaml) as {
      secrets: Record<string, { file: string }>;
    };
    expect(doc.secrets).toEqual({
      ingest__NY_511_API_KEY: { file: "./.generated-secrets/ingest/NY_511_API_KEY" },
      ingest__LTA_ACCOUNT_KEY: { file: "./.generated-secrets/ingest/LTA_ACCOUNT_KEY" },
    });
  });

  it("emits no secrets block when no vault keys are supplied (plain CLI render)", () => {
    const { composeYaml } = renderCompose([svc("ingest")], {});
    const doc = parseYaml(composeYaml) as Record<string, unknown>;
    expect(doc.secrets).toBeUndefined();
    expect(renderServiceSnippet(svc("ingest"), {}).secrets).toBeUndefined();
  });
});

describe("extension networks and grants", () => {
  const repoRoot = join(__dirname, "..", "..", "..", "..");
  const servicesDir = join(repoRoot, "services");

  interface RenderedService {
    networks?: Record<string, { aliases?: string[] }>;
    network_mode?: string;
    volumes?: unknown[];
    environment?: Record<string, string>;
    secrets?: Array<{ source: string; target: string }>;
  }

  interface RenderedDocument {
    // The services every case here renders, so they are read without a guard.
    services: Record<string, RenderedService> &
      Record<"api" | "data-manager" | "postgis" | "overpass" | "demo", RenderedService>;
    networks: Record<string, unknown>;
    volumes?: Record<string, unknown>;
  }

  /** Renders the enabled services among `services`, the way a configuration apply does. */
  function render(
    services: LoadedService[],
    options: {
      osmQueryPrimaryEngine?: string;
      osmQueryAllowPublicOverpass?: boolean;
      resolvedServiceConfigs?: Map<string, Record<string, unknown>>;
      serviceConfigEnvKeys?: Map<string, string[]>;
      warnings?: string[];
      infraDir?: string;
      composeOutDir?: string;
      checkoutInfraDir?: string;
      serviceSecretKeys?: Map<string, string[]>;
    } = {},
  ): RenderedDocument {
    const { composeYaml } = renderCompose(
      services.filter((service) => service.enabled),
      {
        allServices: services,
        domain: "example.com",
        externalProxyNetwork: null,
        existsSync: () => true,
        infraDir: "/opt/openmapx/infra/docker",
        ...options,
      },
    );
    return parseYaml(composeYaml) as RenderedDocument;
  }

  function builtIn(id: string, overrides: Partial<LoadedService> = {}): LoadedService {
    const directory = join(servicesDir, id);
    return {
      manifest: JSON.parse(readFileSync(join(directory, "service.json"), "utf8")),
      directory,
      isBuiltIn: true,
      enabled: true,
      ...overrides,
    };
  }

  function allBuiltInServices(): LoadedService[] {
    return readdirSync(servicesDir, { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && existsSync(join(servicesDir, entry.name, "service.json")),
      )
      .map((entry) => builtIn(entry.name));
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
          expose: [8080],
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

  const reachableCommunityService = community(
    "demo",
    { requests: { reachableByPlatform: true } },
    { extension: { id: "demo-ext", approvedGrants: ["reachable-by-platform"] } },
  );

  it("puts api and data-manager on openmapx-extensions and postgis and overpass on their own extension network", () => {
    const doc = render([
      builtIn("api"),
      builtIn("data-manager"),
      builtIn("postgis"),
      builtIn("overpass"),
    ]);
    expect(Object.keys(doc.services.api.networks ?? {})).toEqual([
      "openmapx",
      "openmapx-extensions",
    ]);
    expect(Object.keys(doc.services["data-manager"].networks ?? {})).toEqual([
      "openmapx",
      "openmapx-extensions",
    ]);
    expect(Object.keys(doc.services.postgis.networks ?? {})).toEqual([
      "openmapx",
      "openmapx-ext-postgis",
    ]);
    expect(Object.keys(doc.services.overpass.networks ?? {})).toEqual([
      "openmapx",
      "openmapx-ext-overpass",
    ]);
    expect(doc.services.postgis.networks?.["openmapx-ext-postgis"]).toEqual({
      aliases: ["openmapx-postgis"],
    });
    expect(doc.networks["openmapx-extensions"]).toEqual({
      driver: "bridge",
      enable_ipv6: false,
      ipam: { config: [{ subnet: DEFAULT_EXTENSIONS_SUBNET }] },
    });
  });

  it("gives the extensions network the operator's subnet", () => {
    const { composeYaml } = renderCompose([builtIn("api")], {
      domain: "example.com",
      externalProxyNetwork: null,
      existsSync: () => true,
      extensionsSubnet: "10.99.0.0/24",
    });
    expect((parseYaml(composeYaml) as RenderedDocument).networks["openmapx-extensions"]).toEqual({
      driver: "bridge",
      enable_ipv6: false,
      ipam: { config: [{ subnet: "10.99.0.0/24" }] },
    });
  });

  it.each([
    [undefined, DEFAULT_EXTENSIONS_SUBNET],
    ["10.99.0.0/24", "10.99.0.0/24"],
  ])(
    "writes the network's subnet into the API's environment (setting %s)",
    (extensionsSubnet, expected) => {
      vi.stubEnv(EXTENSIONS_SUBNET_ENV, "10.77.0.0/24");
      try {
        const { composeYaml } = renderCompose([builtIn("api"), builtIn("data-manager")], {
          domain: "example.com",
          externalProxyNetwork: null,
          existsSync: () => true,
          ...(extensionsSubnet ? { extensionsSubnet } : {}),
        });
        const doc = parseYaml(composeYaml) as RenderedDocument;
        const network = doc.networks["openmapx-extensions"] as {
          ipam: { config: Array<{ subnet: string }> };
        };
        expect(network.ipam.config[0]?.subnet).toBe(expected);
        expect(doc.services.api.environment?.[EXTENSIONS_SUBNET_ENV]).toBe(expected);
        expect(doc.services["data-manager"].environment?.[EXTENSIONS_SUBNET_ENV]).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ["10.99.0.0", /must be an IPv4 subnet/],
    ["fd00::/64", /must be an IPv4 subnet/],
    ["10.99.0.1/24", /first address/],
    ["10.0.0.0/8", /between \/16 and \/28/],
    ["8.8.8.0/24", /private range/],
    ["172.17.4.0/24", /overlaps Docker's default bridge 172\.17\.0\.0\/16/],
  ])("refuses the extensions subnet %s", (value, message) => {
    expect(() =>
      renderCompose([builtIn("api")], {
        domain: "example.com",
        externalProxyNetwork: null,
        existsSync: () => true,
        extensionsSubnet: value,
      }),
    ).toThrow(message);
    expect(() => readExtensionsSubnet({ [EXTENSIONS_SUBNET_ENV]: value })).toThrow(
      /OPENMAPX_EXTENSIONS_SUBNET/,
    );
  });

  it("renders every built-in's networks identically whether or not an extension is installed", () => {
    const builtIns = allBuiltInServices();
    const without = render(builtIns);
    const withExtension = render([
      ...builtIns,
      community(
        "demo",
        {
          requests: {
            platformServices: ["postgis", "overpass"],
            reachableByPlatform: true,
            peerServices: true,
          },
        },
        {
          extension: {
            id: "demo-ext",
            approvedGrants: [
              "peer-services",
              "platform-service:overpass",
              "platform-service:postgis",
              "reachable-by-platform",
            ],
          },
        },
      ),
    ]);
    for (const service of builtIns) {
      const id = service.manifest.id;
      expect(withExtension.services[id]?.networks, id).toEqual(without.services[id]?.networks);
      if (id !== "api" && id !== "data-manager") {
        expect(withExtension.services[id], id).toEqual(without.services[id]);
      }
    }
  });

  it("keeps each service's home network first in sorted order", () => {
    const doc = render([...allBuiltInServices(), reachableCommunityService]);
    expect(Object.keys(doc.services.api.networks ?? {}).sort()[0]).toBe("openmapx");
    expect(Object.keys(doc.services.demo.networks ?? {}).sort()[0]).toBe("openmapx-community-demo");
  });

  it("joins a community service to the networks its grants name", () => {
    const doc = render([
      builtIn("api"),
      builtIn("postgis"),
      community(
        "demo",
        {
          requests: {
            platformServices: ["postgis"],
            reachableByPlatform: true,
            peerServices: true,
          },
        },
        {
          extension: {
            id: "demo-ext",
            approvedGrants: ["peer-services", "platform-service:postgis", "reachable-by-platform"],
          },
        },
      ),
    ]);
    expect(doc.services.demo.networks).toEqual({
      "openmapx-community-demo": { aliases: ["openmapx-demo"] },
      "openmapx-ext-postgis": { aliases: ["openmapx-demo"] },
      "openmapx-extensions": { aliases: ["openmapx-demo"] },
      "openmapx-peers-demo-ext": { aliases: ["openmapx-demo"] },
    });
    expect(doc.networks["openmapx-community-demo"]).toEqual({
      driver: "bridge",
      labels: { "org.openmapx.extension": "demo-ext" },
    });
    expect(doc.networks["openmapx-peers-demo-ext"]).toEqual({
      driver: "bridge",
      labels: { "org.openmapx.extension": "demo-ext" },
    });
  });

  it("keeps declared aliases on a community service's own network only", () => {
    const doc = render([
      builtIn("api"),
      community(
        "demo",
        { container: { networkAliases: ["demo-feed"] }, requests: { reachableByPlatform: true } },
        { extension: { id: "demo-ext", approvedGrants: ["reachable-by-platform"] } },
      ),
    ]);
    expect(doc.services.demo.networks).toEqual({
      "openmapx-community-demo": { aliases: ["openmapx-demo", "demo-feed"] },
      "openmapx-extensions": { aliases: ["openmapx-demo"] },
    });
  });

  const osmConsumer = community(
    "demo",
    {
      requests: { platformServices: ["overpass"] },
      configSchema: {
        type: "object",
        properties: {
          OVERPASS_URL: { type: "string", default: "https://overpass-api.de" },
          OVERPASS_URLS: { type: "string", default: "" },
        },
      },
    },
    { extension: { id: "demo-ext", approvedGrants: ["platform-service:overpass"] } },
  );

  const regolUrl = "http://openmapx-regol-server:8080";
  const overpassUrl = "http://openmapx-overpass:80";

  it("only sends the ordered grant to a worker that declares the list alone", () => {
    const worker = community(
      "openconditions-ingest",
      {
        requests: { platformServices: ["overpass"] },
        configSchema: { type: "object", properties: { OVERPASS_URLS: { type: "string" } } },
      },
      { extension: { id: "openconditions", approvedGrants: ["platform-service:overpass"] } },
    );
    const doc = render([builtIn("data-manager"), builtIn("overpass"), worker]);
    const env = doc.services["openconditions-ingest"]?.environment;
    expect(env).toMatchObject({
      OVERPASS_URLS: overpassUrl,
      OPENMAPX_OSM_QUERY_ENGINE: "overpass",
    });
    expect(env).not.toHaveProperty("OVERPASS_URL");
  });

  it.each([
    ["auto", false, ["overpass"], [overpassUrl]],
    ["overpass", true, ["regol-server"], [regolUrl]],
    ["auto", true, ["regol-server", "overpass"], [regolUrl, overpassUrl]],
    ["overpass", false, ["overpass", "regol-server"], [overpassUrl, regolUrl]],
    ["auto", true, [], ["http://127.0.0.1:1"]],
    ["auto", false, [], ["http://127.0.0.1:1"]],
  ] as const)(
    "grants ordered OSM URLs and matching bridges (primary %s, public %s, engines %j)",
    (primary, allowPublic, engines, urls) => {
      const warnings: string[] = [];
      const enabled = new Set<string>(engines);
      const doc = render(
        [
          builtIn("data-manager"),
          builtIn("regol-server", { enabled: enabled.has("regol-server") }),
          builtIn("overpass", { enabled: enabled.has("overpass") }),
          osmConsumer,
        ],
        {
          osmQueryPrimaryEngine: primary,
          osmQueryAllowPublicOverpass: allowPublic,
          warnings,
          serviceConfigEnvKeys: new Map([["demo", ["OVERPASS_URL", "OVERPASS_URLS"]]]),
        },
      );
      expect.soft(doc.services.demo.environment).toMatchObject({
        OVERPASS_URL: urls[0],
        OVERPASS_URLS: urls.join(","),
        OPENMAPX_OSM_QUERY_ENGINE: engines[0] ?? "none",
      });
      expect(Object.keys(doc.services.demo.networks ?? {})).toEqual([
        "openmapx-community-demo",
        ...engines.map((engine) => `openmapx-ext-${engine}`),
      ]);
      for (const engine of engines) {
        const network = `openmapx-ext-${engine}`;
        expect(doc.services[engine]?.networks?.[network]?.aliases).toContain(`openmapx-${engine}`);
        expect(doc.networks[network]).toEqual({ driver: "bridge" });
      }
      expect(warnings.filter((w) => w.includes('platform service "overpass"'))).toHaveLength(
        !engines.length ? 1 : 0,
      );
    },
  );

  it("starts a service whose requested platform service is not enabled on this host without that network", () => {
    const warnings: string[] = [];
    const doc = render(
      [
        ...allBuiltInServices().map((service) =>
          ["overpass", "regol-server"].includes(service.manifest.id)
            ? { ...service, enabled: false }
            : service,
        ),
        community(
          "demo",
          { requests: { platformServices: ["overpass", "postgis"] } },
          {
            extension: {
              id: "demo-ext",
              approvedGrants: ["platform-service:overpass", "platform-service:postgis"],
            },
          },
        ),
      ],
      { warnings, osmQueryAllowPublicOverpass: false },
    );
    expect(doc.services.overpass).toBeUndefined();
    expect(Object.keys(doc.services.demo.networks ?? {})).toEqual([
      "openmapx-community-demo",
      "openmapx-ext-postgis",
    ]);
    expect(
      warnings.filter((warning) => warning.includes('platform service "overpass"')),
    ).toHaveLength(1);
  });

  it("refuses a platform service an extension cannot reach", () => {
    expect(() =>
      render([
        builtIn("redis"),
        community(
          "demo",
          { requests: { platformServices: ["redis"] } },
          { extension: { id: "demo-ext", approvedGrants: ["platform-service:redis"] } },
        ),
      ]),
    ).toThrow(/platform service "redis"/);
  });

  it("mounts granted host paths and labels community volumes", () => {
    const doc = render([
      community(
        "demo",
        {
          volumes: [{ name: "openmapx-demo-data", mountAt: "/data" }],
          requests: {
            hostPaths: [
              { source: "/srv/media", target: "/media", readOnly: true },
              { source: "/srv/out", target: "/out", readOnly: false },
            ],
          },
        },
        {
          extension: {
            id: "demo-ext",
            approvedGrants: ["host-path:/srv/media:ro", "host-path:/srv/out:rw"],
          },
        },
      ),
    ]);
    expect(doc.services.demo.volumes).toEqual([
      "openmapx-demo-data:/data",
      { type: "bind", source: "/srv/media", target: "/media", read_only: true },
      { type: "bind", source: "/srv/out", target: "/out", read_only: false },
    ]);
    expect(doc.volumes?.["openmapx-demo-data"]).toEqual({
      labels: { "org.openmapx.extension": "demo-ext" },
    });
  });

  it("keeps a host path's target a single path that carries no mount options", () => {
    const doc = render([
      community(
        "demo",
        { requests: { hostPaths: [{ source: "/srv/media", target: "/data:z", readOnly: true }] } },
        { extension: { id: "demo-ext", approvedGrants: ["host-path:/srv/media:ro"] } },
      ),
    ]);
    expect(doc.services.demo.volumes).toEqual([
      { type: "bind", source: "/srv/media", target: "/data:z", read_only: true },
    ]);
  });

  it("never renders a writable mount from a read-only grant", () => {
    const writable = {
      requests: { hostPaths: [{ source: "/srv/out", target: "/out", readOnly: false }] },
    };
    expect(() =>
      render([
        community("demo", writable, {
          extension: { id: "demo-ext", approvedGrants: ["host-path:/srv/out:ro"] },
        }),
      ]),
    ).toThrow(/did not approve: host-path:\/srv\/out:rw/);
  });

  it("refuses a granted host path inside the checkout", () => {
    const service = community(
      "demo",
      {
        requests: {
          hostPaths: [
            { source: "/opt/openmapx/infra/docker/secrets", target: "/s", readOnly: true },
          ],
        },
      },
      {
        extension: {
          id: "demo-ext",
          approvedGrants: ["host-path:/opt/openmapx/infra/docker/secrets:ro"],
        },
      },
    );
    expect(() => render([service], { infraDir: "/opt/openmapx/infra/docker" })).toThrow(
      /reaches the OpenMapX checkout/,
    );
    for (const source of ["/opt/openmapx", "/opt", "/opt/openmapx/infra/docker/state/host"]) {
      expect(hostPathTouchesCheckout(source, "/opt/openmapx/infra/docker"), source).toBe(true);
    }
    expect(hostPathTouchesCheckout("/srv/media", "/opt/openmapx/infra/docker")).toBe(false);
    expect(hostPathTouchesCheckout("/opt/openmapx-media", "/opt/openmapx/infra/docker")).toBe(
      false,
    );
  });

  it("locates the checkout from the infra directory, never from the compose directory", () => {
    const service = community(
      "demo",
      { requests: { hostPaths: [{ source: "/opt/openmapx", target: "/s", readOnly: true }] } },
      { extension: { id: "demo-ext", approvedGrants: ["host-path:/opt/openmapx:ro"] } },
    );
    // `<root>/infra/docker/current` alone once pointed the check at `<root>/infra`.
    expect(() =>
      render([service], {
        infraDir: undefined,
        composeOutDir: `/opt/openmapx/infra/docker/${CURRENT_CONFIGURATION}`,
      }),
    ).toThrow(
      'Service "demo" requests host path /opt/openmapx, which renders only when the OpenMapX checkout is known',
    );
    expect(() =>
      render([service], {
        infraDir: "/app/infra/docker",
        checkoutInfraDir: "/opt/openmapx/infra/docker",
      }),
    ).toThrow(/reaches the OpenMapX checkout/);
  });

  it("renders host networking without any network", () => {
    const doc = render([
      community(
        "demo",
        { container: { networkMode: "host" } },
        { extension: { id: "demo-ext", approvedGrants: ["host-network"] } },
      ),
    ]);
    expect(doc.services.demo.network_mode).toBe("host");
    expect(doc.services.demo.networks).toBeUndefined();
  });

  it("fails closed when different extension ids normalize to the same peer network", () => {
    const peer = (id: string, extensionId: string) =>
      community(
        id,
        { requests: { peerServices: true } },
        { extension: { id: extensionId, approvedGrants: ["peer-services"] } },
      );
    expect(() => render([peer("demo-a", "demo.ext"), peer("demo-b", "demo-ext")])).toThrow(
      /peer network.*collision/i,
    );
  });

  it("names only built-ins that join the stack's bridge networks", () => {
    for (const id of [...EXTENSION_PLATFORM_MEMBER_IDS, ...EXTENSION_NETWORK_TARGETS]) {
      const manifest = JSON.parse(readFileSync(join(servicesDir, id, "service.json"), "utf8"));
      expect(manifest.container.networkMode, id).not.toBe("host");
    }
  });

  const feedProvider = community(
    "openconditions-ingest",
    {
      container: { expose: [4100] },
      provides: ["road-conditions-feed"],
      requests: { reachableByPlatform: true },
    },
    { extension: { id: "openconditions", approvedGrants: ["reachable-by-platform"] } },
  );

  it("renders the endpoints and the token file into data-manager", () => {
    const key = capabilitySecretKey("road-conditions-feed", "openconditions");
    const doc = render([builtIn("data-manager"), feedProvider], {
      serviceSecretKeys: new Map([["data-manager", [key]]]),
    });
    const dataManager = doc.services["data-manager"];
    expect(JSON.parse(dataManager.environment?.OPENMAPX_CAPABILITY_ENDPOINTS ?? "")).toEqual({
      "road-conditions-feed": [
        {
          serviceId: "openconditions-ingest",
          url: "http://openmapx-openconditions-ingest:4100",
          tokenFile: `/run/secrets/${key}`,
        },
      ],
    });
    expect(dataManager.secrets).toContainEqual(expect.objectContaining({ target: key }));
    expect(dataManager.environment).not.toHaveProperty(`${key}_FILE`);
  });

  it("renders an empty map into data-manager when nothing provides the capability", () => {
    expect(
      render([builtIn("data-manager")]).services["data-manager"].environment
        ?.OPENMAPX_CAPABILITY_ENDPOINTS,
    ).toBe("{}");
  });

  it("renders no endpoint map into a service that consumes nothing", () => {
    expect(render([builtIn("api"), feedProvider]).services.api.environment).not.toHaveProperty(
      "OPENMAPX_CAPABILITY_ENDPOINTS",
    );
  });
});
