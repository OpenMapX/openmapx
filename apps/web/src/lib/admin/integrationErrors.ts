import { ApiClientError } from "@openmapx/core";
import * as sdk from "@openmapx/core/api-admin-sdk";
import { AdminRequestError } from "./adminRequestError";

/** A refusal or revision conflict ends this attempt, even if a later change
 * replaced a saved value. Keep the key for uncertain outcomes such as HTTP 503. */
export function bindingOrCredentialRefused(error: unknown): boolean {
  return (
    error instanceof AdminRequestError &&
    error.cause instanceof ApiClientError &&
    (error.cause.status === 400 || error.cause.status === 409)
  );
}

/** Display only declared, validated failure fields; never stringify a response or its evidence. */
export function integrationErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof ApiClientError)) return fallback;
  const validation = sdk.adminIntegrationValidationErrorSchema.safeParse(error.payload);
  if (validation.success)
    return (
      validation.data.errors
        .slice(0, 8)
        .map((s) => s.slice(0, 512))
        .join("; ") || fallback
    );
  const vault = sdk.adminIntegrationVaultUnavailableSchema.safeParse(error.payload);
  if (vault.success) return `${vault.data.error.slice(0, 512)}. ${vault.data.hint.slice(0, 512)}`;
  return sdk.adminErrorMessage(error, fallback);
}
