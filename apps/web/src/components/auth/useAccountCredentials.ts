"use client";

import { authClient } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useEffect, useLayoutEffect, useState } from "react";
import { providerErrorUrl } from "@/lib/authReturn";
import { ACCOUNT_CHANGE_OUTCOME_TEXT } from "@/lib/mobile/systemAuth";
import { useSystemAuth } from "@/lib/mobile/useSystemAuth";
import { type AccountMessage, useCredentialRefusalMessage } from "./freshSignIn";

export type CredentialMessage = AccountMessage;

interface Passkey {
  id: string;
  name?: string | null;
  createdAt?: Date | null;
}

function initialState(ownerId: string | null) {
  return {
    ownerId,
    lifetime: { active: false, busy: false, passkeysRevision: 0, accountsRevision: 0 },
    passkeys: [] as Passkey[],
    linkedAccounts: [] as { id: string; providerId: string }[],
    accountsRead: false,
    confirmUnlinkProvider: null as string | null,
    loadingPasskeys: ownerId !== null,
    loadingAccounts: ownerId !== null,
    pending: false,
  };
}

type CredentialState = ReturnType<typeof initialState>;

/**
 * Credential inventory and actions belong to one open-account lifetime, including A→B→A.
 * A change the API refuses for an old sign-in asks the person to sign in again and repeat it.
 * In the installed app, connecting a provider and adding a passkey happen in the system browser.
 */
