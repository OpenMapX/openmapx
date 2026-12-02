import type { IntegrationsResponse } from "@openmapx/core/api-contracts";

/**
 * The fixture server's `/api/integrations` answer with one installed
 * integration whose browser bundle is the hand-written one under
 * `fixtures/installed-ui/`.
 */
export function installedUiPayload(): IntegrationsResponse {
  return {
    integrations: [
      {
        id: "proof",
        name: "Proof",
        enabled: true,
        isBuiltIn: false,
        domains: ["map-overlay"],
        frontend: { mapLayer: true },
        files: { digest: "a".repeat(64), webEntry: "dist/web/index.mjs", messageLocales: [] },
      },
    ],
    frameworkStrings: {},
    disclosures: [],
    safeMode: false,
    revision: "0".repeat(64),
  };
}
