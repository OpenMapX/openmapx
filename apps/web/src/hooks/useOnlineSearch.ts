"use client";

import { API_ENDPOINTS, apiClient, type SearchResult } from "@openmapx/core";
import { useEffect, useRef, useState } from "react";

// One request per deliberate action. Its results live only as long as the
// dropdown for this exact input. No retries, shared cache or map coordinates.
export function useOnlineSearch(query: string, lang: string) {
  const [results, setResults] = useState<SearchResult[] | "pending" | "failed">();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function search() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setResults("pending");
    try {
      const rows = await apiClient.get<SearchResult[]>(
        API_ENDPOINTS.geocode,
        { q: query, lang, online: "overpass.ch" },
        { signal: controller.signal },
      );
      if (!controller.signal.aborted) setResults(rows);
    } catch {
      if (!controller.signal.aborted) setResults("failed");
    } finally {
      active.current = null;
    }
  }
  return { results, search };
}
