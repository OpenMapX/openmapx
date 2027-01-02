import { isPlatformEndpointId } from "@openmapx/core/utils/platform-endpoints";
import {
  asksProvider,
  type IntegrationDataSource,
  type LoadedIntegration,
  sourceConfigured,
} from "@openmapx/integration-framework";
import { type EngineIntegration, resolveEngine } from "../utils/engine-endpoints";
import { sourceAllowed } from "./provider-access";

type Owner = Pick<LoadedIntegration, "config" | "id" | "isBuiltIn" | "manifest" | "strings">;

/** Whether the integration asks this source with its current settings. */
export function asksWithCurrentSettings(
  owner: EngineIntegration,
  source: Pick<IntegrationDataSource, "requiredConfigKeys" | "sourceId">,
): boolean {
  return (
    sourceConfigured(source, owner.config ?? {}) &&
    // A hosted platform endpoint such as Transitous is only asked while selected.
    (!owner.isBuiltIn ||
      !isPlatformEndpointId(source.sourceId) ||
      resolveEngine(owner, source.sourceId) !== null)
  );
}

/**
 * The providers an integration contacts once it is switched on, for the
 * administrator who decides about the switch. An installed extension's browser
 * code can also contact one directly. The suppliers of a runtime catalogue are
 * credits: the extension's service or the entered server gets the requests.
 */
export function integrationRecipients(owner: Owner): IntegrationDataSource[] {
  const catalogue = !owner.isBuiltIn && owner.manifest.runtimeDataSources === true;
  return (owner.manifest.dataSources ?? []).filter(
    (source) =>
      (!catalogue && asksProvider(source)) ||
      (!owner.isBuiltIn &&
        (source.endUserExposure === "direct" || source.endUserExposure === "mixed")),
  );
}

/** Whether a recipient is asked, and if not, why. */
export function recipientState(
  owner: Owner,
  source: Pick<IntegrationDataSource, "requiredConfigKeys" | "sourceId">,
): "active" | "unconfigured" | "excluded" {
  if (!sourceAllowed(source.sourceId)) return "excluded";
  return asksWithCurrentSettings(owner, source) ? "active" : "unconfigured";
}

/** What each recipient is sent, in every language the integration describes it in. */
export function sentTo(owner: Owner, sourceId: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(owner.strings ?? {}).flatMap(([locale, catalogue]) => {
      const sources = (catalogue as { dataSources?: Record<string, { dataSent?: unknown }> })
        .dataSources;
      const text = sources?.[sourceId]?.dataSent;
      return typeof text === "string" && text ? [[locale, text]] : [];
    }),
  );
}
