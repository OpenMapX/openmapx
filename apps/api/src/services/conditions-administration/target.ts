import type {
  ConditionsAdministration,
  ConditionsAdministrationState,
} from "@openmapx/core/api-contracts";
import type { ConditionsAdministrationTarget } from "@openmapx/core/conditions-administration";
import { services as coreServices } from "@openmapx/core/server";
import { readServiceSecretFile } from "@openmapx/core/service-secret-files";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { installedExtension } from "../../db/schema";
import { readCurrentExtensionSettingRows } from "../extension-setting-rows";
import { managedComponentValues } from "../extension-settings";
import { getServiceRegistry } from "../service-registry";

const {
  CONDITIONS_ADMINISTRATION,
  CONDITIONS_ADMINISTRATION_URL,
  CONDITIONS_READER_URL,
  conditionsAdministrationGap,
} = coreServices;
const TOKEN_FILE_ENV = "CONDITIONS_ADMINISTRATION_TOKEN_FILE";

/** The address the map reads instead, as an administrator entered it, without a query or login. */
function shownEndpoint(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const { origin, pathname } = new URL(value);
    return `${origin}${pathname === "/" ? "" : pathname}`;
  } catch {
    return undefined;
  }
}

function readToken(): string | null {
  const path = process.env[TOKEN_FILE_ENV]?.trim();
  if (!path) return null;
  try {
    return readServiceSecretFile(path, "Conditions administration token");
  } catch {
    return null;
  }
}

/**
 * Whether this host administers the conditions service installed on it, and the
 * service to call when it does. Read afresh for every request, because an
 * installation, an update or a changed setting does not restart the API.
 */
export async function readConditionsAdministration(): Promise<{
  view: ConditionsAdministration;
  target: ConditionsAdministrationTarget | null;
}> {
  const { extensionId, serviceId, heavyServiceId, settings } = CONDITIONS_ADMINISTRATION;
  const [[extension], rows] = await Promise.all([
    db
      .select({ enabled: installedExtension.enabled, version: installedExtension.installedVersion })
      .from(installedExtension)
      .where(eq(installedExtension.id, extensionId)),
    readCurrentExtensionSettingRows(),
  ]);
  const own = rows.filter((row) => row.extensionId === extensionId);
  const instanceId = managedComponentValues(own, `service:${serviceId}`, false)[
    settings.instanceId
  ];
  const remoteEndpoint = shownEndpoint(
    managedComponentValues(own, `integration:${extensionId}`, false).remoteEndpoint,
  );
  const services = getServiceRegistry().list();
  const heavy = services.find(
    ({ manifest, extension: owner }) => manifest.id === heavyServiceId && owner?.id === extensionId,
  );
  const gap = conditionsAdministrationGap(services);
  const token = gap === null ? readToken() : null;

  const state = ((): ConditionsAdministrationState => {
    if (!extension) return "not_installed";
    if (!extension.enabled) return "disabled";
    if (gap === "not_installed" || gap === "service_off")
      // Another operator's server is administered there, never from here.
      return remoteEndpoint ? "remote" : "service_off";
    if (gap !== null) return gap;
    return token && instanceId ? "ready" : "not_provisioned";
  })();
  return {
    view: {
      state,
      serviceId,
      heavy: {
        serviceId: heavyServiceId,
        state: !heavy ? "not_installed" : heavy.enabled ? "enabled" : "off",
      },
      ...(extension ? { version: extension.version } : {}),
      ...(extension && instanceId ? { instanceId } : {}),
      ...(extension && remoteEndpoint ? { remoteEndpoint } : {}),
    },
    target:
      state === "ready" && token && instanceId
        ? {
            baseUrl: CONDITIONS_ADMINISTRATION_URL,
            readerUrl: CONDITIONS_READER_URL,
            token,
            instanceId,
          }
        : null,
  };
}
