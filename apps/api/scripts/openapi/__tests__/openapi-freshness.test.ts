import { readFileSync } from "node:fs";
import {
  accountAdminOperations,
  activityAdminOperations,
  conditionsAdminOperations,
  dataManagerAdminOperations,
  extensionAdminOperations,
  integrationAdminOperations,
  privacyAdminOperations,
  serviceAdminOperations,
} from "@openmapx/core/api-contracts";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { extensionOperationInventory } from "../../../src/routes/__tests__/helpers/extension-admin-fixtures";
import { DOCUMENT_PATH, generateDocument } from "../document.js";

// Mount the real route table once. Each assertion gets its own parsed copy.
let generated: string;
beforeAll(async () => {
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("Network denied");
  });
  try {
    generated = await generateDocument();
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
  }
}, 30_000);

describe("apps/api/openapi.json", () => {
  it("documents both complete runtime metadata operations with resolvable references", () => {
    const document = JSON.parse(generated);
    for (const [path, operationId] of [
      ["/api/capabilities", "getApiCapabilities"],
      ["/api/integrations", "getApiIntegrations"],
    ] as const) {
      const operation = document.paths[path].get;
      expect(operation.operationId).toBe(operationId);
      expect(operation.tags).toContain("runtime-metadata");
      expect(operation["x-openmapx-auth"]).toBe("public");
      expect(operation.responses["200"].content["application/json"].schema.$ref).toBe(
        `#/components/schemas/${path === "/api/capabilities" ? "CapabilitiesResponse" : "IntegrationsResponse"}`,
      );
    }
    expect(document.paths["/api/integrations"].get.responses["304"].content).toBeUndefined();
    const unresolved: string[] = [];
    function inspect(value: unknown): void {
      if (!value || typeof value !== "object") return;
      const ref = (value as { $ref?: unknown }).$ref;
      if (typeof ref === "string" && ref.startsWith("#/")) {
        let target: unknown = document;
        for (const part of ref.slice(2).split("/")) {
          const key = decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~");
          target =
            target && typeof target === "object"
              ? (target as Record<string, unknown>)[key]
              : undefined;
        }
        if (target === undefined) unresolved.push(ref);
      }
      for (const child of Object.values(value)) inspect(child);
    }
    inspect(document);
    expect(unresolved).toEqual([]);
  });
  it("matches the current API surface", () => {
    const committed = readFileSync(DOCUMENT_PATH, "utf8");

    expect(
      committed === generated,
      "The committed OpenAPI document no longer matches the routes the API registers. " +
        "Run `pnpm openapi:generate` and commit the result alongside your route change.",
    ).toBe(true);
  });

  it("classifies the auth requirement of every operation", () => {
    const document = JSON.parse(generated) as {
      paths: Record<string, Record<string, { "x-openmapx-auth"?: string }>>;
    };

    for (const path of ["/api/integrations/health", "/api/integrations/{id}/preview"]) {
      expect(document.paths[path]?.get?.["x-openmapx-auth"], path).toBe("public");
    }
    const unclassified: string[] = [];
    for (const [path, operations] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        if (operation["x-openmapx-auth"] === "unspecified") {
          unclassified.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }

    expect(
      unclassified,
      "Every route must declare how it authenticates. Call declareRouteAuth(fastify, level) " +
        "in the route plugin, or set config: { auth: level } on the route.",
    ).toEqual([]);
  });

  it("does not document an admin route as reachable without credentials", () => {
    const document = JSON.parse(generated) as {
      paths: Record<string, Record<string, { "x-openmapx-auth"?: string }>>;
    };

    const open = Object.entries(document.paths)
      .filter(([path]) => path.startsWith("/api/admin"))
      .flatMap(([path, operations]) =>
        Object.entries(operations)
          .filter(([, operation]) => operation["x-openmapx-auth"] !== "admin")
          .map(([method]) => `${method.toUpperCase()} ${path}`),
      );

    expect(open).toEqual([]);
  });
});

it("matches every admin method and path to a current operation or the status endpoint", () => {
  const { paths } = JSON.parse(generated);
  const expected = [
    accountAdminOperations,
    activityAdminOperations,
    conditionsAdminOperations,
    dataManagerAdminOperations,
    extensionAdminOperations,
    integrationAdminOperations,
    privacyAdminOperations,
    serviceAdminOperations,
  ]
    .flatMap((group) => Object.values(group) as { method: string; path: string }[])
    .filter(({ path }) => path.startsWith("/api/admin/"))
    .map(({ method, path }) => `${method} ${path.replace(/:([^/]+)/g, "{$1}")}`);
  const actual = Object.keys(paths)
    .filter((path) => path.startsWith("/api/admin/"))
    .flatMap((path) => Object.keys(paths[path]).map((method) => `${method.toUpperCase()} ${path}`));
  expect(actual.sort()).toEqual([...expected, "GET /api/admin/status"].sort());
});

it("collects exactly five actual Activity operations with complete media, status and admin auth", () => {
  const document = JSON.parse(generated);
  const tagged = Object.values(document.paths)
    .flatMap((item) => Object.values(item as object))
    .filter((value) => (value as { tags?: string[] }).tags?.includes("activity-admin"));
  expect(tagged).toHaveLength(5);
  for (const [id, contract] of Object.entries(activityAdminOperations)) {
    const actual =
      document.paths[contract.path.replace(/:([A-Za-z_$][\w$]*)/g, "{$1}")]?.[
        contract.method.toLowerCase()
      ];
    expect(actual.operationId, id).toBe(id);
    expect(actual["x-openmapx-auth"], id).toBe("admin");
    expect(Object.keys(actual.responses).sort(), id).toEqual(
      Object.keys(contract.responses).sort(),
    );
    for (const [status, response] of Object.entries(contract.responses)) {
      const media = response.kind === "stream" ? response.mediaType : "application/json";
      expect(Object.keys(actual.responses[status].content)).toEqual([media]);
    }
  }
  const parameters = document.paths["/api/admin/jobs"].get.parameters;
  for (const name of ["limit", "offset"]) {
    const parameter = parameters.find((entry: { name: string }) => entry.name === name);
    expect(parameter.required).toBe(false);
    expect(parameter.schema.type).toBe("integer");
    expect(parameter.schema.default).toBe(name === "limit" ? 50 : 0);
    expect(parameter.schema.minimum).toBe(name === "limit" ? 1 : 0);
  }
  expect(parameters.find((entry: { name: string }) => entry.name === "limit").schema.maximum).toBe(
    200,
  );
  const source = document.paths["/api/admin/jobs/{id}"].get.parameters.find(
    (entry: { name: string }) => entry.name === "source",
  );
  expect(source.schema.enum).toEqual(["application", "data-manager", "integration-task"]);
  expect(
    document.tags.find((tag: { name: string }) => tag.name === "activity-admin").description,
  ).toContain("Activity");
});

it("documents all 32 actual administration registrations with complete status contracts and auth", () => {
  const document = JSON.parse(generated);
  const tagged = Object.values(document.paths)
    .flatMap((item) => Object.values(item as object))
    .filter((value) => (value as { tags?: string[] }).tags?.includes("data-manager-admin"));
  expect(tagged).toHaveLength(32);
  for (const [id, contract] of Object.entries(dataManagerAdminOperations)) {
    const path = contract.path.replace(/:([A-Za-z_$][\w$]*)/g, "{$1}");
    const actual = document.paths[path]?.[contract.method.toLowerCase()];
    expect(actual, id).toBeDefined();
    expect(actual.operationId, id).toBe(id);
    expect(actual["x-openmapx-auth"], id).toBe(contract.auth);
    expect(Object.keys(actual.responses).sort(), id).toEqual(
      Object.keys(contract.responses).sort(),
    );
    for (const response of Object.values(actual.responses)) {
      expect(response).toMatchObject({
        content: { "application/json": { schema: expect.any(Object) } },
      });
    }
  }
});

it("collects all eleven extension operations in the current path inventory", () => {
  const document = JSON.parse(generated);
  const tagged = Object.entries(document.paths).flatMap(([path, methods]) =>
    Object.entries(methods as object)
      .filter(([, operation]) => operation.tags?.includes("extension-admin"))
      .map(([method, operation]) => [method.toUpperCase(), path, operation.operationId]),
  );
  expect(tagged).toHaveLength(11);
  expect(tagged.sort()).toEqual(
    extensionOperationInventory
      .map(([method, path, id]) => [
        method,
        `/api/admin/extensions${path.replace(":id", "{id}")}`,
        id,
      ])
      .sort(),
  );
  for (const [method, suffix, id, success] of extensionOperationInventory) {
    const operation =
      document.paths[`/api/admin/extensions${suffix.replace(":id", "{id}")}`][method.toLowerCase()];
    expect(operation["x-openmapx-auth"]).toBe("admin");
    expect(Object.keys(operation.responses).map(Number).sort()).toEqual(
      [
        success,
        400,
        401,
        403,
        413,
        415,
        429,
        500,
        ...([
          "getAdminExtensionCatalogEntry",
          "getAdminExtensionSettings",
          "updateAdminExtensionSettings",
        ].includes(id)
          ? [404]
          : []),
        ...(["updateAdminExtensionSettings"].includes(id) ? [409] : []),
      ].sort(),
    );
    expect(operation.responses[429].headers).toHaveProperty("retry-after");
    for (const response of Object.values(operation.responses) as { content: object }[])
      expect(Object.keys(response.content)).toEqual(["application/json"]);
    expect(Object.keys(operation.responses).sort()).toEqual(
      Object.keys(extensionAdminOperations[id].responses).sort(),
    );
  }
  expect(document.paths["/api/admin/extensions/refresh-catalog"].post.requestBody).toMatchObject({
    required: false,
    content: { "application/json": expect.any(Object) },
  });
  expect(document.paths["/api/admin/extensions/sources"].post.requestBody.required).toBe(true);
  expect(document.paths["/api/admin/extensions/{id}/prereleases"].put.requestBody.required).toBe(
    true,
  );
});

it("retains canonical schemas exactly in the real document, including recursive JSON and optional bodies", async () => {
  const { routeJsonSchema, convertJsonSchemaTuplesToOpenApi31 } = await import(
    "@openmapx/core/api-schema"
  );
  const document = JSON.parse(generated);
  // Only normalize reference spelling/dialect, never properties, constraints or required fields.
  function normalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalize);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "$id")
        .map(([key, child]) => [
          key === "const" ? "enum" : key,
          key === "const"
            ? [child]
            : key === "$ref" && typeof child === "string" && child.endsWith("#")
              ? `#/components/schemas/${child.slice(0, -1)}`
              : normalize(child),
        ]),
    );
  }
  function emit(schema: import("zod/v4").ZodType, identity: string, io: "input" | "output") {
    const definitions: Record<string, unknown> = {};
    const output = routeJsonSchema(schema, {
      identity: `Admin_${identity}`,
      io,
      registerDefinition: (definition) => {
        definitions[definition.$id] = definition;
      },
    });
    convertJsonSchemaTuplesToOpenApi31(output);
    convertJsonSchemaTuplesToOpenApi31(definitions);
    for (const [id, definition] of Object.entries(definitions))
      expect(document.components.schemas[id]).toEqual(normalize(definition));
    return normalize(output);
  }
  for (const [id, entry] of Object.entries(extensionAdminOperations)) {
    const operation =
      document.paths[entry.path.replace(/:([^/]+)/g, "{$1}")][entry.method.toLowerCase()];
    const contract: import("@openmapx/core/api-contracts").AdminOperation = entry;
    for (const [status, response] of Object.entries(contract.responses)) {
      if (!("schema" in response)) throw Error("Expected JSON schema");
      expect(operation.responses[status].content["application/json"].schema).toEqual(
        emit(response.schema, `${id}_${status}`, "output"),
      );
    }
    if (contract.request?.body)
      expect(operation.requestBody.content["application/json"].schema).toEqual(
        emit(contract.request.body, `${id}_body`, "input"),
      );
  }
});

