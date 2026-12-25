"use client";

import { mapConfigSchema } from "@openmapx/core/map-config";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { buildClientEnv, type ClientEnv, withdrawHostedSources } from "./env";

const EnvContext = createContext<ClientEnv | null>(null);

export function EnvProvider({ config, children }: { config: ClientEnv; children: ReactNode }) {
  const parent = useContext(EnvContext);
  const [current, setCurrent] = useState(config);
  useEffect(() => {
    setCurrent(config);
    if (parent || config.localQueriesOnly === undefined) return;
    const runtime = {
      NEXT_PUBLIC_API_URL: config.apiUrl,
      NEXT_PUBLIC_TRAFFIC_MIN_ZOOM: config.trafficMinZoom?.toString(),
      NEXT_PUBLIC_TILES_URL: config.legacyTileOverride ? "suspended" : "",
    };
    let generation = 0;
    async function refresh() {
      if (document.hidden) return;
      const version = ++generation;
      let fresh: ClientEnv | undefined;
      try {
        const response = await fetch(`${config.apiUrl}/api/map-config`, {
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(2000),
        });
        if (response.ok)
          fresh = buildClientEnv(mapConfigSchema.parse(await response.json()), runtime);
      } catch {
        // A failed refresh withdraws hosted sources until the API recovers.
      }
      if (version !== generation) return;
      setCurrent((prev) => {
        const next = fresh ?? withdrawHostedSources(prev);
        return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
      });
    }
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener("online", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      generation++;
      window.clearInterval(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [config, parent]);
  return <EnvContext.Provider value={current}>{children}</EnvContext.Provider>;
}

export function useOptionalEnv(): ClientEnv | null {
  return useContext(EnvContext);
}

export function useEnv(): ClientEnv {
  const ctx = useOptionalEnv();
  if (!ctx) throw new Error("useEnv must be used within EnvProvider");
  return ctx;
}
