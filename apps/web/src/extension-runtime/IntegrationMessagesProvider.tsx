"use client";

import {
  checkIntegrationMessages,
  INTEGRATION_ARCHIVE_LIMITS,
  type IntegrationMessages,
  MESSAGE_FILE_MAX_DEPTH,
} from "@openmapx/extension-contracts/archive";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { type Query, useQueries } from "@tanstack/react-query";
import { NextIntlClientProvider, useLocale, useMessages } from "next-intl";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { clientLog } from "@/lib/clientLog";
import { INTEGRATION_METADATA_REFRESH_MS } from "@/lib/integrationRuntimeQuery";
import { integrationFilesBase } from "./integrationFiles";

const MAX_MESSAGE_FILE_BYTES = INTEGRATION_ARCHIVE_LIMITS.messageBytes;
const FALLBACK_LOCALE = "en";

interface MessageRequest {
  id: string;
  digest: string;
  locale: string;
  url: string;
}

/**
 * One file's outcome. `retryable` marks a failure that may pass (a failed
 * request, a server error, a timeout or rate limit): the query keeps this
 * value as its data while it retries, so it never returns to `pending` and
 * the integration's slots stay mounted.
 */
interface MessageFile {
  messages: IntegrationMessages | null;
  retryable: boolean;
}

/** Ids whose message files are still loading; absent outside the provider. */
const PendingMessagesContext = createContext<ReadonlySet<string> | null>(null);

/** `<id>@<digest>` of every integration whose retryable failure was logged. */
const loggedRetryableFailures = new Set<string>();

/**
 * True when the integration ships no messages, once its message requests have
 * settled either way, and outside the provider (on `/car`, where none load).
 */
export function useIntegrationMessagesSettled(integrationId: string): boolean {
  const pending = useContext(PendingMessagesContext);
  return !pending?.has(integrationId);
}

/**
 * The files to load: the reader's locale, with English under it when both are
 * shipped so a key the translation lacks still reads in English; English
 * alone when the locale is not shipped.
 */
function messageLocales(shipped: readonly string[], locale: string): string[] {
  if (!shipped.includes(locale)) return shipped.includes(FALLBACK_LOCALE) ? [FALLBACK_LOCALE] : [];
  return locale !== FALLBACK_LOCALE && shipped.includes(FALLBACK_LOCALE)
    ? [locale, FALLBACK_LOCALE]
    : [locale];
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

async function loadMessages(
  request: MessageRequest,
  signal: AbortSignal,
  isCurrent: () => boolean,
): Promise<MessageFile> {
  const describe = (reason: string) =>
    `[integration] ${request.id} messages/${request.locale}.json was not loaded: ${reason}`;
  const drop = (reason: string, error?: unknown): MessageFile => {
    clientLog.error(describe(reason), ...(error === undefined ? [] : [error]));
    return { messages: null, retryable: false };
  };
  const retryLater = (reason: string, error?: unknown): MessageFile => {
    const logKey = `${request.id}@${request.digest}`;
    if (!loggedRetryableFailures.has(logKey)) {
      loggedRetryableFailures.add(logKey);
      clientLog.error(describe(`${reason}; retrying`), ...(error === undefined ? [] : [error]));
    }
    return { messages: null, retryable: true };
  };
  try {
    const response = await fetch(request.url, { signal });
    if (!response.ok) {
      // The file route answers 404 for every digest but the current one, so a
      // request the registry has moved past is no failure.
      if (response.status === 404 && !isCurrent()) return { messages: null, retryable: false };
      if (isRetryableStatus(response.status)) return retryLater(`HTTP ${response.status}`);
      return drop(`HTTP ${response.status}`);
    }
    const declared = Number(response.headers.get("content-length"));
    if (declared > MAX_MESSAGE_FILE_BYTES) return drop("larger than 256 KiB");
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_MESSAGE_FILE_BYTES) {
      return drop("larger than 256 KiB");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return drop("not JSON", error);
    }
    // A file next-intl cannot walk safely never reaches it: use-intl's
    // development build recurses through every message and would overflow.
    const checked = checkIntegrationMessages(parsed);
    if (!checked.ok) return drop(checked.reason);
    return { messages: checked.messages, retryable: false };
  } catch (error) {
    // TanStack aborted its own request: the query is cancelled, not failed.
    if (signal.aborted) throw error;
    return retryLater("the request failed", error);
  }
}

