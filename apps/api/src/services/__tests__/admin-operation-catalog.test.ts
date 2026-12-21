import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@openmapx/core/server", () => ({
  findRepoRoot: () => "/repo",
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({ list: () => [] }),
}));

const {
  ADMIN_OPERATIONS,
  describeAdminOperationCatalog,
  getAdminOperation,
  parseAdminOperationInput,
  validateAdminOperationCatalog,
} = await import("../admin-operation-catalog");
type AnyAdminOperationDefinition = (typeof ADMIN_OPERATIONS)[number];

function definition(
  overrides: Partial<AnyAdminOperationDefinition> = {},
): AnyAdminOperationDefinition {
  return {
    id: "download-fonts",
    version: 1,
    group: "build",
    title: "Fixture",
    description: "Fixture operation",
    risk: "normal",
    input: z.strictObject({}),
    fields: [],
    defaults: {},
    effect: () => ({ kind: "download-fonts" }),
    preview: () => ["Download fonts"],
    ...overrides,
  } as AnyAdminOperationDefinition;
}

describe("validateAdminOperationCatalog", () => {
  it("accepts the shipped catalog", () => {
    expect(() => validateAdminOperationCatalog()).not.toThrow();
  });

  it("rejects duplicate ids", () => {
    expect(() => validateAdminOperationCatalog([definition(), definition()])).toThrow(/duplicate/i);
  });

  it("rejects a form field the schema does not know", () => {
    const drifted = definition({
      fields: [{ name: "region", label: "Region", kind: "text" }],
    });
    expect(() => validateAdminOperationCatalog([drifted])).toThrow(/region/);
  });

  it("rejects a schema key without a form field", () => {
    const drifted = definition({
      input: z.strictObject({ region: z.string().optional() }),
    });
    expect(() => validateAdminOperationCatalog([drifted])).toThrow(/region/);
  });

  it("requires confirmation copy on destructive operations", () => {
    expect(() => validateAdminOperationCatalog([definition({ risk: "destructive" })])).toThrow(
      /confirmation/i,
    );
  });

  it("requires select fields to offer options", () => {
    const drifted = definition({
      input: z.strictObject({ target: z.string() }),
      fields: [{ name: "target", label: "Target", kind: "select" }],
    });
    expect(() => validateAdminOperationCatalog([drifted])).toThrow(/options/i);
  });

  it("rejects an effect outside the data operation family", () => {
    const drifted = definition({
      effect: () => ({ kind: "service.remove", serviceId: "valhalla" }) as never,
    });
    expect(() => validateAdminOperationCatalog([drifted])).toThrow(/catalog ID/);
  });

  it("rejects an unknown effect within the data operation family", () => {
    const drifted = definition({
      effect: () => ({ kind: "data.nonexistent" }) as never,
    });
    expect(() => validateAdminOperationCatalog([drifted])).toThrow(/catalog ID/);
  });

  it("rejects an invalid version", () => {
    expect(() => validateAdminOperationCatalog([definition({ version: 0 })])).toThrow(/version/);
  });
});

