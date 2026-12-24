"use client";

import { useEffect, useRef, useState } from "react";
import { openBackLayer } from "./backNavigation";

/**
 * Lets the system Back gesture dismiss a transient surface while it is open.
 *
 * `onBack` should close the surface exactly like its own close control. When
 * the surface closes any other way, its entry stays behind and a later Back
 * steps over it (see backNavigation). An owner that ignores `onBack` and stays
 * open simply loses the entry: the next Back then goes past it rather than
 * being trapped.
 *
 * With `refuse`, Back does nothing for now and the entry comes back, so that a
 * surface which cannot close while it works does not let Back through to what
 * is underneath.
 */
export function useBackDismiss(active: boolean, onBack: () => void, refuse = false): void {
  const [refusals, setRefusals] = useState(0);
  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = refuse ? () => setRefusals((count) => count + 1) : onBack;
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: a refused Back used up the entry, so a new one is opened.
  useEffect(() => {
    if (!active) return;
    const layer = openBackLayer(() => onBackRef.current());
    return () => layer.release();
  }, [active, refusals]);
}
