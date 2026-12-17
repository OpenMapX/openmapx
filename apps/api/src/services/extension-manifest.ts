import { assertAllowedGitUrl, services as coreServices } from "@openmapx/core/server";

export interface ExtensionSource extends Record<string, unknown> {
  manifest: coreServices.ExtensionManifest;
  sourceUrl?: string;
  catalogUrl?: string;
  sourceTrust: "built-in" | "verified" | "community";
}

export class InvalidExtensionSourceError extends Error {
  override readonly name = "InvalidExtensionSourceError";

  constructor() {
    super("Invalid extension source");
  }
}

export function normalizeExtensionSource(payload: Record<string, unknown>): ExtensionSource {
  const parsed = coreServices.extensionManifestSchema.safeParse(payload.manifest);
  if (!parsed.success) throw new InvalidExtensionSourceError();

  try {
    const manifest: coreServices.ExtensionManifest = {
      ...parsed.data,
      services: parsed.data.services?.map((service) => ({
        ...service,
        repo: assertAllowedGitUrl(service.repo).canonical,
      })),
      integrations: parsed.data.integrations?.map((integration) => ({
        ...integration,
        artifact: coreServices.canonicalExtensionLocator(integration.artifact),
      })),
    };
    const sourceUrl =
      typeof payload.sourceUrl === "string"
        ? coreServices.canonicalExtensionLocator(payload.sourceUrl)
        : undefined;
    if (payload.catalogUrl !== undefined && typeof payload.catalogUrl !== "string")
      throw new InvalidExtensionSourceError();
    const catalogUrl =
      payload.catalogUrl === undefined
        ? undefined
        : coreServices.canonicalExtensionLocator(payload.catalogUrl);
    const sourceTrust =
      payload.sourceTrust === "built-in" || payload.sourceTrust === "verified"
        ? payload.sourceTrust
        : "community";
    return {
      manifest,
      ...(sourceUrl === undefined ? {} : { sourceUrl }),
      ...(catalogUrl === undefined ? {} : { catalogUrl }),
      sourceTrust,
    };
  } catch {
    throw new InvalidExtensionSourceError();
  }
}
