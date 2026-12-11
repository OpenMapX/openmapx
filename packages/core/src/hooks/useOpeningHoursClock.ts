import { useEffect, useState } from "react";
import { serverNow, subscribeServerClock } from "../api/serverClock";

/**
 * Rerenders mounted hours consumers even when an offline cache object is
 * unchanged. The time is the server's, since the verdicts it is compared with
 * carry server-clock deadlines; a new measurement of that clock rerenders
 * at once, so an answer that corrects it is not judged by the old estimate.
 */
export function useOpeningHoursClock(): number {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    const tick = () => setNow(serverNow());
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") tick();
    }, 15_000);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    const unsubscribe = subscribeServerClock(tick);
    // A measurement may have landed between the first render and this effect.
    tick();
    return () => {
      unsubscribe();
      clearInterval(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return now;
}
