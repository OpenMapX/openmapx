"use client";

import {
  EXPORT_IN_PROGRESS,
  FRESH_SIGN_IN_REQUIRED,
  getPrivacyDataRequests,
  PRIVACY_CONFIGURATION_INCOMPLETE,
  PRIVACY_SERVICE_UNAVAILABLE,
  type PrivacyRequestView,
  requestPrivacyExport,
  STORAGE_KEYS,
  SUBJECT_LOCATOR_CONFLICT,
  withdrawPrivacyDataRequest,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTimeout } from "@/hooks/useTimers";
import { downloadFile } from "@/lib/downloadFile";
import { isInstalledShell } from "@/lib/mobile/mobileShellEnvironment";
import { stopsLoadingInApp } from "@/lib/mobile/saveInApp";
import { useSettledSessionAuthority } from "@/providers/SessionAuthorityBoundary";
import { fileSaveSignal } from "@/stores/fileSaveStore";

/** Set before the fresh sign-in so the download continues on return. It holds
 * only who asked, a timestamp and whether the one retry has happened, and
 * expires with the sign-in window. */
export const PENDING_EXPORT_KEY = STORAGE_KEYS.privacyPendingExport.key;
const PENDING_EXPORT_TTL_MS = 10 * 60_000;
type PendingExport = { userId: string | undefined; at: number; retried: boolean };

function writePendingExport(value: PendingExport | null): void {
  try {
    if (value) window.sessionStorage.setItem(PENDING_EXPORT_KEY, JSON.stringify(value));
    else window.sessionStorage.removeItem(PENDING_EXPORT_KEY);
  } catch {
    /* storage unavailable: the person can start the download again */
  }
}

/** The intent to retry once after returning from the sign-in. A retried or
 * expired intent, and one of another account, is discarded. */
function claimPendingExport(userId: string): boolean {
  let pending: PendingExport | null = null;
  try {
    pending = JSON.parse(window.sessionStorage.getItem(PENDING_EXPORT_KEY) ?? "null");
  } catch {
    pending = null;
  }
  const age = pending && Number.isFinite(pending.at) ? Date.now() - pending.at : Number.NaN;
  if (
    pending?.userId !== userId ||
    pending.retried ||
    !(age >= 0 && age <= PENDING_EXPORT_TTL_MS)
  ) {
    writePendingExport(null);
    return false;
  }
  writePendingExport({ ...pending, retried: true });
  return true;
}

function filenameFrom(response: Response): string {
  const match = /filename="([A-Za-z0-9][A-Za-z0-9._ -]*)"/.exec(
    response.headers.get("content-disposition") ?? "",
  );
  return match?.[1] ?? "openmapx-data-export.zip";
}

/** Null when the app stops loading the file, because it cannot save it there. */
async function readFile(response: Response, signal: AbortSignal): Promise<Blob | null> {
  if (!isInstalledShell() || !response.body) return response.blob();
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (let size = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks, { type: response.headers.get("content-type") ?? "" });
    size += value.byteLength;
    if (stopsLoadingInApp(size, signal)) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

async function saveResponse(response: Response, signal: AbortSignal): Promise<void> {
  const file = await readFile(response, signal);
  if (file) await downloadFile(file, filenameFrom(response), signal);
}

/**
 * Loads privacy data requests with an unmount/version abort boundary and
 * resumes a pending export once after returning from fresh sign-in.
 */
export function usePrivacyData() {
  const t = useTranslations("account");
  const userId = useSettledSessionAuthority().data?.user.id;
  const [requests, setRequests] = useState<PrivacyRequestView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mounted = useRef(false);
  const loadVersion = useRef(0);
  const load = useCallback(async () => {
    if (!mounted.current) return;
    const version = ++loadVersion.current;
    const isCurrent = () => mounted.current && version === loadVersion.current;
    setLoading(true);
    try {
      const result = await getPrivacyDataRequests();
      if (!isCurrent()) return;
      setRequests(result.requests.slice(0, 20));
      // Clear only a previous list failure; keep an export message visible.
      const loadFailed = t("privacyData.loadFailed");
      setError((current) => (current === loadFailed ? null : current));
    } catch {
      if (isCurrent()) setError(t("privacyData.loadFailed"));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      ++loadVersion.current;
    };
  }, [load]);

  const download = useCallback(
    async (retry = false) => {
      setBusy("export");
      setError(null);
      const signal = fileSaveSignal();
      try {
        const response = await requestPrivacyExport("access_and_portability", { signal });
        if (response.status === 401) {
          const body = (await response.json().catch(() => null)) as { code?: string } | null;
          signal.throwIfAborted();
          if (body?.code === FRESH_SIGN_IN_REQUIRED) {
            if (retry) {
              // The new sign-in was not enough, usually because it skipped
              // the account's second factor. Explain instead of looping.
              writePendingExport(null);
              if (mounted.current) setError(t("privacyData.secondFactorRequired"));
              return;
            }
            // A new interactive sign-in proves the request; the export then
            // continues once when this page loads again.
            writePendingExport({ userId, at: Date.now(), retried: false });
            window.location.assign("/auth/privacy");
            return;
          }
        }
        if (response.status === 409 || response.status === 503) {
          const body = (await response.json().catch(() => null)) as { code?: string } | null;
          signal.throwIfAborted();
          let message: string | undefined;
          if (body?.code === SUBJECT_LOCATOR_CONFLICT)
            message = t("privacyData.exportContactOperator");
          else if (body?.code === PRIVACY_CONFIGURATION_INCOMPLETE)
            message = t("privacyData.exportSetupIncomplete");
          else if (body?.code === EXPORT_IN_PROGRESS) message = t("privacyData.exportInProgress");
          else if (body?.code === PRIVACY_SERVICE_UNAVAILABLE)
            message = t("privacyData.exportUnavailable");
          if (message) {
            if (retry) writePendingExport(null);
            if (mounted.current) setError(message);
            return;
          }
        }
        if (!response.ok) throw new Error("export failed");
        await saveResponse(response, signal);
        signal.throwIfAborted();
        if (retry) writePendingExport(null);
      } catch {
        // The next session may have an export of its own to continue.
        if (signal.aborted) return;
        if (retry) writePendingExport(null);
        if (mounted.current) setError(t("privacyData.exportFailed"));
      } finally {
        if (mounted.current) {
          setBusy(null);
          void load();
        }
      }
    },
    [load, t, userId],
  );

  // Not before the session is known: its arrival mounts the page again and
  // would cancel the export. The timer outlasts Strict Mode's second mount.
  useTimeout(
    () => {
      if (userId && claimPendingExport(userId)) void download(true);
    },
    userId ? 0 : null,
  );

  const withdraw = async (request: PrivacyRequestView) => {
    setBusy(request.id);
    try {
      await withdrawPrivacyDataRequest(request.id, request.version);
      await load();
    } catch {
      if (mounted.current) setError(t("privacyData.actionFailed"));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  return {
    requests,
    loading,
    busy,
    error,
    clearError: () => setError(null),
    download: () => download(false),
    withdraw,
  };
}
