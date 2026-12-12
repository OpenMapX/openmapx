import { assertAllowedGitUrl, services as coreServices } from "@openmapx/core/server";

/** A setting in the job payload: a non-secret value in clear, or a secret one sealed for its row. */
export type ExtensionInstallSetting =
  | { key: string; value: string }
  | {
      key: string;
      sealed: { ciphertext: string; iv: string; tag: string; keyVersion: number };
    };

export interface ExtensionInstallPayload extends Record<string, unknown> {
  manifest: coreServices.ExtensionManifest;
  sourceUrl?: string;
  catalogUrl?: string;
  sourceTrust: "built-in" | "verified" | "community";
  actorId?: string;
  /** The fingerprint of the review the administrator confirmed. */
  confirmation?: string;
  settings?: ExtensionInstallSetting[];
  /** Absent means true for an update: back up before the update changes anything. */
  backup?: boolean;
}

export class InvalidExtensionInstallPayloadError extends Error {
  override readonly name = "InvalidExtensionInstallPayloadError";

  constructor() {
    super("Invalid extension install payload");
  }
}

const BASE64 = /^[A-Za-z0-9+/_=-]{1,32768}$/;

function sealedValue(
  value: unknown,
): Extract<ExtensionInstallSetting, { sealed: unknown }>["sealed"] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { ciphertext, iv, tag, keyVersion, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (
    typeof ciphertext !== "string" ||
    typeof iv !== "string" ||
    typeof tag !== "string" ||
    !BASE64.test(ciphertext) ||
    !BASE64.test(iv) ||
    !BASE64.test(tag) ||
    typeof keyVersion !== "number" ||
    !Number.isSafeInteger(keyVersion) ||
    keyVersion < 0
  )
    return null;
  return { ciphertext, iv, tag, keyVersion };
}

/**
 * The settings of a payload: each key once, with exactly one of a clear value
 * or a sealed one. An entry that carries both, or neither, is dropped; the
 * install then finds the setting missing and says so.
 */
function normalizedSettings(raw: unknown): ExtensionInstallSetting[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const settings: ExtensionInstallSetting[] = [];
  for (const entry of raw.slice(0, 256)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { key, value, sealed } = entry as Record<string, unknown>;
    if (
      typeof key !== "string" ||
      key.length > coreServices.EXTENSION_CONFIG_KEY_MAX_LENGTH ||
      !coreServices.EXTENSION_CONFIG_KEY_PATTERN.test(key) ||
      seen.has(key)
    )
      continue;
    const hasValue = value !== undefined;
    const hasSealed = sealed !== undefined;
    if (hasValue === hasSealed) continue;
    if (hasValue) {
      if (typeof value !== "string" || value.length > 16_384) continue;
      settings.push({ key, value });
    } else {
      const parsed = sealedValue(sealed);
      if (!parsed) continue;
      settings.push({ key, sealed: parsed });
    }
    seen.add(key);
  }
  return settings;
}

export function normalizeExtensionInstallPayload(
  payload: Record<string, unknown>,
): ExtensionInstallPayload {
  const parsed = coreServices.extensionManifestSchema.safeParse(payload.manifest);
  if (!parsed.success) throw new InvalidExtensionInstallPayloadError();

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
      throw new InvalidExtensionInstallPayloadError();
    const catalogUrl =
      payload.catalogUrl === undefined
        ? undefined
        : coreServices.canonicalExtensionLocator(payload.catalogUrl);
    const sourceTrust =
      payload.sourceTrust === "built-in" || payload.sourceTrust === "verified"
        ? payload.sourceTrust
        : "community";
    const settings = normalizedSettings(payload.settings);
    return {
      manifest,
      ...(sourceUrl === undefined ? {} : { sourceUrl }),
      ...(catalogUrl === undefined ? {} : { catalogUrl }),
      sourceTrust,
      ...(typeof payload.actorId === "string" ? { actorId: payload.actorId } : {}),
      ...(typeof payload.confirmation === "string" && /^[a-f0-9]{64}$/.test(payload.confirmation)
        ? { confirmation: payload.confirmation }
        : {}),
      ...(settings && settings.length > 0 ? { settings } : {}),
      ...(typeof payload.backup === "boolean" ? { backup: payload.backup } : {}),
    };
  } catch {
    throw new InvalidExtensionInstallPayloadError();
  }
}
