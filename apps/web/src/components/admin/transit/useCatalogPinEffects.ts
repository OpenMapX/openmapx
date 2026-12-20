"use client";

import { type RefObject, useEffect, useRef } from "react";
import { transitPinExecutionPending } from "@/lib/admin/transitPinHooks";

export function useMountedRef(): RefObject<boolean> {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

export function useCatalogPinAnnouncement(
  execution:
    | (Parameters<typeof transitPinExecutionPending>[0] & {
        id: string;
        status: string;
        result?: { kind?: string; outcome?: string; status?: string } | null;
      })
    | undefined,
  onActivated: () => void,
  onValidationPassed: () => void,
): void {
  const announced = useRef<string | null>(null);
  const onActivatedRef = useRef(onActivated);
  onActivatedRef.current = onActivated;
  const onValidationPassedRef = useRef(onValidationPassed);
  onValidationPassedRef.current = onValidationPassed;

  useEffect(() => {
    if (!execution || transitPinExecutionPending(execution) || announced.current === execution.id) {
      return;
    }
    announced.current = execution.id;
    if (
      execution.status === "succeeded" &&
      execution.result?.kind === "catalog.activate" &&
      execution.result.outcome === "activated"
    ) {
      onActivatedRef.current();
    } else if (
      execution.status === "succeeded" &&
      execution.result?.kind === "catalog.validate" &&
      execution.result.status === "passed"
    ) {
      onValidationPassedRef.current();
    }
  }, [execution]);
}
