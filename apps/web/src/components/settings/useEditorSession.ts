"use client";

import { useEffect, useRef } from "react";

/**
 * Tracks a monotonically increasing editor session token that automatically
 * advances on unmount so in-flight async mutations cannot update state after
 * the editor is replaced, closed, or unmounted.
 */
export function useEditorSession() {
  const sessionRef = useRef(0);

  useEffect(
    () => () => {
      sessionRef.current += 1;
    },
    [],
  );

  return {
    current: () => sessionRef.current,
    advance: () => {
      sessionRef.current += 1;
      return sessionRef.current;
    },
  };
}
