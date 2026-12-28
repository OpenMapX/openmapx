import { useEffect, useEffectEvent } from "react";

let closeOpenCard: (() => void) | null = null;

/**
 * For cards that share one place on the map: closes the one that is open when
 * another appears, so they never cover each other.
 */
export function useOnlyOpenCard(onClose: () => void): void {
  const close = useEffectEvent(onClose);
  useEffect(() => {
    closeOpenCard?.();
    const closeThis = () => close();
    closeOpenCard = closeThis;
    return () => {
      if (closeOpenCard === closeThis) closeOpenCard = null;
    };
  }, []);
}
