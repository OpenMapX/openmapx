"use client";

import { type RefObject, useEffect, useRef } from "react";

interface MigrationScope {
  apiUrl: string;
  actorId: string | null | undefined;
  storageKey: string;
}

export function useMigrationScopeLifecycle(options: {
  apiUrl: string;
  actorId: string | null | undefined;
  storageKey: string;
  controller: RefObject<AbortController | null>;
  epoch: RefObject<number>;
  onScopeChange: (scope: MigrationScope) => void;
}): void {
  const { apiUrl, actorId, storageKey, controller, epoch, onScopeChange } = options;
  const onScopeChangeRef = useRef(onScopeChange);
  onScopeChangeRef.current = onScopeChange;

  useEffect(() => {
    onScopeChangeRef.current({ apiUrl, actorId, storageKey });
    return () => {
      epoch.current++;
      controller.current?.abort();
    };
  }, [apiUrl, actorId, storageKey, controller, epoch]);
}
