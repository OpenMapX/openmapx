"use client";

import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect } from "react";
import type { JobStreamConnection } from "./useJobEventStream";

export function useJobLogAutoScroll(
  logEndRef: RefObject<HTMLDivElement | null>,
  active: boolean,
  trigger: unknown,
): void {
  useEffect(() => {
    if (active && trigger !== undefined) {
      logEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [active, trigger, logEndRef]);
}

export function useInvalidateJobsOnStreamClose(connection: JobStreamConnection): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    // The list view still polls; refresh it once the stream reports an end
    // state so both surfaces agree without waiting for the next poll.
    if (connection === "closed") {
      void queryClient.invalidateQueries({ queryKey: ["admin", "jobs"] });
    }
  }, [connection, queryClient]);
}
