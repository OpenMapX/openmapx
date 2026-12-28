import { oauthProviders } from "@openmapx/core";
import { useCallback, useEffect, useState } from "react";
import { type AuthNotice, useAuthNoticeStore } from "@/stores/authNoticeStore";

/** Names what a provider was asked for, because better-auth returns only an error code. */
const STEP_PARAM = "auth-step";
const RETURN_PARAMS = [STEP_PARAM, "error", "error_description"];
/** The attempt took too long, was used before or was started in another browser. */
const STATE_ERRORS = ["state_mismatch", "state_not_found"];

function withoutReturn(href: string): URL {
  const url = new URL(href);
  for (const key of RETURN_PARAMS) url.searchParams.delete(key);
  return url;
}

/** The page as the server may know it: a fragment names a saved or shared place. */
function serverPage(href: string): URL {
  const url = withoutReturn(href);
  url.hash = "";
  return url;
}

/** Where a provider that refuses sends the person back to: the page they are on, unless named. */
export function providerErrorUrl(
  step: "sign-in" | "connect",
  providerId: string,
  page: string = window.location.href,
): string {
  const url = serverPage(page);
  url.searchParams.set(STEP_PARAM, `${step}:${providerId}`);
  return url.href;
}

const REFUSAL_REASONS: Record<string, "cancelled" | "taken"> = {
  access_denied: "cancelled",
  account_already_linked_to_different_user: "taken",
};

function noticeFor(url: URL): AuthNotice | null {
  const error = url.searchParams.get("error");
  if (!error) return null;
  if (STATE_ERRORS.includes(error)) return { kind: "provider-expired" };
  const [step, providerId] = url.searchParams.get(STEP_PARAM)?.split(":") ?? [];
  const provider = oauthProviders.find((entry) => entry.providerId === providerId)?.name;
  if (provider && (step === "sign-in" || step === "connect"))
    return {
      kind: "provider-refused",
      step,
      provider,
      reason: REFUSAL_REASONS[error] ?? "failed",
    };
  // Only confirmation links return these: password links open their own page.
  if (error === "TOKEN_EXPIRED" || error === "INVALID_TOKEN")
    return { kind: "confirmation-expired", returnUrl: serverPage(url.href).href };
  return null;
}

/** Shows what a provider or a confirmation link reported to this page, and tidies the address. */
export function useAuthReturn(): void {
  const show = useAuthNoticeStore((state) => state.show);
  useEffect(() => {
    const notice = noticeFor(new URL(window.location.href));
    if (!notice) return;
    const { pathname, search, hash } = withoutReturn(window.location.href);
    window.history.replaceState(window.history.state, "", `${pathname}${search}${hash}`);
    show(notice);
  }, [show]);
}

/**
 * Takes the page's notice into a dialog that stays open. Behind such a dialog
 * the notice is out of reach for the keyboard and for screen readers.
 */
export function useAuthNoticeInDialog(staysOpen: boolean): [AuthNotice | null, () => void] {
  const { notice: pageNotice, clear } = useAuthNoticeStore();
  const [notice, setNotice] = useState<AuthNotice | null>(null);
  useEffect(() => {
    if (!staysOpen || !pageNotice) return;
    setNotice(pageNotice);
    clear();
  }, [staysOpen, pageNotice, clear]);
  return [notice, useCallback(() => setNotice(null), [])];
}