export function useAccountCredentials(
  ownerId: string | null,
  onMessage: (message: CredentialMessage | null) => void,
  /** The same-origin page a provider returns to, also after a refusal. Defaults to the map, or after a refusal to this page. */
  callbackPath?: string,
) {
  const t = useTranslations("account");
  const tMobile = useTranslations("mobileAuth");
  const systemAuth = useSystemAuth();
  const refusalMessage = useCredentialRefusalMessage();
  const loadFailureText = t("unexpectedError");
  const [state, setState] = useState(() => initialState(ownerId));
  if (state.ownerId !== ownerId) setState(initialState(ownerId));
  const { lifetime } = state;

  useLayoutEffect(() => {
    lifetime.active = true;
    return () => {
      lifetime.active = false;
    };
  }, [lifetime]);

  useEffect(() => {
    if (ownerId === null) return;
    let cancelled = false;
    const passkeysRevision = lifetime.passkeysRevision;
    const accountsRevision = lifetime.accountsRevision;
    const current = () => !cancelled && lifetime.active;
    const loadPasskeys = async () => {
      try {
        const { data, error } = await authClient.passkey.listUserPasskeys();
        if (!current()) return;
        if (error) onMessage({ type: "error", text: loadFailureText });
        else if (data && passkeysRevision === lifetime.passkeysRevision) {
          setState((prev) => (prev.lifetime === lifetime ? { ...prev, passkeys: data } : prev));
        }
      } catch {
        if (current()) onMessage({ type: "error", text: loadFailureText });
      } finally {
        if (current())
          setState((prev) =>
            prev.lifetime === lifetime ? { ...prev, loadingPasskeys: false } : prev,
          );
      }
    };
    const loadAccounts = async () => {
      try {
        const { data, error } = await authClient.listAccounts();
        if (!current()) return;
        if (error) onMessage({ type: "error", text: loadFailureText });
        else if (data && accountsRevision === lifetime.accountsRevision) {
          const linkedAccounts = data.map(({ id, providerId }) => ({ id, providerId }));
          setState((prev) =>
            prev.lifetime === lifetime ? { ...prev, linkedAccounts, accountsRead: true } : prev,
          );
        }
      } catch {
        if (current()) onMessage({ type: "error", text: loadFailureText });
      } finally {
        if (current())
          setState((prev) =>
            prev.lifetime === lifetime ? { ...prev, loadingAccounts: false } : prev,
          );
      }
    };
    void loadPasskeys();
    void loadAccounts();
    return () => {
      cancelled = true;
    };
  }, [ownerId, lifetime, loadFailureText, onMessage]);

  const current = () => ownerId !== null && lifetime.active;
  const update = (apply: (prev: CredentialState) => CredentialState) => {
    if (current()) setState((prev) => (prev.lifetime === lifetime ? apply(prev) : prev));
  };
  const notify = (message: CredentialMessage | null) => {
    if (current()) onMessage(message);
  };
  // The synchronous guard covers repeated clicks before React renders disabled controls.
  const begin = (family: "passkeysRevision" | "accountsRevision") => {
    if (!current() || lifetime.busy) return false;
    lifetime.busy = true;
    lifetime[family]++;
    update((prev) => ({ ...prev, pending: true }));
    notify(null);
    return true;
  };
  const finish = (family: "passkeysRevision" | "accountsRevision") => {
    lifetime.busy = false;
    lifetime[family]++;
    update((prev) => ({ ...prev, pending: false }));
  };
  const notifyError = (error: unknown, fallback: string) => {
    notify(refusalMessage(error) ?? { type: "error", text: fallback });
  };

  /** Runs a change in the system browser and returns what to say if it changed nothing. */
  const changeInBrowser = async (purpose: "link-provider" | "add-passkey", failureText: string) => {
    const outcome = await systemAuth.runSystemAuth(purpose);
    return outcome === "cancelled" || outcome === "unsupported"
      ? tMobile(ACCOUNT_CHANGE_OUTCOME_TEXT[outcome])
      : failureText;
  };

  const readPasskeys = async () => {
    const { data } = await authClient.passkey.listUserPasskeys();
    if (data) update((prev) => ({ ...prev, passkeys: data }));
    else notify({ type: "error", text: loadFailureText });
    return data;
  };

  const readAccounts = async () => {
    const { data } = await authClient.listAccounts();
    if (data) {
      const linkedAccounts = data.map(({ id, providerId }) => ({ id, providerId }));
      update((prev) => ({ ...prev, linkedAccounts, accountsRead: true }));
    } else notify({ type: "error", text: loadFailureText });
    return data;
  };

  // The lists decide, not the outcome: closing the browser does not undo a
  // change made there, and the browser may have changed another account.
  const addPasskeyInBrowser = async () => {
    // Another device can have added a passkey since the list was read.
    const before = await readPasskeys();
    if (!before || !current()) return;
    const failureText = await changeInBrowser("add-passkey", t("failedAddPasskey"));
    const after = await readPasskeys();
    if (!after) return;
    const added = after.some(({ id }) => !before.some((key) => key.id === id));
    notify(
      added ? { type: "success", text: t("passkeyAdded") } : { type: "error", text: failureText },
    );
  };

  const reloadAccounts = async () => {
    if (!begin("accountsRevision")) return;
    try {
      await readAccounts();
    } catch {
      notify({ type: "error", text: loadFailureText });
    } finally {
      finish("accountsRevision");
    }
  };

  const linkProviderInBrowser = async (providerId: string, providerName: string) => {
    const failureText = await changeInBrowser(
      "link-provider",
      t("failedLink", { provider: providerName }),
    );
    const accounts = await readAccounts();
    if (accounts && !accounts.some((account) => account.providerId === providerId))
      notify({ type: "error", text: failureText });
  };

  const addPasskey = async () => {
    if (state.loadingPasskeys || !begin("passkeysRevision")) return;
    try {
      const route = systemAuth.routeFor("passkey");
      if (route === "system-browser") {
        await addPasskeyInBrowser();
        return;
      }
      if (route !== "in-page") {
        notify({ type: "error", text: tMobile("changeNeedsUpdate") });
        return;
      }
      const { data, error } = await authClient.passkey.addPasskey();
      if (!current()) return;
      if (error || !data) {
        notifyError(error, t("failedAddPasskey"));
        return;
      }
      // The successful plugin response is the new passkey; a failed refetch cannot undo it.
      const passkey = { id: data.id, name: data.name, createdAt: data.createdAt };
      update((prev) => ({
        ...prev,
        passkeys: [...prev.passkeys.filter((key) => key.id !== passkey.id), passkey],
      }));
      notify({ type: "success", text: t("passkeyAdded") });
    } catch {
      notify({ type: "error", text: t("failedAddPasskey") });
    } finally {
      finish("passkeysRevision");
    }
  };

  const deletePasskey = async (id: string) => {
    if (!state.passkeys.some((key) => key.id === id) || !begin("passkeysRevision")) return;
    try {
      const { error } = await authClient.passkey.deletePasskey({ id });
      if (error) {
        notifyError(error, t("failedRemovePasskey"));
        return;
      }
      update((prev) => ({ ...prev, passkeys: prev.passkeys.filter((key) => key.id !== id) }));
      notify({ type: "success", text: t("passkeyRemoved") });
    } catch {
      notify({ type: "error", text: t("failedRemovePasskey") });
    } finally {
      finish("passkeysRevision");
    }
  };

  /** Without `scopes`, the provider is asked for what an ordinary sign-in needs. */
  const linkProvider = async (providerId: string, providerName: string, scopes?: string[]) => {
    if (state.loadingAccounts || !begin("accountsRevision")) return;
    try {
      const route = systemAuth.routeFor("link-provider");
      if (route !== "in-page" && route !== "system-browser") {
        notify({ type: "error", text: tMobile("changeNeedsUpdate") });
        return;
      }
      // Connecting an account again would replace its token and lose its permissions,
      // and another tab or device can have connected it since the list was read.
      if (!scopes) {
        const accounts = await readAccounts();
        if (!accounts || !current()) return;
        if (accounts.some((account) => account.providerId === providerId)) return;
      }
      if (route === "system-browser") {
        await linkProviderInBrowser(providerId, providerName);
        return;
      }
      const callback = callbackPath
        ? new URL(callbackPath, window.location.origin).href
        : undefined;
      const { data, error } = await authClient.linkSocial({
        provider: providerId,
        callbackURL: callback ?? window.location.origin,
        errorCallbackURL: providerErrorUrl("connect", providerId, callback),
        scopes,
        disableRedirect: true,
      });
      if (!current()) return;
      if (error) {
        notifyError(error, t("failedLink", { provider: providerName }));
        return;
      }
      // Keep the server-generated OAuth URL/callback; retire stale responses before navigation.
      if (data?.url) window.location.assign(data.url);
    } catch {
      notify({ type: "error", text: t("failedLink", { provider: providerName }) });
    } finally {
      finish("accountsRevision");
    }
  };

  const unlinkProvider = async (providerId: string, providerName: string) => {
    const account = state.linkedAccounts.find((entry) => entry.providerId === providerId);
    if (!account || !begin("accountsRevision")) return;
    try {
      const { error } = await authClient.unlinkAccount({ accountId: account.id });
      if (error) {
        notifyError(error, t("failedUnlink", { provider: providerName }));
        return;
      }
      update((prev) => ({
        ...prev,
        linkedAccounts: prev.linkedAccounts.filter((entry) => entry.id !== account.id),
        confirmUnlinkProvider: null,
      }));
      notify({ type: "success", text: t("accountUnlinked", { provider: providerName }) });
    } catch {
      notify({ type: "error", text: t("failedUnlink", { provider: providerName }) });
    } finally {
      finish("accountsRevision");
    }
  };

  return {
    passkeys: state.passkeys,
    linkedAccounts: state.linkedAccounts,
    /** Null until the sign-in methods have been read. */
    hasPassword: state.accountsRead
      ? state.linkedAccounts.some((account) => account.providerId === "credential")
      : null,
    accountsFailed:
      ownerId !== null && !state.pending && !state.loadingAccounts && !state.accountsRead,
    confirmUnlinkProvider: state.confirmUnlinkProvider,
    setConfirmUnlinkProvider: (providerId: string | null) => {
      if (!lifetime.busy) update((prev) => ({ ...prev, confirmUnlinkProvider: providerId }));
    },
    passkeysBusy: state.pending || state.loadingPasskeys,
    providersBusy: state.pending || state.loadingAccounts,
    addPasskey,
    deletePasskey,
    linkProvider,
    unlinkProvider,
    reloadAccounts,
  };
}
