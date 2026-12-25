"use client";

import { useMemo } from "react";
import { useEnv } from "./EnvProvider";
import { type BasemapEnv, basemapEnvOf } from "./env";

/**
 * The part of the environment a basemap style is built from. The object stays
 * the same until one of those values changes, so a refresh of an unrelated
 * setting is no reason to load a style again.
 */
export function useBasemapEnv(): BasemapEnv {
  const env = useEnv();
  const snapshot = useMemo(() => JSON.stringify(basemapEnvOf(env)), [env]);
  return useMemo(() => JSON.parse(snapshot) as BasemapEnv, [snapshot]);
}
