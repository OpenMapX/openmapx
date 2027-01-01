"use client";

import { ApiClientError, isApiRequestAbortedError } from "@openmapx/core";
import * as sdk from "@openmapx/core/api-admin-sdk";
import {
  type ConditionsErrorCode,
  type ConditionsPreviewBody,
  conditionsErrorCodeSchema,
  conditionsErrorSchema,
} from "@openmapx/core/api-contracts";
import { type QueryClient, queryOptions, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useActivityClient } from "./activityQueries";
import { AdminDisplayError } from "./adminRequestError";

/** The service tries new importers in every process before it answers. */
export const CONDITIONS_CHANGE_TIMEOUT_MS = 180_000;
const READ_TIMEOUT_MS = 45_000;
const STATUS_INTERVAL_MS = 15_000;
/** A list of every feed with its terms. */
const PREVIEW_BYTES = 32 * 1024 * 1024;

/** What the host's route says went wrong; a request the browser gave up on is uncertain as well. */
export function conditionsErrorCode(error: unknown): ConditionsErrorCode | null {
  if (isApiRequestAbortedError(error)) return "CONDITIONS_UNCERTAIN";
  if (!(error instanceof ApiClientError)) return null;
  const refusal = conditionsErrorSchema.safeParse(error.payload);
  const code = conditionsErrorCodeSchema.safeParse(refusal.data?.code);
  return code.data ?? null;
}

/** A failure without one of the codes, such as a lost connection. */
const UNKNOWN = "other";

/** Reasons the service words itself, beyond what the code says. */
const WORDED: ReadonlySet<ConditionsErrorCode> = new Set([
  "CONDITIONS_REFUSED",
  "CONDITIONS_BUSY",
  "CONDITIONS_NOT_FOUND",
  "CONDITIONS_PROVIDER_FAILED",
]);

/** What to tell the administrator: what happened in their language, and the service's own reason. */
export function useConditionsError() {
  const t = useTranslations("adminConditions");
  return useCallback(
    (error: unknown): string => {
      if (error instanceof AdminDisplayError) return error.message;
      const code = conditionsErrorCode(error);
      if (code === null) return t("error", { code: UNKNOWN });
      const detail =
        WORDED.has(code) && error instanceof ApiClientError
          ? conditionsErrorSchema.safeParse(error.payload).data?.error
          : undefined;
      return detail
        ? t("errorWithReason", { text: t("error", { code }), detail })
        : t("error", { code });
    },
    [t],
  );
}

export function useConditionsAdmin() {
  const { client, apiUrl } = useActivityClient();
  const queryClient = useQueryClient();
  return useMemo(() => {
    const key = ["admin", "conditions", apiUrl] as const;
    const read = (signal: AbortSignal) => ({ client, signal, timeoutMs: READ_TIMEOUT_MS });
    const write = { client, timeoutMs: CONDITIONS_CHANGE_TIMEOUT_MS } as const;
    return {
      client,
      apiUrl,
      write,
      queries: {
        administration: () =>
          queryOptions({
            queryKey: [...key, "administration"],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(await sdk.getConditionsAdministration(read(signal))),
          }),
        status: () =>
          queryOptions({
            queryKey: [...key, "status"],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(await sdk.getConditionsStatus(read(signal))),
            refetchInterval: STATUS_INTERVAL_MS,
            refetchIntervalInBackground: false,
          }),
        feeds: () =>
          queryOptions({
            queryKey: [...key, "feeds"],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(await sdk.listConditionsFeeds(read(signal))),
          }),
        feed: (id: string) =>
          queryOptions({
            queryKey: [...key, "feed", id],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(await sdk.getConditionsFeed(id, read(signal))),
          }),
        configuration: () =>
          queryOptions({
            queryKey: [...key, "configuration"],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(await sdk.exportConditionsConfiguration(read(signal))),
          }),
        costs: () =>
          queryOptions({
            queryKey: [...key, "costs"],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(await sdk.getConditionsCosts(read(signal))),
          }),
        accounts: () =>
          queryOptions({
            queryKey: [...key, "accounts"],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(await sdk.listConditionsAccounts(read(signal))),
          }),
        decisions: (limit: number) =>
          queryOptions({
            queryKey: [...key, "decisions", limit],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(await sdk.listConditionsDecisions({ limit }, read(signal))),
          }),
        /** A preview writes nothing. It is asked afresh each time and never kept. */
        preview: (body: ConditionsPreviewBody, attempt: number) =>
          queryOptions({
            queryKey: [...key, "preview", attempt, body],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(
                await sdk.previewConditionsChange(body, {
                  ...read(signal),
                  maxJsonBytes: PREVIEW_BYTES,
                }),
              ),
            staleTime: Number.POSITIVE_INFINITY,
            gcTime: 0,
            retry: false,
          }),
      },
      /** Everything but the preview an administrator is reading. */
      refresh: (target: QueryClient = queryClient) =>
        target.invalidateQueries({
          queryKey: key,
          predicate: (query) => query.queryKey[3] !== "preview",
        }),
    };
  }, [apiUrl, client, queryClient]);
}
export type ConditionsAdmin = ReturnType<typeof useConditionsAdmin>;

/**
 * Runs one action at a time and says how it went. Unlike a mutation it keeps
 * neither arguments nor answers in a cache, so a credential typed into a
 * dialog is gone with the dialog.
 */
export function useConditionsAction() {
  const admin = useConditionsAdmin();
  const errorText = useConditionsError();
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ text: string; code: ConditionsErrorCode | null } | null>(
    null,
  );
  const reset = useCallback(() => setError(null), []);
  const run = useCallback(
    async <T>(action: () => Promise<T>): Promise<T | undefined> => {
      setPending(true);
      setError(null);
      try {
        return await action();
      } catch (thrown) {
        if (mounted.current)
          setError({ text: errorText(thrown), code: conditionsErrorCode(thrown) });
        return undefined;
      } finally {
        // A lost answer may have changed something as well.
        void admin.refresh();
        if (mounted.current) setPending(false);
      }
    },
    [admin, errorText],
  );
  return { admin, pending, error, reset, run };
}