it("documents the integration admin operations with their statuses, headers and auth", () => {
  const document = JSON.parse(generated);
  const tagged = Object.values(document.paths)
    .flatMap((item) =>
      Object.values(item as Record<string, { tags?: string[]; operationId: string }>),
    )
    .filter((operation) => operation.tags?.includes("integration-admin"))
    .map((operation) => operation.operationId);
  expect(tagged.sort()).toEqual(Object.keys(integrationAdminOperations).sort());
  for (const [id, contract] of Object.entries(integrationAdminOperations)) {
    const actual =
      document.paths[contract.path.replace(/:([^/]+)/g, "{$1}")][contract.method.toLowerCase()];
    expect(actual.operationId).toBe(id);
    expect(actual["x-openmapx-auth"]).toBe("admin");
    expect(Object.keys(actual.responses).sort()).toEqual(Object.keys(contract.responses).sort());
    for (const [status, response] of Object.entries(contract.responses))
      if (response.kind === "empty") expect(actual.responses[status]).not.toHaveProperty("content");
      else expect(Object.keys(actual.responses[status].content)).toEqual(["application/json"]);
    expect(actual.responses["429"].headers).toHaveProperty("retry-after");
  }
  const hours = document.paths["/api/admin/integrations/{id}/health/history"].get.parameters.find(
    (p: { name: string }) => p.name === "hours",
  );
  expect(hours).toMatchObject({
    required: false,
    schema: { type: "integer", minimum: 1, maximum: 168, default: 24 },
  });
  expect(document.paths["/api/admin/integrations/reload"].post.requestBody.required).toBe(false);
  expect(document.paths["/api/admin/integrations/{id}/config"].patch.requestBody.required).toBe(
    true,
  );
});

