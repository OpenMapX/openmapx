"use client";

import { mapConfigSchema } from "@openmapx/core/map-config";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { buildClientEnv, type ClientEnv, withdrawHostedSources } from "./env";

const REFRESH_MS = 60_000;
/** While the server does not answer, so a hosted map returns soon after it does. */
const RETRY_MS = 10_000;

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
    let request: AbortController | undefined;
    let timer = window.setTimeout(
      refresh,
      config.basemapUnavailable === "unconfirmed" ? RETRY_MS : REFRESH_MS,
    );
    async function refresh() {
      window.clearTimeout(timer);
      if (document.hidden) return;
      // Several events can come at once; the last one has the current connection.
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      let fresh: ClientEnv | undefined;
      try {
        const response = await fetch(`${config.apiUrl}/api/map-config`, {
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        });
        if (response.ok)
          fresh = buildClientEnv(mapConfigSchema.parse(await response.json()), runtime);
      } catch {
        // A failed refresh withdraws hosted sources until the API recovers.
      }
      if (signal.aborted) return;
      timer = window.setTimeout(refresh, fresh ? REFRESH_MS : RETRY_MS);
      setCurrent((prev) => {
        const next = fresh ?? withdrawHostedSources(prev);
        return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
      });
    }
    window.addEventListener("online", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      request?.abort();
      window.clearTimeout(timer);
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
