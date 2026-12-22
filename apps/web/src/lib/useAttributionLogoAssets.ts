"use client";

import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import type { AttributionLogoRef } from "@openmapx/core/attribution";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import type { AttributionLogo } from "@openmapx/mobility-core/licensing";
import { useCallback } from "react";
import { integrationFilesBase } from "@/extension-runtime/integrationFiles";
import { useOptionalEnv } from "@/integration-api/runtime/EnvProvider";
import { ATTRIBUTION_LOGO_ASSETS } from "./attributionCredits";

export interface AttributionLogoAsset {
  src: string;
  darkSrc?: string;
  name: string;
  href: string;
}

const SOURCE_PREFIX = "source:";
const LOGO_ASSET_MAX_LENGTH = 256;
const LOGO_ASSET_EXTENSION = /\.(?:svg|png|webp)$/;

/**
 * The browser repeats the part of the manifest rule that keeps the path a
 * file under the integration's own `assets/`, so a payload that slipped past
 * the API still cannot point a logo at its code or elsewhere.
 */
function isLogoAssetPath(path: string): boolean {
  if (path.length > LOGO_ASSET_MAX_LENGTH || !LOGO_ASSET_EXTENSION.test(path)) return false;
  const segments = path.split("/");
  return (
    segments[0] === "assets" &&
    segments.length > 1 &&
    segments.every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

/** A reviewed host asset by its id; any other reference resolves to nothing. */
export function hostAttributionLogo(ref: AttributionLogoRef): AttributionLogoAsset | undefined {
  return Object.hasOwn(ATTRIBUTION_LOGO_ASSETS, ref)
    ? ATTRIBUTION_LOGO_ASSETS[ref as AttributionLogo]
    : undefined;
}

/**
 * A host asset by its reviewed id, or a source's logo built by the host from
 * the supplying integration's id, current files digest and validated path:
 * never a URL the integration supplies. The supplier is the first enabled
 * integration that declares the source, the one whose declaration the
 * registry's `findDataSource` uses; a later declarer of the same source id
 * never brands that supplier's credits.
 */
export function resolveAttributionLogo(
  ref: AttributionLogoRef,
  integrations: readonly IntegrationMetadata[],
  apiBase: string,
): AttributionLogoAsset | undefined {
  if (!ref.startsWith(SOURCE_PREFIX)) return hostAttributionLogo(ref);
  const sourceId = ref.slice(SOURCE_PREFIX.length);
  for (const integration of integrations) {
    if (!integration.enabled) continue;
    const source = integration.dataSources?.find((candidate) => candidate.sourceId === sourceId);
    if (!source) continue;
    if (!integration.files || !source.logoAsset || !isLogoAssetPath(source.logoAsset)) {
      return undefined;
    }
    const path = source.logoAsset.split("/").map(encodeURIComponent).join("/");
    return {
      src: `${integrationFilesBase(apiBase, integration.id, integration.files.digest)}/${path}`,
      name: source.name,
      href: source.url,
    };
  }
  return undefined;
}

/** Resolves logo references against the integrations the page currently has. */
export function useAttributionLogoAssets(): (
  ref: AttributionLogoRef,
) => AttributionLogoAsset | undefined {
  const registry = useIntegrationRegistry();
  const apiBase = useOptionalEnv()?.apiUrl ?? "";
  return useCallback(
    (ref: AttributionLogoRef) => resolveAttributionLogo(ref, registry.getAll(), apiBase),
    [registry, apiBase],
  );
}

/**
 * The resolvable references once each, deduplicated only when the image, accessible name and link agree.
 */
export function resolveAttributionLogos(
  refs: readonly AttributionLogoRef[],
  resolve: (ref: AttributionLogoRef) => AttributionLogoAsset | undefined,
): { ref: AttributionLogoRef; asset: AttributionLogoAsset }[] {
  const seen = new Set<string>();
  const resolved: { ref: AttributionLogoRef; asset: AttributionLogoAsset }[] = [];
  for (const ref of refs) {
    const asset = resolve(ref);
    if (!asset) continue;
    const key = JSON.stringify([asset.src, asset.darkSrc, asset.name, asset.href]);
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push({ ref, asset });
  }
  return resolved;
}
