"use client";

import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useQueries } from "@tanstack/react-query";
import {
  type AbstractIntlMessages,
  NextIntlClientProvider,
  useLocale,
  useMessages,
} from "next-intl";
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
import { integrationFilesBase } from "./installedModules";

const MAX_MESSAGE_FILE_BYTES = 256 * 1024;
const FALLBACK_LOCALE = "en";

interface MessageRequest {
  id: string;
  digest: string;
  locale: string;
  url: string;
}

/** Ids whose message file is still loading; absent outside the provider. */
const PendingMessagesContext = createContext<ReadonlySet<string> | null>(null);

/**
 * True when the integration ships no messages, once its message request has
 * settled either way, and outside the provider (on `/car`, where none load).
 */
export function useIntegrationMessagesSettled(integrationId: string): boolean {
  const pending = useContext(PendingMessagesContext);
  return !pending?.has(integrationId);
}

function messageLocale(shipped: readonly string[], locale: string): string | null {
  if (shipped.includes(locale)) return locale;
  if (shipped.includes(FALLBACK_LOCALE)) return FALLBACK_LOCALE;
  return null;
}

function isMessageObject(value: unknown): value is AbstractIntlMessages {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Loads one message file. A file that cannot be used resolves to `null`
 * rather than rejecting, so a failure is logged once and never retried on
 * focus or remount: the integration renders as if it shipped no messages.
 */
async function loadMessages(
  request: MessageRequest,
  signal: AbortSignal,
  isCurrent: () => boolean,
): Promise<AbstractIntlMessages | null> {
  const drop = (reason: string, error?: unknown) => {
    console.error(
      `[integration] ${request.id} messages/${request.locale}.json was not loaded: ${reason}`,
      ...(error === undefined ? [] : [error]),
    );
    return null;
  };
  try {
    const response = await fetch(request.url, { signal });
    if (!response.ok) {
      // The file route answers 404 for every digest but the current one, so a
      // request the registry has moved past is no failure.
      if (response.status === 404 && !isCurrent()) return null;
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
    if (!isMessageObject(parsed)) return drop("not a JSON object");
    return parsed;
  } catch (error) {
    if (signal.aborted) throw error;
    return drop("the request failed", error);
  }
}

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
        const fileLocale = messageLocale(files.messageLocales, locale);
        if (!fileLocale) return [];
        const base = integrationFilesBase(apiBase, integration.id, files.digest);
        return [
          {
            id: integration.id,
            digest: files.digest,
            locale: fileLocale,
            url: `${base}/messages/${fileLocale}.json`,
          },
        ];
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
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    })),
    // The combined result is structurally shared, so it changes, and the tree
    // re-renders, only when a file arrives or a request settles.
    combine: (results) => ({
      files: Object.fromEntries(
        results.flatMap((result, index) => {
          const request = requests[index];
          return request && result.data ? [[request.id, result.data]] : [];
        }),
      ) as Record<string, AbstractIntlMessages>,
      pending: results.flatMap((result, index) => {
        const request = requests[index];
        return request && result.isPending ? [request.id] : [];
      }),
    }),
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
