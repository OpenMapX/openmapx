"use client";

import { type ApiClient, createApiClient } from "@openmapx/core";
import * as sdk from "@openmapx/core/api-admin-sdk";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { SERVICE_READ_TIMEOUT_MS } from "@/lib/admin/serviceAdmin";
import { useServiceJobRegistration } from "@/lib/admin/serviceAdminJobs";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { runAdminOperation } from "../operations/adminOperationsApi";
import { useAdminToast } from "../shared/AdminToast";

type IndexKey = readonly ["admin", "search-index" | "notable-places", string, "status"];
type ReadIndex =
  typeof sdk.getApiDataManagerNotablePlacesStatus | typeof sdk.getApiDataManagerSearchIndexStatus;

type StatusResponse = Awaited<ReturnType<ReadIndex>>;
type StatusError = Exclude<StatusResponse, { status: 200 }>;

/** Both indexes return 404 until published. Other failures must stay visible. */
export function useIndexStatus<Status extends { building?: boolean }>(
  key: IndexKey,
  read: (options: {
    client: ApiClient;
    signal: AbortSignal;
    timeoutMs: number;
  }) => Promise<{ status: 200; headers: Headers; data: Status } | StatusError>,
) {
  const apiUrl = key[2];
  const client = useMemo(
    () => createApiClient({ baseUrl: apiUrl, credentials: "include" }),
    [apiUrl],
  );
  const statusQuery = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const response = await read({ client, signal, timeoutMs: SERVICE_READ_TIMEOUT_MS });
      if (response.status === 404) return null;
      return sdk.unwrapAdminResponse(response);
    },
    refetchInterval: (query) => (query.state.data?.building ? 10_000 : 60_000),
  });
  return { client, statusQuery };
}

type Build =
  { kind: "notable-places-build" } | { kind: "search-index-build"; region: string; input: string };

/** A queued job belongs to its original instance even after a tab switch.
 * Confirmation state, feedback and links belong to the submitting view. */
export function useIndexBuild(
  client: ApiClient,
  key: IndexKey,
  build: Build,
  queued: (jobId: string) => string,
  failure: string,
) {
  const showToast = useAdminToast();
  const register = useServiceJobRegistration();
  const [lastAcceptedJobId, setLastAcceptedJobId] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const owner = useAdminMutationOwner(client, JSON.stringify([build, confirmOpen]));
  const [issue, setIssue] = useState<{ owner: typeof owner; message: string } | null>(null);
  const operation = useMutation({
    retry: false,
    mutationFn: async () => {
      const execution = owner;
      try {
        const jobId = await runAdminOperation(
          client,
          build.kind,
          build.kind === "search-index-build" ? { region: build.region } : {},
        );
        register({
          client,
          apiUrl: key[2],
          jobId,
          effect: { kind: "operations", refreshKeys: [key] },
        });
        if (execution.active) {
          setLastAcceptedJobId(jobId);
          showToast(queued(jobId));
          setConfirmOpen(false);
        }
      } catch (error) {
        if (execution.active)
          setIssue({ owner: execution, message: adminErrorText(error, failure) });
        throw error;
      }
    },
  });
  return {
    operation,
    lastAcceptedJobId,
    confirmOpen,
    setConfirmOpen,
    error: issue?.owner === owner ? issue.message : null,
  };
}
