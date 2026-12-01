"use client";

import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import type { ComponentType } from "react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { importInstalledModule } from "@/extension-runtime/importInstalledModule";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { dedupeSharedMapLayers } from "./sharedIntegrationLayer";

function resolveDefault(mod: Record<string, unknown>): { default: ComponentType } {
  const Component = (mod.default ??
    Object.values(mod).find((v) => typeof v === "function")) as ComponentType;
  return { default: Component };
}

function BuiltInMapLayer({ id }: { id: string }) {
  const LazyLayer = useMemo(
    () =>
      lazy(() =>
        import(
          /* webpackChunkName: "integration-[request]" */
          `@integrations/${id}/map-layer`
        ).then(resolveDefault),
      ),
    [id],
  );

  return (
    <Suspense fallback={null}>
      <LazyLayer />
    </Suspense>
  );
}

function InstalledMapLayer({ url }: { url: string }) {
  const [Layer, setLayer] = useState<ComponentType | null>(null);

  useEffect(() => {
    let current = true;
    importInstalledModule(url).then(
      (mod) => {
        const layer = (mod as { default?: { mapLayer?: ComponentType } }).default?.mapLayer;
        if (current && layer) setLayer(() => layer);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [url]);

  return Layer ? <Layer /> : null;
}

export function MapLayerHost() {
  const registry = useIntegrationRegistry();
  const apiBase = useEnv().apiUrl.replace(/\/$/, "");

  const codeLayers = dedupeSharedMapLayers(
    registry.getWithMapLayer().filter((integration) => integration.isBuiltIn !== false),
  );
  const installedLayers = registry
    .getEnabled()
    .flatMap(({ id, files }) =>
      files?.webEntry
        ? [{ id, url: `${apiBase}/api/integration-files/${id}/${files.digest}/${files.webEntry}` }]
        : [],
    );

  if (codeLayers.length === 0 && installedLayers.length === 0) return null;

  return (
    <>
      {codeLayers.map((integration) => (
        <BuiltInMapLayer key={integration.id} id={integration.id} />
      ))}
      {installedLayers.map(({ id, url }) => (
        <InstalledMapLayer key={id} url={url} />
      ))}
    </>
  );
}
