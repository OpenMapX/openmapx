"use client";

import { ApiClientError } from "@openmapx/core";
import * as sdk from "@openmapx/core/api-admin-sdk";
import {
  type ConditionsAttempt,
  type ConditionsDecision,
  type ConditionsErrorCode,
  type ConditionsPreviewBody,
  conditionsErrorCodeSchema,
  conditionsErrorSchema,
} from "@openmapx/core/api-contracts";
import { type QueryClient, queryOptions, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useActivityClient } from "./activityQueries";
import { AdminDisplayError } from "./adminRequestError";

/** The service tries new importers in every process before it answers. */
export const CONDITIONS_CHANGE_TIMEOUT_MS = 180_000;
const READ_TIMEOUT_MS = 45_000;
const STATUS_INTERVAL_MS = 15_000;
/** A list of every feed with its terms. */
const PREVIEW_BYTES = 32 * 1024 * 1024;

/** What the host's route says went wrong. */
export function conditionsErrorCode(error: unknown): ConditionsErrorCode | null {
  if (!(error instanceof ApiClientError)) return null;
  const refusal = conditionsErrorSchema.safeParse(error.payload);
  const code = conditionsErrorCodeSchema.safeParse(refusal.data?.code);
  return code.data ?? null;
}

/** The codes that say that nothing was decided: it did not get there, or the service said no. */
const UNDECIDED: ReadonlySet<ConditionsErrorCode> = new Set([
  "CONDITIONS_NOT_ADMINISTRABLE",
  "CONDITIONS_UNREACHABLE",
  "CONDITIONS_NOT_ACCEPTED",
  "CONDITIONS_STALE",
  "CONDITIONS_BUSY",
  "CONDITIONS_NOT_FOUND",
  "CONDITIONS_REFUSED",
  "CONDITIONS_TOO_LARGE",
  "CONDITIONS_PROVIDER_FAILED",
]);

/**
 * Whether what was asked for may hold although it failed here: the connection
 * broke, nobody waited any longer, or something in between failed or answered
 * what cannot be read.
 */
function mayHaveDecided(error: unknown): boolean {
  if (error instanceof AdminDisplayError) return false;
  if (!(error instanceof ApiClientError)) return true;
  const code = conditionsErrorCode(error);
  return code === null ? error.status >= 500 : !UNDECIDED.has(code);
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
        endpoints: (id: string) =>
          queryOptions({
            queryKey: [...key, "endpoints", id],
            queryFn: async ({ signal }) =>
              sdk.unwrapAdminResponse(await sdk.getConditionsFeedEndpoints(id, read(signal))),
            // Without it the dialog lacks a detail, and the page's other parts say what is wrong.
            retry: false,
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

/** A dialog closed with an unresolved write. Reads, including reconciliation, stay available. */
export const UnresolvedConditionsWrite = createContext(false);

/** An attempt whose answer was lost. What came of it is unknown until the service says so. */
export interface LostAnswer {
  /** What the service finds it by: the unique name this page gave it. */
  key: string;
  /** `lost` before anybody looked. After that, what the service last said of it. */
  state: "lost" | Exclude<ConditionsAttempt["state"], "decided">;
  /** What already holds of one that is being worked on. */
  decision?: ConditionsDecision;
  lookedUpAt?: Date;
}

/** A name nobody else uses. `crypto.randomUUID` is missing where the page is read without TLS. */
const attemptName = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/**
 * Runs one action at a time and says how it went. Unlike a mutation it keeps
 * neither arguments nor answers in a cache, so a credential typed into a
 * dialog is gone with the dialog.
 */
export function useConditionsAction(earlier: LostAnswer | null = null) {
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
  const [error, setError] = useState<string | null>(null);
  const [lost, setLost] = useState(earlier);
  const reset = useCallback(() => setError(null), []);
  /** For what decides nothing: a failure is one, and nothing stays unknown. */
  const ask = useCallback(
    async <T>(action: () => Promise<T>): Promise<T | undefined> => {
      setPending(true);
      setError(null);
      try {
        return await action();
      } catch (thrown) {
        if (mounted.current) setError(errorText(thrown));
        return undefined;
      } finally {
        // What failed here may have changed something as well.
        void admin.refresh();
        if (mounted.current) setPending(false);
      }
    },
    [admin, errorText],
  );
  const blocked = useContext(UnresolvedConditionsWrite);
  // An empty lookup may race delivery. Keep the same name on a retry so the
  // service can compare the operation, actor and inputs before doing any work.
  const run = useCallback(
    <T>(action: (request: string) => Promise<T>) => {
      if (blocked || pending || (lost && lost.state !== "none")) return Promise.resolve(undefined);
      const request = lost?.key ?? attemptName();
      return ask(async () => {
        try {
          const answer = await action(request);
          setLost(null);
          return answer;
        } catch (thrown) {
          if (!mayHaveDecided(thrown)) throw thrown;
          setLost({ key: request, state: "lost" });
          return undefined;
        }
      });
    },
    [ask, blocked, lost, pending],
  );
  /** Asks what came of the lost attempt. `settle` gets its decision, as `run` would have. */
  const lookUp = useCallback(
    async <T>(settle: (decision: ConditionsDecision) => T): Promise<T | undefined> => {
      if (!lost) return undefined;
      return ask(async () => {
        const { state, decision } = sdk.unwrapAdminResponse(
          await sdk.getConditionsAttempt(lost.key, {
            client: admin.client,
            timeoutMs: READ_TIMEOUT_MS,
          }),
        );
        if (state === "decided" && decision) {
          setLost(null);
          return settle(decision);
        }
        setLost({
          key: lost.key,
          state: state === "decided" ? "lost" : state,
          decision,
          lookedUpAt: new Date(),
        });
        return undefined;
      });
    },
    [admin.client, ask, lost],
  );
  /** Whether an earlier attempt may still take effect, so that nothing new may be sent. */
  const open = blocked || (lost !== null && lost.state !== "none");
  return { admin, pending, error, reset, lost, open, run, ask, lookUp };
}
