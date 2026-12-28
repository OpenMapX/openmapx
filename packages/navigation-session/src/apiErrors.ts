import { isApiClientError } from "@openmapx/core/navigation/api";

/** A 426 alone does not say whether the app or server needs an update. */
export function isUpdateRequired(error: unknown): boolean {
  return isApiClientError(error) && error.status === 426;
}
