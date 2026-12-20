"use client";

import { useEffect, useRef } from "react";

export function useOperationHashSelection(
  operationIds: readonly string[],
  onSelect: (id: string) => void,
): void {
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    const reveal = () => {
      const id = window.location.hash.slice("#operation-".length);
      if (window.location.hash.startsWith("#operation-") && operationIds.includes(id)) {
        onSelectRef.current(id);
      }
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, [operationIds]);
}
