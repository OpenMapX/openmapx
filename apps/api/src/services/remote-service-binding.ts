import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { isPublicUrl } from "@openmapx/core/http/validate-url";
import { z } from "zod";
import type { RequestFacts } from "../utils/integration-http-transport";
import { deliveringSource, reservedProviderDestination } from "./provider-operations";

const component = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const parameter = z.enum(["integer", "number", "bbox", "list", "cursor", "time", "stored"]);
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
// Use one spelling per address. No loopback, mapped IPv4, zone identifiers
// or cloud metadata endpoints. Check DNS answers again at connection time.
const privateAddress = z
  .string()
  .max(45)
  .refine((value) => {
    if (isIP(value) === 4) return /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(value);
    return (
      isIP(value) === 6 &&
      /^f[cd]/.test(value) &&
      !value.includes("%") &&
      new URL("https://[" + value + "]").hostname === "[" + value + "]" &&
      value !== "fd00:ec2::254"
    );
  });
const declaration = z
  .union([
    z
      .strictObject({
        ...installation,
        schemaVersion: z.literal(2),
        setting: field,
        operations,
        auth: z.literal("proxy-bearer"),
        network: z.enum(["private", "public"]),
        privateAddresses: z.array(privateAddress).max(8),
      })
      .refine(
        (value) =>
          value.operations.some((op) => op.purpose === "discover") &&
          (value.network === "private") === value.privateAddresses.length > 0 &&
          new Set(value.privateAddresses).size === value.privateAddresses.length,
      ),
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
export function declarationDigest(spec: z.infer<typeof declaration>) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...spec,
        operations: spec.operations.map((op) => ({
          ...op,
          query: Object.entries(op.query).sort(),
        })),
      }),
    )
    .digest("hex");
}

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
  const isPrivate = spec.schemaVersion === 2 && spec.network === "private";
  if (
    typeof value !== "string" ||
    value.length > 1024 ||
    !/^https:\/\/[a-z\d.-]+(?::\d+)?(?:\/[a-zA-Z0-9_.-]+)*\/?$/i.test(value) ||
    value.split("/").some((part) => part === "." || part === "..") ||
    (!isPrivate && !isPublicUrl(value))
  )
    return null;
  const url = URL.parse(value);
  if (!url) return null;
  if (spec.schemaVersion === 2 && (url.port === "0" || reservedProviderDestination(url)))
    return null;
  if (
    isPrivate &&
    isIP(url.hostname) &&
    (!value.startsWith("https://" + url.hostname) ||
      spec.privateAddresses.length !== 1 ||
      spec.privateAddresses[0] !== url.hostname)
  )
    return null;
  if (
    ("origin" in spec && reservedProviderDestination(url)) ||
    !url.hostname.includes(".") ||
    url.hostname.endsWith(".") ||
    (isPrivate
      ? /\.localhost$/.test(url.hostname)
      : /\.(?:localhost|local|internal)$/.test(url.hostname))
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
  return {
    spec,
    base,
    identity,
    bindingKey: identity,
    generation: undefined as string | undefined,
    sourceId: "sourceId" in spec ? spec.sourceId : undefined,
  };
}

/** The vault key identifies the installation and endpoint. Approvals and
 * discovered sources also depend on a particular write to that vault row. */
export function activateBinding(binding: RemoteBinding, generation: string): RemoteBinding {
  const identity = createHash("sha256")
    .update(JSON.stringify([binding.bindingKey, generation]))
    .digest("hex");
  return { ...binding, generation, identity };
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
    case "stored":
      return value === "stored";
    case "cursor":
      // The server that gave it out reads it, and may change its form. Only the whole address is bounded.
      return value.length > 0;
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

/** The approval that covers a source: its binding's, its own or that of the service delivering it. */
export function sourceApprovalId(binding: RemoteBinding | undefined, sourceId: string) {
  return binding?.sourceId === sourceId ? bindingId(binding, "query") : deliveringSource(sourceId);
}
