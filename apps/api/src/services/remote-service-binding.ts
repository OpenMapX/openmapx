import { createHash } from "node:crypto";
import { isPublicUrl } from "@openmapx/core/http/validate-url";
import { z } from "zod";
import type { RequestFacts } from "../utils/integration-http-transport";
import { reservedProviderDestination } from "./provider-operations";

const component = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const parameter = z.enum(["integer", "number", "bbox", "list", "cursor", "time"]);
const operation = z
  .strictObject({
    purpose: z.enum(["discover", "health", "query"]),
    path: z
      .string()
      .max(200)
      .regex(/^(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)+(?:\/:id)?$/),
    query: z.record(field, parameter),
  })
  .refine(
    (value) =>
      Object.keys(value.query).length <= 24 &&
      (value.purpose === "query" ||
        (!value.path.endsWith("/:id") && Object.keys(value.query).length === 0)),
  );
const installation = {
  schemaVersion: z.literal(1),
  extensionId: component,
  integrationId: component,
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/)
    .max(64),
};
const operations = z.array(operation).min(1).max(32);
const declaration = z
  .union([
    z
      .strictObject({ ...installation, setting: field, operations })
      .refine((value) => value.operations.some((op) => op.purpose === "discover")),
    z
      .strictObject({
        ...installation,
        extensionId: component.nullable(),
        sourceId: component,
        origin: z
          .string()
          .max(1024)
          .regex(/^https:\/\/[a-z\d.-]+(?::\d+)?$/i),
        operations,
      })
      .refine((value) => value.operations.every((op) => op.purpose === "query")),
  ])
  .refine(({ operations }) =>
    operations.every(
      (op, i) => !operations.some((other, j) => i !== j && matches(op.path, other.path)),
    ),
  );
export const remoteBindingsSchema = z
  .array(declaration)
  .max(16)
  .refine((rows) => new Set(rows.map((row) => row.integrationId)).size === rows.length);
export interface RemoteOwner {
  extensionId: string | null;
  integrationId: string;
  version: string;
  revision: string;
  files: readonly (readonly string[])[];
  urlKeys: readonly string[];
  staticSources?: readonly string[];
}
export type RemoteBinding = NonNullable<ReturnType<typeof resolveRemoteBinding>>;
export type RemotePurpose = z.infer<typeof operation>["purpose"];
export function resolveRemoteBinding(
  installed: RemoteOwner,
  raw: unknown,
  config: Record<string, unknown>,
) {
  const parsed = declaration.safeParse(raw);
  if (!parsed.success) return null;
  const spec = parsed.data;
  if (
    spec.extensionId !== installed.extensionId ||
    spec.integrationId !== installed.integrationId ||
    spec.version !== installed.version ||
    ("sourceId" in spec
      ? !installed.staticSources?.includes(spec.sourceId)
      : installed.staticSources !== undefined || !installed.urlKeys.includes(spec.setting)) ||
    !installed.files.some(([file]) => file === "manifest.json") ||
    !installed.files.length
  )
    return null;
  const value = "origin" in spec ? spec.origin : config[spec.setting];
  if (
    typeof value !== "string" ||
    value.length > 1024 ||
    !/^https:\/\/[a-z\d.-]+(?::\d+)?(?:\/[a-zA-Z0-9_.-]+)*\/?$/i.test(value) ||
    value.split("/").some((part) => part === "." || part === "..") ||
    !isPublicUrl(value)
  )
    return null;
  const url = new URL(value);
  if (
    ("origin" in spec && reservedProviderDestination(url)) ||
    !url.hostname.includes(".") ||
    url.hostname.endsWith(".") ||
    /\.(?:localhost|local|internal)$/.test(url.hostname)
  )
    return null;
  const base = url.href.replace(/\/$/, "");
  const identity = createHash("sha256")
    .update(
      JSON.stringify([
        installed.extensionId,
        installed.integrationId,
        installed.version,
        installed.revision,
        [...installed.files].sort(),
        base,
        {
          ...spec,
          operations: spec.operations.map((op) => ({
            ...op,
            query: Object.entries(op.query).sort(),
          })),
        },
      ]),
    )
    .digest("hex");
  return { spec, base, identity, sourceId: "sourceId" in spec ? spec.sourceId : undefined };
}

function matches(path: string, pattern: string) {
  if (!pattern.endsWith("/:id")) return path === pattern;
  const prefix = pattern.slice(0, -3);
  if (!path.startsWith(prefix)) return false;
  const record = path.slice(prefix.length);
  return /^(?:[A-Za-z0-9._~-]|:|%3[Aa]){1,384}$/.test(record) && record !== "." && record !== "..";
}
function accepts(type: z.infer<typeof parameter>, value: string): boolean {
  switch (type) {
    case "integer":
      return /^\d{1,6}$/.test(value);
    case "number":
      return /^-?\d{1,6}(?:\.\d{1,18})?$/.test(value);
    case "bbox":
      return (
        value.split(",").length === 4 &&
        value
          .split(",")
          .every(
            (part, i) => accepts("number", part) && Math.abs(Number(part)) <= (i % 2 ? 90 : 180),
          )
      );
    case "list":
      return /^[\w.,:-]{1,2048}$/.test(value);
    case "cursor":
      return /^[\w.+/=-]{1,2048}$/.test(value);
    case "time":
      return (
        value.length <= 40 && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))
      );
  }
}

export function remoteOperation(
  binding: RemoteBinding,
  url: URL,
  request: RequestFacts,
): RemotePurpose | null {
  if (
    request.scoped ||
    request.method !== "GET" ||
    request.hasBody ||
    url.hash ||
    url.username ||
    url.password ||
    url.href.length > 8192 ||
    !url.href.startsWith(binding.base + "/") ||
    [...(request.headers?.keys() ?? [])].some((name) => name !== "accept" && name !== "user-agent")
  )
    return null;
  const path = url.pathname.slice(new URL(binding.base).pathname.replace(/\/$/, "").length);
  const op = binding.spec.operations.find((item) => matches(path, item.path));
  if (!op) return null;
  for (const [key, value] of url.searchParams) {
    const type = op.query[key];
    if (
      !Object.hasOwn(op.query, key) ||
      !type ||
      url.searchParams.getAll(key).length !== 1 ||
      !accepts(type, value)
    )
      return null;
  }
  return op.purpose;
}

export function bindingId(binding: RemoteBinding, purpose: RemotePurpose) {
  return `remote.${binding.spec.integrationId}.${purpose}`;
}

export function sourceApprovalId(binding: RemoteBinding | undefined, sourceId: string) {
  return binding?.sourceId === sourceId ? bindingId(binding, "query") : sourceId;
}