/** `over` wins per key; both are checked files, so own keys and bounded depth. */
function mergeMessages(
  under: IntegrationMessages,
  over: IntegrationMessages,
  depth = 1,
): IntegrationMessages {
  const merged: IntegrationMessages = { ...under };
  for (const [key, value] of Object.entries(over)) {
    const below = merged[key];
    merged[key] =
      typeof value === "object" && typeof below === "object" && depth < MESSAGE_FILE_MAX_DEPTH
        ? mergeMessages(below, value, depth + 1)
        : value;
  }
  return merged;
}

const isRetrying = (query: Query<MessageFile>) => query.state.data?.retryable === true;

/**
 * Serves every enabled integration's `messages/<locale>.json` under
 * `integrations.<id>`, merged into the host catalogue for the tree below. The
 * nested provider is given only `locale` and `messages`: it inherits the time
 * zone, the clock and the formats, and passing `now` would freeze time.
 */
export function IntegrationMessagesProvider({ children }: { children: ReactNode }): ReactNode {
  const registry = useIntegrationRegistry();
  const apiBase = useEnv().apiUrl;
  const locale = useLocale();
  const hostMessages = useMessages();

  const requests = useMemo(
    () =>
      registry.getEnabled().flatMap((integration): MessageRequest[] => {
        const files = integration.files;
        if (!files) return [];
        const base = integrationFilesBase(apiBase, integration.id, files.digest);
        return messageLocales(files.messageLocales, locale).map((fileLocale) => ({
          id: integration.id,
          digest: files.digest,
          locale: fileLocale,
          url: `${base}/messages/${fileLocale}.json`,
        }));
      }),
    [registry, apiBase, locale],
  );

  const currentRegistry = useRef(registry);
  useLayoutEffect(() => {
    currentRegistry.current = registry;
  });
  const isCurrent = useCallback(
    (request: MessageRequest) =>
      currentRegistry.current.get(request.id)?.files?.digest === request.digest,
    [],
  );

  const { files, pending } = useQueries({
    queries: requests.map((request) => ({
      queryKey: ["integration-messages", request.id, request.digest, request.locale],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        loadMessages(request, signal, () => isCurrent(request)),
      staleTime: (query: Query<MessageFile>) => (isRetrying(query) ? 0 : Number.POSITIVE_INFINITY),
      refetchInterval: (query: Query<MessageFile>) =>
        isRetrying(query) ? INTEGRATION_METADATA_REFRESH_MS : false,
      // Offline, a paused query would keep the slots empty; failing settles them.
      networkMode: "always" as const,
      retry: false,
    })),
    // The combined result is structurally shared, so it changes, and the tree
    // re-renders, only when a file arrives or a request settles.
    combine: (results) => {
      const loaded: Record<string, IntegrationMessages> = {};
      const waiting = new Set<string>();
      results.forEach((result, index) => {
        const request = requests[index];
        if (!request) return;
        if (result.isPending) waiting.add(request.id);
        const messages = result.data?.messages;
        if (!messages) return;
        // Requests list the reader's locale before English, so English goes under it.
        const above = loaded[request.id];
        loaded[request.id] = above ? mergeMessages(messages, above) : messages;
      });
      return { files: loaded, pending: [...waiting] };
    },
  });

  const merged = useMemo(() => ({ ...hostMessages, integrations: files }), [hostMessages, files]);
  const pendingIds = useMemo(() => new Set(pending), [pending]);

  return (
    <PendingMessagesContext.Provider value={pendingIds}>
      <NextIntlClientProvider locale={locale} messages={merged}>
        {children}
      </NextIntlClientProvider>
    </PendingMessagesContext.Provider>
  );
}