describe("shipped operation effects", () => {
  it.each([
    ["download-osm", {}, { kind: "download-osm" }],
    [
      "download-osm",
      { region: "europe/germany" },
      { kind: "download-osm", region: "europe/germany" },
    ],
    ["download-fonts", {}, { kind: "download-fonts" }],
    [
      "update",
      { region: "europe/germany", countries: "de, at", failFast: true },
      {
        kind: "update",
        region: "europe/germany",
        countries: ["DE", "AT"],
        failFast: true,
      },
    ],
    ["update", { region: "", countries: "", failFast: false }, { kind: "update" }],
    ["convert-overpass", { region: "germany" }, { kind: "convert-overpass", region: "germany" }],
    ["link", {}, { kind: "link" }],
    ["clean", { target: "osm" }, { kind: "clean", target: "osm" }],
    [
      "overture-sync",
      { region: "europe/germany" },
      { kind: "overture-sync", region: "europe/germany" },
    ],
    [
      "overture-conflate",
      { region: "europe/germany", restart: true },
      { kind: "overture-conflate", region: "europe/germany", restart: true },
    ],
    [
      "overture-conflate",
      { region: "europe/germany" },
      { kind: "overture-conflate", region: "europe/germany" },
    ],
    [
      "search-index-build",
      { region: "europe/germany" },
      { kind: "search-index-build", region: "europe/germany" },
    ],
    ["notable-places-build", {}, { kind: "notable-places-build" }],
  ])("%s maps %j to a typed data operation", (id, raw, expected) => {
    const operation = getAdminOperation(id);
    if (!operation) throw new Error(`missing ${id}`);
    const parsed = parseAdminOperationInput(operation, raw);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(operation.effect(parsed.input)).toEqual(expected);
    if (id === "update") expect(operation.preview).toBeUndefined();
    else expect(operation.preview?.(parsed.input).length).toBeGreaterThan(0);
  });

  it.each([
    ["clean", {}],
    ["clean", { target: "--all" }],
    ["clean", { target: "unsupported" }],
    ["overture-sync", {}],
    ["overture-sync", { region: "../etc" }],
    ["search-index-build", { region: "Europe/Germany" }],
    ["notable-places-build", { endpoint: "https://attacker.example/sparql" }],
    ["download-fonts", { region: "europe/germany" }],
    ["update", { region: "europe/germany", argv: ["--privileged"] }],
  ])("%s rejects %j", (id, raw) => {
    const operation = getAdminOperation(id);
    if (!operation) throw new Error(`missing ${id}`);
    const parsed = parseAdminOperationInput(operation, raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues.length).toBeGreaterThan(0);
  });

  it("marks cleanup as destructive with confirmation copy", () => {
    const clean = getAdminOperation("clean");
    expect(clean?.risk).toBe("destructive");
    expect(clean?.confirmation?.message).toMatch(/remove/i);
  });
});

describe("describeAdminOperationCatalog", () => {
  it("publishes only the browser contract", () => {
    const contract = describeAdminOperationCatalog();
    expect(contract).toHaveLength(ADMIN_OPERATIONS.length);
    for (const entry of contract) {
      expect(entry).not.toHaveProperty("effect");
      expect(entry).not.toHaveProperty("input");
      expect(entry).not.toHaveProperty("preview");
      expect(entry).not.toHaveProperty("audit");
      expect(typeof entry.version).toBe("number");
    }
    const update = contract.find((entry) => entry.id === "update");
    expect(update?.fields.map((field) => field.name)).toEqual(["region", "countries", "failFast"]);
    expect(update?.defaults).toEqual({ region: "", countries: "", failFast: false });
    const clean = contract.find((entry) => entry.id === "clean");
    expect(clean?.defaults).toEqual({ target: "all" });
  });
});

describe("guarded Overture recovery catalogue", () => {
  it("requires destructive confirmation for both link modes", () => {
    expect(getAdminOperation("overture-conflate")).toMatchObject({
      version: 1,
      risk: "destructive",
      confirmation: { title: expect.any(String), message: expect.any(String) },
    });
  });
  it.each([
    ["overture-pull", "overture-pull"],
    ["overture-ingest", "overture-ingest"],
    ["overture-extract", "overture-extract"],
  ])("offers the fixed %s command without caller paths or releases", (id, kind) => {
    const operation = getAdminOperation(id);
    expect(operation).toBeDefined();
    if (!operation) return;
    const parsed = parseAdminOperationInput(operation, { region: "europe/germany" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok)
      expect(operation.effect(parsed.input)).toEqual({ kind, region: "europe/germany" });
    expect(
      parseAdminOperationInput(operation, {
        region: "europe/germany",
        path: "/tmp/x",
        releaseUrl: "https://example.test/x",
      }).ok,
    ).toBe(false);
  });
});

it("keeps remote credential-template generation retired", () => {
  expect(getAdminOperation("generate-api-keys")).toBeUndefined();
});

it("serializes every installed operation through the actual public catalogue schema", async () => {
  const { adminOperationsSchema } = await import("@openmapx/core/api-contracts");
  expect(() =>
    adminOperationsSchema.parse({ operations: describeAdminOperationCatalog() }),
  ).not.toThrow();
});
