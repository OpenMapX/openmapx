export { validateConfigBody } from "@openmapx/core/configuration-values";

/**
 * Lightweight per-property validator + introspection helpers for the
 * JSON-Schema-shaped manifest `configSchema` block used by both integrations
 * and services.
 *
 * Supports the JSON Schema subset emitted by integration manifests:
 * - scalar, array, and object types
 * - enum / const / oneOf / allOf / if-then-else
 * - required and additionalProperties
 * - string, numeric, and collection bounds
 * - nested URL validation
 * - `x-openmapx-secret: true` (must be set via credentials API, not config)
 *
 * The validator returns an `{ updates, errors }` pair; callers persist updates
 * only when errors is empty.
 */

import { type CredentialSetup, readCredentialSetup } from "@openmapx/integration-framework";

/** Walk into the `properties` block of a configSchema (the manifest may nest it under `properties` or omit the wrapping object). */
function configSchemaProperties(
  configSchema: Record<string, unknown> | undefined,
): Record<string, Record<string, unknown>> {
  if (!configSchema) return {};
  return (configSchema.properties ?? configSchema) as Record<string, Record<string, unknown>>;
}

export interface SecretFieldDescriptor {
  key: string;
  title: string;
  description?: string;
  sharedSecretName?: string;
  /** Operator "how to obtain this key" guidance from `x-openmapx-setup`. */
  setup?: CredentialSetup;
}

/**
 * Extract fields marked `x-openmapx-secret: true` from a configSchema. These
 * must be persisted through the credentials vault rather than the regular
 * config table — `validateConfigBody` rejects them when `rejectSecrets` is
 * true.
 */
export function getSecretFields(
  configSchema: Record<string, unknown> | undefined,
): SecretFieldDescriptor[] {
  const result: SecretFieldDescriptor[] = [];
  for (const [key, def] of Object.entries(configSchemaProperties(configSchema))) {
    if (key === "type" || key === "properties" || !def || typeof def !== "object") continue;
    if (def["x-openmapx-secret"] === true) {
      result.push({
        key,
        title: (def.title as string) ?? key,
        description: def.description as string | undefined,
        sharedSecretName: def["x-openmapx-sharedSecretName"] as string | undefined,
        setup: readCredentialSetup(def),
      });
    }
  }
  return result;
}