// Independent approved inventory: dropping a registry entry must fail too.
const inventory = [
  ["listAdminCacheNamespaces", "GET", "/cache"],
  ["clearAdminCache", "POST", "/cache/clear"],
  ["listAdminProviderHealth", "GET", "/providers"],
  ["getAdminProviderHealth", "GET", "/providers/{id}"],
  ["resetAdminProviderHealth", "POST", "/providers/{id}/reset"],
  ["getAdminPlatformConfiguration", "GET", "/platform/configuration"],
  ["getAdminSettings", "GET", "/settings"],
  ["updateAdminSettings", "PATCH", "/settings"],
  ["putAdminRemoteCredential", "PUT", "/settings/remote-bindings/{bindingKey}/credential"],
  ["deleteAdminRemoteCredential", "DELETE", "/settings/remote-bindings/{bindingKey}/credential"],
  ["sendAdminTestEmail", "POST", "/settings/test-email"],
  ["listAdminLogs", "GET", "/logs"],
  ["listAdminAuditLog", "GET", "/audit"],
  ["exportAdminAuditLog", "GET", "/audit/export"],
  ["getAdminSystemStatus", "GET", "/system"],
  ["getAdminSystemStorage", "GET", "/system/storage"],
  ["runAdminSystemDiagnostics", "POST", "/system/diagnostics"],
  ["listAdminCoverageRegions", "GET", "/coverage/regions"],
  ["getAdminCoverageReport", "GET", "/coverage"],
  ["getAdminCoverageSource", "GET", "/coverage/source"],

  ["listAdminServices", "GET", "/services"],
  ["getAdminService", "GET", "/services/{id}"],
  ["getAdminServiceConfig", "GET", "/services/{id}/config"],
  ["getAdminServiceCredentials", "GET", "/services/{id}/credentials"],
  ["getAdminServiceData", "GET", "/services/data"],
  ["getAdminServiceSelection", "GET", "/services/selection"],
  ["listAdminServiceBackups", "GET", "/services/backups"],
  ["getAdminBackupStatus", "GET", "/services/backups/status"],
  ["copyAdminServiceBackup", "POST", "/services/backups/{name}/copy"],
  ["deleteAdminServiceBackupCopy", "DELETE", "/services/backups/{name}/copy"],
  ["downloadAdminServiceBackup", "GET", "/services/backups/{name}/download"],
  ["downloadAdminDiagnosticsReport", "GET", "/system/diagnostics/{jobId}/report"],
  ["getAdminDeployment", "GET", "/deployment"],
  ["listAdminOperations", "GET", "/operations"],
  ["previewAdminOperation", "POST", "/operations/{id}/preview"],
  ["runAdminOperation", "POST", "/operations/{id}/run"],
  ["getAdminSharedMobility", "GET", "/shared-mobility"],
] as const;

