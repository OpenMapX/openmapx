"use client";

import type { CoverageRegionsResponse, CoverageReport } from "@openmapx/core/coverage";
import { useEffect, useRef } from "react";
import type { CoverageRequestError } from "@/lib/admin/coverageHooks";
import { createManagedTimeout } from "@/lib/timers";

interface CoveragePageSyncOptions {
  regionParam: string;
  snapshotId: string | undefined;
  regionsData: CoverageRegionsResponse | undefined;
  regionsError: unknown;
  reportData: CoverageReport | undefined;
  reportFetching: boolean;
  reportIsError: boolean;
  reportError: unknown;
  updateParams: (changes: Record<string, string | null | undefined>) => void;
  resetRevision: () => void;
  onSnapshotExpired: () => void;
  onDeadlineReached: () => void;
}

export function useCoveragePageEffects({
  regionParam,
  snapshotId,
  regionsData,
  regionsError,
  reportData,
  reportFetching,
  reportIsError,
  reportError,
  updateParams,
  resetRevision,
  onSnapshotExpired,
  onDeadlineReached,
}: CoveragePageSyncOptions): void {
  const handledExpiry = useRef<unknown>(null);
  const onSnapshotExpiredRef = useRef(onSnapshotExpired);
  onSnapshotExpiredRef.current = onSnapshotExpired;
  const onDeadlineReachedRef = useRef(onDeadlineReached);
  onDeadlineReachedRef.current = onDeadlineReached;

  useEffect(() => {
    if (!regionParam && regionsData?.regions[0]) {
      const preferred =
        regionsData.regions.find((row) => row.region.kind !== "unassigned") ??
        regionsData.regions[0];
      updateParams({ regionId: preferred.region.key, offset: "0" });
    }
  }, [regionParam, regionsData, updateParams]);

  useEffect(() => {
    if (reportData && !reportFetching && !reportIsError && reportData.snapshotId !== snapshotId) {
      updateParams({ snapshotId: reportData.snapshotId });
    }
  }, [reportData, reportFetching, reportIsError, snapshotId, updateParams]);

  useEffect(() => {
    const error = (reportError ?? regionsError) as CoverageRequestError | null;
    if (error?.status === 409 && handledExpiry.current !== error) {
      handledExpiry.current = error;
      resetRevision();
      onSnapshotExpiredRef.current();
    }
  }, [reportError, regionsError, resetRevision]);

  const nextDeadlineAt = reportData?.nextDeadlineAt;
  useEffect(() => {
    if (!nextDeadlineAt) return;
    const timestamp = Date.parse(nextDeadlineAt);
    if (!Number.isFinite(timestamp)) return;
    const delay = Math.min(2_147_483_647, Math.max(1000, timestamp - Date.now()));
    const timer = createManagedTimeout();
    timer.schedule(() => {
      onDeadlineReachedRef.current();
      resetRevision();
    }, delay);
    return () => timer.cancel();
  }, [nextDeadlineAt, resetRevision]);
}
