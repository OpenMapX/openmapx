import type { AiSearchDisclosure } from "../api/contracts/runtime-metadata";

/**
 * Canonical input for the cloudScope digest in a search-nlp parse.
 * Both ends derive this from the current user and public disclosure. The
 * digest identifies the choice without persisting an account ID on device.
 */
export function nlpCloudScopeInput(userId: string | null, disclosure: AiSearchDisclosure): string {
  return JSON.stringify([
    1,
    userId,
    disclosure.cloudConsentRequired,
    disclosure.cloudRequiresSignIn ?? false,
    disclosure.cloudProviderLabels,
    disclosure.cloudProcessors.map(({ id, name, countryCode, privacyUrl }) => [
      id,
      name,
      countryCode,
      privacyUrl,
    ]),
  ]);
}