it("documents exactly the approved service admin operations with their statuses, media, headers and auth", () => {
  const document = JSON.parse(generated);
  const tagged = Object.values(document.paths)
    .flatMap((item) => Object.values(item as object))
    .filter((value) => (value as { tags?: string[] }).tags?.includes("service-admin"));
  expect(tagged).toHaveLength(inventory.length);
  expect(Object.keys(serviceAdminOperations).sort()).toEqual(inventory.map(([id]) => id).sort());
  for (const [id, method, path] of inventory) {
    const contract = serviceAdminOperations[id];
    const actual = document.paths[`/api/admin${path}`][method.toLowerCase()];
    expect(actual.operationId).toBe(id);
    expect(actual["x-openmapx-auth"]).toBe("admin");
    expect(actual.tags).toContain("service-admin");
    expect(Object.keys(actual.responses).sort()).toEqual(Object.keys(contract.responses).sort());
    for (const [status, response] of Object.entries(contract.responses)) {
      const media =
        response.kind === "json"
          ? ["application/json"]
          : response.kind === "text-download"
            ? response.mediaTypes
            : "mediaType" in response
              ? [response.mediaType]
              : [];
      expect(Object.keys(actual.responses[status].content ?? {})).toEqual(media);
    }
    expect(actual.responses["429"].headers).toHaveProperty("retry-after");
  }
});
