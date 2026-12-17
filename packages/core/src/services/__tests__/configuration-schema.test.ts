import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertTrustedConfigurationSchema,
  missingRequiredConfiguration,
  validateTrustedConfigurationValues,
} from "../configuration-schema";

const repositoryRoot = join(import.meta.dirname, "..", "..", "..", "..", "..");

function manifests(
  base: "integrations" | "services",
): Array<{ path: string; schema?: Record<string, unknown> }> {
  return readdirSync(join(repositoryRoot, base), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .flatMap((entry) => {
      const path = join(
        repositoryRoot,
        base,
        entry.name,
        base === "integrations" ? "manifest.json" : "service.json",
      );
      try {
        const manifest = JSON.parse(readFileSync(path, "utf8")) as {
          configSchema?: Record<string, unknown>;
        };
        return [{ path, schema: manifest.configSchema }];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    });
}

describe("ops-agent trusted configuration schema", () => {
  it.each([
    ["unknown", { unknown: true }],
    ["type", { type: "null" }],
    ["readOnly", { readOnly: "yes" }],
    ["x-openmapx-secret", { "x-openmapx-secret": "yes" }],
    ["x-openmapx-private-endpoint", { "x-openmapx-private-endpoint": "yes" }],
    ["title", { title: 1 }],
    ["description", { description: 1 }],
    ["x-openmapx-sharedSecretName", { "x-openmapx-sharedSecretName": 1 }],
    ["x-openmapx-setup", { "x-openmapx-setup": { constructor: true } }],
    ["default", { default: Number.NaN }],
    ["const", { const: Number.NaN }],
    ["enum", { enum: [] }],
    ["enum", { enum: [Number.NaN] }],
    ["minLength", { minLength: -1 }],
    ["maxLength", { minLength: 2, maxLength: 1 }],
    ["minItems", { minItems: -1 }],
    ["maxItems", { minItems: 2, maxItems: 1 }],
    ["minimum", { minimum: "1" }],
    ["maximum", { minimum: 2, maximum: 1 }],
    ["pattern", { pattern: 1 }],
    ["pattern", { type: "string", pattern: "^(a+)+$" }],
    ["minProperties", { type: "string", minProperties: 1 }],
    ["format", { format: "uri" }],
    ["additionalProperties", { additionalProperties: [] }],
    ["properties", { properties: [] }],
    ["required", { required: ["same", "same"] }],
    ["oneOf", { oneOf: [] }],
    ["allOf", { allOf: [] }],
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema uses this keyword.
    ["then", { then: {} }],
    ["else", { else: {} }],
  ])("names the field path and rejected %s keyword for %j", (keyword, node) => {
    expect(() => assertTrustedConfigurationSchema({ properties: { setting: node } })).toThrow(
      `configSchema.properties.setting.${keyword}`,
    );
  });
  it.each(["oneOf", "allOf", "items", "if", "then", "else", "additionalProperties"])(
    "names the path inside %s",
    (keyword) => {
      const branch = { format: "email" };
      const schema = ["oneOf", "allOf"].includes(keyword)
        ? { [keyword]: [branch] }
        : { ...(keyword === "then" || keyword === "else" ? { if: {} } : {}), [keyword]: branch };
      expect(() => assertTrustedConfigurationSchema(schema)).toThrow(
        `configSchema.${keyword}${["oneOf", "allOf"].includes(keyword) ? "[0]" : ""}.format`,
      );
    },
  );
  it.each(["abc", 1, null, false, []].map((schema) => ({ schema })))(
    "rejects a non-object root with a schema path: $schema",
    ({ schema }) => {
      expect(() => assertTrustedConfigurationSchema(schema as never)).toThrow(/configSchema.*type/);
    },
  );
  it("names a rejected pattern and explains how to express a literal dot", () => {
    const schema = {
      type: "object",
      properties: { feedUrl: { type: "string", pattern: "^https://www\\.ndbc\\.noaa\\.gov/" } },
    };
    expect(() => assertTrustedConfigurationSchema(schema)).toThrow(
      /configSchema\.properties\.feedUrl\.pattern.*\[\.\].*escaped dot/,
    );
  });
  it("supports every checked-in service and integration config schema", () => {
    const checkedIn = [...manifests("services"), ...manifests("integrations")];
    expect(checkedIn.length).toBeGreaterThan(100);
    for (const item of checkedIn) {
      expect(() => assertTrustedConfigurationSchema(item.schema), item.path).not.toThrow();
    }
  });

  it.each(["geocoding-entur", "transit-entur"])(
    "trusts %s country schema and validates exact lowercase ISO2 or explicit empty",
    (id) => {
      const manifest = JSON.parse(
        readFileSync(join(repositoryRoot, "integrations", id, "manifest.json"), "utf8"),
      ) as { configSchema: Record<string, unknown> };
      expect(() => assertTrustedConfigurationSchema(manifest.configSchema)).not.toThrow();
      for (const boundaryCountry of ["", "no", "de"]) {
        expect(
          validateTrustedConfigurationValues({ boundaryCountry }, manifest.configSchema),
          JSON.stringify(boundaryCountry),
        ).toBe(true);
      }
      for (const boundaryCountry of [
        "n",
        "nor",
        "NOR",
        "NO",
        " no",
        "no ",
        "  ",
        "nö",
        1,
        null,
        false,
        [],
        {},
      ]) {
        expect(
          validateTrustedConfigurationValues({ boundaryCountry }, manifest.configSchema),
          JSON.stringify(boundaryCountry),
        ).toBe(false);
      }
    },
  );

  it.each([
    ["empty provider array", { providers: [] }],
    [
      "too many providers",
      {
        providers: Array.from({ length: 21 }, (_, index) => ({ id: `p${index}`, type: "keyword" })),
      },
    ],
    ["missing required provider field", { providers: [{ id: "local", type: "ollama" }] }],
    [
      "extra nested provider field",
      { providers: [{ id: "keyword", type: "keyword", unexpected: true }] },
    ],
    ["invalid nested pattern", { providers: [{ id: "INVALID", type: "keyword" }] }],
    [
      "non-http URL",
      { providers: [{ id: "local", type: "ollama", model: "demo", baseURL: "file:///etc" }] },
    ],
    [
      "numeric lower bound",
      { providers: [{ id: "local", type: "ollama", model: "demo", timeoutMs: 249 }] },
    ],
    [
      "conditional required object",
      {
        providers: [
          {
            id: "remote",
            type: "openai-compatible",
            model: "demo",
            baseURL: "http://remote.example.test",
            local: false,
          },
        ],
      },
    ],
  ] as const)("rejects invalid search-nlp configuration: %s", (_label, values) => {
    const { configSchema } = JSON.parse(
      readFileSync(join(repositoryRoot, "integrations/search-nlp/manifest.json"), "utf8"),
    );
    expect(validateTrustedConfigurationValues(values, configSchema)).toBe(false);
  });

  it("validates canonical hyphenated values against their shipped schemas", () => {
    const openTransportData = JSON.parse(
      readFileSync(
        join(repositoryRoot, "integrations/transit-opentransportdata-ch/manifest.json"),
        "utf8",
      ),
    ) as { configSchema: Record<string, unknown> };
    const valhalla = JSON.parse(
      readFileSync(join(repositoryRoot, "integrations/routing-valhalla/manifest.json"), "utf8"),
    ) as { configSchema: Record<string, unknown> };

    expect(
      validateTrustedConfigurationValues(
        { requestorRef: "maps.example.test" },
        openTransportData.configSchema,
      ),
    ).toBe(true);
    expect(
      validateTrustedConfigurationValues({ bidirectionalAlternates: true }, valhalla.configSchema),
    ).toBe(true);
  });
});

describe("required configuration", () => {
  const schema = {
    type: "object",
    required: ["INSTANCE_ID", "API_TOKEN"],
    properties: {
      INSTANCE_ID: { type: "string" },
      API_TOKEN: { type: "string", "x-openmapx-secret": true },
      NOTE: { type: "string" },
    },
  };

  it("leaves a required key out of value validation", () => {
    expect(validateTrustedConfigurationValues({ NOTE: "x" }, schema)).toBe(true);
    expect(validateTrustedConfigurationValues({ INSTANCE_ID: 4 }, schema)).toBe(false);
  });

  it("names each required key without a value, a stored secret or an environment value", () => {
    expect(missingRequiredConfiguration(schema, { values: { INSTANCE_ID: "" } })).toEqual([
      "INSTANCE_ID",
      "API_TOKEN",
    ]);
    expect(
      missingRequiredConfiguration(schema, {
        values: {},
        secretKeys: ["API_TOKEN"],
        envKeys: ["INSTANCE_ID"],
      }),
    ).toEqual([]);
    expect(
      missingRequiredConfiguration({ type: "object", properties: {} }, { values: {} }),
    ).toEqual([]);
  });
});
