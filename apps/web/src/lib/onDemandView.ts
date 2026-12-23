import { type ComponentType, useCallback, useEffect, useState } from "react";

/** A component whose code is fetched on first use and then rendered without waiting. */
export interface OnDemandView<Props extends object> {
  /** The component, once a load has finished. */
  current: () => ComponentType<Props> | null;
  /** Rejects when the code cannot be fetched; the next call tries again. */
  load: () => Promise<ComponentType<Props>>;
}

export function onDemandView<Props extends object>(
  importView: () => Promise<ComponentType<Props>>,
): OnDemandView<Props> {
  let loaded: ComponentType<Props> | null = null;
  return {
    current: () => loaded,
    load: async () => {
      loaded ??= await importView();
      return loaded;
    },
  };
}

/**
 * The view's component, fetched on mount when it is not here yet. Unlike
 * `React.lazy`, which keeps a failed load for good, a failed fetch is reported,
 * can be repeated, and is repeated when the connection returns. For code the
 * user cannot do without; use `lazy` where rendering nothing is acceptable.
 */
export function useOnDemandView<Props extends object>(
  view: OnDemandView<Props>,
): { View: ComponentType<Props> | null; failed: boolean; retry: () => void } {
  const [View, setView] = useState(() => view.current());
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    view.load().then(
      (loaded) => setView(() => loaded),
      () => setFailed(true),
    );
  }, [view]);

  useEffect(() => {
    if (!View) load();
  }, [View, load]);

  useEffect(() => {
    if (!failed) return;
    window.addEventListener("online", load);
    return () => window.removeEventListener("online", load);
  }, [failed, load]);

  return { View, failed, retry: load };
}
