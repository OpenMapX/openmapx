/** Browser-safe validation shared by forms, the API and sealed configuration imports. */
export const OPERATOR_STRING_FORMATS = [
  "map-url",
  "map-tile-url",
  "ollama-duration",
  "photon-duration",
  "resource-region",
] as const;

export function parseOperatorUrl(value: unknown, template = false): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    /[\s\\]/u.test(value) ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    return undefined;
  if (value === "") return "";
  let address = value;
  if (template) address = address.replace(/\{[zxys]\}/g, "tile");
  if (/[{}]/.test(address)) return undefined;
  if (address.startsWith("/") && !address.startsWith("//")) return value;
  try {
    const url = new URL(address);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      /^https?:\/\//i.test(address)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

export function validOperatorString(value: string, format: string): boolean {
  if (format === "map-url" || format === "map-tile-url")
    return parseOperatorUrl(value, format === "map-tile-url") !== undefined;
  if (format === "resource-region")
    return (
      value.length <= 512 &&
      value !== "." &&
      !value.includes("..") &&
      /^[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*$/.test(value)
    );
  if (format === "ollama-duration" && value === "0") return true;
  const [, amount, unit] = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(value) ?? [];
  if (amount === undefined || unit === undefined) return false;
  const seconds = Number(amount) * { s: 1, m: 60, h: 3600 }[unit as "s" | "m" | "h"];
  if (!Number.isFinite(seconds)) return false;
  if (format === "ollama-duration") return seconds > 0 && seconds <= 86400;
  // The pinned Photon parser accepts integer units, not fractional durations.
  if (format === "photon-duration")
    return !amount.includes(".") && seconds >= 3600 && seconds <= 8760 * 3600;
  return false;
}

/** Only these built-in numeric controls support explicit reset to the manifest. */
export const SERVICE_RESOURCE_FIELDS = [
  "OPENMAPX_MEMORY_MIB",
  "OPENMAPX_CPU_LIMIT",
  "OPENMAPX_JAVA_HEAP_MIB",
] as const;

export interface ValidatedConfigUpdate {
  updates: Record<string, unknown>;
  errors: string[];
}

export interface ValidateConfigOptions {
  /** When true, "enabled" is rejected with a clear message ("use enable/disable endpoints"). Defaults to true. */
  rejectEnabled?: boolean;
  /** When true, secret fields are rejected ("use credentials API"). Defaults to true. */
  rejectSecrets?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateSchemaValue(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  rejectSecrets = true,
): string[] {
  if (schema.readOnly === true) return [`${path} is read-only`];
  if (rejectSecrets && schema["x-openmapx-secret"] === true) return [`${path} is a secret field`];
  if (Array.isArray(schema.allOf)) {
    const { allOf, ...baseSchema } = schema;
    return [
      ...validateSchemaValue(value, baseSchema, path, rejectSecrets),
      ...allOf.flatMap((entry) =>
        isRecord(entry)
          ? validateSchemaValue(value, entry, path, rejectSecrets)
          : [`${path} has an invalid schema`],
      ),
    ];
  }

  if (isRecord(schema.if)) {
    const { if: condition, then, else: otherwise, ...baseSchema } = schema;
    const conditionMatches =
      validateSchemaValue(value, condition, path, rejectSecrets).length === 0;
    const branch = conditionMatches ? then : otherwise;
    return [
      ...validateSchemaValue(value, baseSchema, path, rejectSecrets),
      ...(isRecord(branch) ? validateSchemaValue(value, branch, path, rejectSecrets) : []),
    ];
  }

  const oneOf = schema.oneOf;
  if (Array.isArray(oneOf)) {
    const candidateResults = oneOf.map((candidate) =>
      isRecord(candidate)
        ? validateSchemaValue(value, candidate, path, rejectSecrets)
        : [`${path} has an invalid schema`],
    );
    const matches = candidateResults.filter((errors) => errors.length === 0);
    if (matches.length === 1) return [];
    if (matches.length > 1) return [`${path} matches more than one allowed shape`];
    return [`${path} does not match an allowed shape`];
  }

  if ("const" in schema && value !== schema.const) {
    return [`${path} must equal ${JSON.stringify(schema.const)}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return [`${path} must be one of: ${schema.enum.join(", ")}`];
  }

  const type = schema.type;
  if (type === "boolean" && typeof value !== "boolean") return [`${path} must be a boolean`];
  if (type === "string") {
    if (typeof value !== "string") return [`${path} must be a string`];
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return [`${path} must have at least ${schema.minLength} characters`];
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return [`${path} must have at most ${schema.maxLength} characters`];
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      return [`${path} has an invalid format`];
    }
    if (
      typeof schema.format === "string" &&
      (OPERATOR_STRING_FORMATS as readonly string[]).includes(schema.format) &&
      !validOperatorString(value, schema.format)
    )
      return [`${path} has an invalid format`];
    if (schema.format === "url" && value !== "") {
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return [`${path} must be a valid http(s) URL`];
        }
      } catch {
        return [`${path} must be a valid http(s) URL`];
      }
    }
    return [];
  }
  if (type === "number" || type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) return [`${path} must be a number`];
    if (type === "integer" && !Number.isInteger(value)) return [`${path} must be an integer`];
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return [`${path} must be at least ${schema.minimum}`];
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return [`${path} must be at most ${schema.maximum}`];
    }
    return [];
  }
  if (type === "array") {
    if (!Array.isArray(value)) return [`${path} must be an array`];
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return [`${path} must contain at least ${schema.minItems} item(s)`];
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return [`${path} must contain at most ${schema.maxItems} item(s)`];
    }
    if (!isRecord(schema.items)) return [];
    return value.flatMap((entry, index) =>
      validateSchemaValue(
        entry,
        schema.items as Record<string, unknown>,
        `${path}[${index}]`,
        rejectSecrets,
      ),
    );
  }
  if (type === "object") {
    if (!isRecord(value)) return [`${path} must be an object`];
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? new Set(schema.required) : new Set<unknown>();
    const errors: string[] = [];
    for (const key of required) {
      if (typeof key === "string" && !(key in value)) errors.push(`${path}.${key} is required`);
    }
    for (const [key, nestedValue] of Object.entries(value)) {
      const nestedSchema = properties[key];
      if (!isRecord(nestedSchema)) {
        if (schema.additionalProperties === false) errors.push(`${path}.${key} is not allowed`);
        continue;
      }
      errors.push(
        ...validateSchemaValue(nestedValue, nestedSchema, `${path}.${key}`, rejectSecrets),
      );
    }
    return errors;
  }
  return [];
}

export function validateConfigBody(
  body: unknown,
  configSchema: Record<string, unknown> | undefined,
  opts: ValidateConfigOptions = {},
): ValidatedConfigUpdate {
  const { rejectEnabled = true, rejectSecrets = true } = opts;
  const result: ValidatedConfigUpdate = { updates: {}, errors: [] };

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    result.errors.push("Body must be a JSON object");
    return result;
  }

  const props = configSchema
    ? ((configSchema.properties ?? configSchema) as Record<string, Record<string, unknown>>)
    : {};

  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key === "type" || key === "properties") continue;
    const def = Object.hasOwn(props, key) ? props[key] : undefined;

    if (!def) {
      result.errors.push(`Unknown config key: "${key}"`);
      continue;
    }
    if (rejectSecrets && def["x-openmapx-secret"]) {
      result.errors.push(`"${key}" is a secret field — use the credentials API instead`);
      continue;
    }
    if (def.readOnly === true) {
      result.errors.push(`"${key}" is read-only`);
      continue;
    }
    if (rejectEnabled && key === "enabled") {
      result.errors.push(`"enabled" must be set via the enable/disable endpoints`);
      continue;
    }

    const errors = validateSchemaValue(value, def, `"${key}"`, rejectSecrets);
    if (errors.length > 0) {
      result.errors.push(...errors);
      continue;
    }

    result.updates[key] = value;
  }

  return result;
}
