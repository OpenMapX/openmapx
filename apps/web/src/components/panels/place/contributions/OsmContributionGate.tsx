"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import type { OsmContributionCapabilities } from "@openmapx/core";
import { authClient, safeHref } from "@openmapx/core";
import { MAP_INTENT_PARAMS } from "@openmapx/core/map-link-params";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import {
  type AccountMessage,
  FreshSignInPrompt,
  useCredentialRefusalMessage,
} from "@/components/auth/freshSignIn";
import { useMountedOwner } from "@/components/auth/useMountedOwner";
import { providerErrorUrl } from "@/lib/authReturn";
import { ACCOUNT_CHANGE_OUTCOME_TEXT } from "@/lib/mobile/systemAuth";
import { useSystemAuth } from "@/lib/mobile/useSystemAuth";

/** The marker the OAuth callback carries back. Deliberately a boolean only. */
export const OSM_CONTRIBUTE_CALLBACK_PARAM = MAP_INTENT_PARAMS.osmContribution;

export type OsmContributionIntent = "edit" | "note";

/**
 * The scope set for this contribution action. The token for this request replaces
 * the stored one, so it also names what the account already allows.
 */
export function linkScopesFor(
  intent: OsmContributionIntent,
  granted: Pick<OsmContributionCapabilities, "canWriteApi" | "canWriteNotes">,
): string[] {
  const scopes = ["openid", "read_prefs"];
  if (intent === "edit" || granted.canWriteApi) scopes.push("write_api");
  if (intent === "note" || granted.canWriteNotes) scopes.push("write_notes");
  return scopes;
}

/** Whether the operator lets people take this contribution action at all. */
export function isOffered(
  intent: OsmContributionIntent,
  capabilities: Pick<OsmContributionCapabilities, "enabled" | "directEditingEnabled">,
): boolean {
  return capabilities.enabled && (intent === "note" || capabilities.directEditingEnabled);
}

/** Whether the linked OpenStreetMap account granted what this contribution action needs. */
export function isPermitted(
  intent: OsmContributionIntent,
  capabilities: OsmContributionCapabilities,
): boolean {
  return intent === "edit" ? capabilities.canWriteApi : capabilities.canWriteNotes;
}

/** Same-origin return URL carrying only a boolean reopen marker. */
export function callbackUrlFor(href: string): string {
  const url = new URL(href);
  // The server stores this address, and a fragment names a saved or shared place.
  url.hash = "";
  url.searchParams.set(OSM_CONTRIBUTE_CALLBACK_PARAM, "1");
  return url.toString();
}

interface Props {
  intent: OsmContributionIntent;
  capabilities: OsmContributionCapabilities | undefined;
  isLoading: boolean;
  isError: boolean;
  /** True when the person has typed something that navigation would discard. */
  hasUnsentInput: boolean;
  /** Reads the capabilities again. */
  onRetry: () => Promise<{ data: OsmContributionCapabilities | undefined; isError: boolean }>;
}

/**
 * Explains, and resolves, why contributing is not possible yet. Every action
 * either calls Better Auth's own link method or follows a trusted URL the
 * server supplied — never one built here. In the installed app the link method
 * runs in the system browser, and this page stays as it is.
 */
export function OsmContributionGate({
  intent,
  capabilities,
  isLoading,
  isError,
  hasUnsentInput,
  onRetry,
}: Props) {
  const t = useTranslations("osmContributions");
  const tMobile = useTranslations("mobileAuth");
  const tAccount = useTranslations("account");
  const systemAuth = useSystemAuth();
  const route = systemAuth.routeFor("link-provider");
  const refusalMessage = useCredentialRefusalMessage();
  // Linking OpenStreetMap for the first time needs a recent sign-in; more
  // scopes for an account that is already linked never do.
  const [refusal, setRefusal] = useState<AccountMessage | null>(null);
  const [busy, setBusy] = useState(false);
  const captureMounted = useMountedOwner(null);

  if (isLoading) {
    return (
      <Stack spacing={2} sx={{ py: 4, alignItems: "center" }}>
        <CircularProgress size={28} aria-hidden />
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("loading")}
        </Typography>
      </Stack>
    );
  }

  if (isError || !capabilities) {
    return (
      <Panel title={t("gateUnavailableTitle")} body={t("gateUnavailableBody")}>
        <Button variant="outlined" onClick={onRetry}>
          {t("reviewAction")}
        </Button>
      </Panel>
    );
  }

  if (!capabilities.enabled) {
    return <Panel title={t("gateUnavailableTitle")} body={t("errorFeatureDisabled")} />;
  }

  const authorizeInBrowser = async () => {
    const outcome = await systemAuth.runSystemAuth("link-provider");
    // Whatever the outcome says: closing the browser does not undo a permission given there.
    await onRetry();
    // Only seen if this gate is still needed, so "ok" did not bring the permission either.
    setRefusal({
      type: "error",
      text:
        outcome === "ok" ? t("gateStillMissing") : tMobile(ACCOUNT_CHANGE_OUTCOME_TEXT[outcome]),
    });
  };

  const linkFailed: AccountMessage = {
    type: "error",
    text: tAccount("failedLink", { provider: "OpenStreetMap" }),
  };

  const authorizeInPage = async () => {
    const isMounted = captureMounted();
    // The new token replaces the old one, so it has to name what is allowed by now.
    const { data: granted, isError: unread } = await onRetry();
    if (!isMounted() || unread || !granted) return;
    if (!isOffered(intent, granted) || isPermitted(intent, granted)) return;
    const { error } = await authClient.linkSocial({
      provider: "openstreetmap",
      callbackURL: callbackUrlFor(window.location.href),
      // The editor would cover the notice, so only a connection reopens it.
      errorCallbackURL: providerErrorUrl("connect", "openstreetmap"),
      scopes: linkScopesFor(intent, granted),
    });
    if (error) setRefusal(refusalMessage(error) ?? linkFailed);
  };

  const authorize = async () => {
    setRefusal(null);
    if (route !== "in-page" && route !== "system-browser") {
      setRefusal({ type: "error", text: tMobile("changeNeedsUpdate") });
      return;
    }
    setBusy(true);
    try {
      await (route === "in-page" ? authorizeInPage() : authorizeInBrowser());
    } catch {
      setRefusal(linkFailed);
    } finally {
      setBusy(false);
    }
  };

  const refusalNotice =
    refusal?.type === "fresh-sign-in" ? (
      <FreshSignInPrompt returnPath={refusal.returnPath} />
    ) : refusal ? (
      <Alert severity="error">{refusal.text}</Alert>
    ) : null;

  if (!capabilities.linked) {
    return (
      <Panel title={t("gateLinkTitle")} body={t("gateLinkBody")}>
        {refusalNotice}
        {hasUnsentInput && <Alert severity="warning">{t("gateDiscardWarning")}</Alert>}
        <Button variant="contained" disabled={busy} onClick={authorize}>
          {t("gateLinkAction")}
        </Button>
      </Panel>
    );
  }

  // Only meaningful once OSM has actually described the account. Without a
  // usable token the server cannot know the terms/block state, and it reports
  // the conservative defaults — which would otherwise render a panel whose
  // action button has no URL to point at.
  const accountDescribed =
    capabilities.actions.contributorTermsUrl !== undefined ||
    capabilities.contributorTermsAgreed ||
    capabilities.canWriteApi ||
    capabilities.canWriteNotes;

  if (!accountDescribed) {
    return (
      <Panel title={t("gateScopeTitle")} body={t("gateScopeBody")}>
        {refusalNotice}
        {hasUnsentInput && <Alert severity="warning">{t("gateDiscardWarning")}</Alert>}
        <Button variant="contained" disabled={busy} onClick={authorize}>
          {t("gateScopeAction")}
        </Button>
      </Panel>
    );
  }

  if (capabilities.activeBlock) {
    const messagesHref = safeHref(capabilities.actions.accountMessagesUrl);
    return (
      <Panel title={t("gateBlockedTitle")} body={t("gateBlockedBody")}>
        {messagesHref && (
          <Button variant="contained" href={messagesHref} target="_blank" rel="noopener noreferrer">
            {t("gateBlockedAction")}
          </Button>
        )}
      </Panel>
    );
  }

  if (!capabilities.contributorTermsAgreed) {
    const termsHref = safeHref(capabilities.actions.contributorTermsUrl);
    return (
      <Panel title={t("gateTermsTitle")} body={t("gateTermsBody")}>
        {termsHref && (
          <Button variant="contained" href={termsHref} target="_blank" rel="noopener noreferrer">
            {t("gateTermsAction")}
          </Button>
        )}
      </Panel>
    );
  }

  if (!isPermitted(intent, capabilities)) {
    return (
      <Panel
        title={t("gateScopeTitle")}
        body={intent === "edit" ? t("gateScopeBody") : t("gateScopeNoteBody")}
      >
        {refusalNotice}
        {hasUnsentInput && <Alert severity="warning">{t("gateDiscardWarning")}</Alert>}
        <Button variant="contained" disabled={busy} onClick={authorize}>
          {t("gateScopeAction")}
        </Button>
      </Panel>
    );
  }

  if (!isOffered(intent, capabilities)) {
    return <Panel title={t("gateUnavailableTitle")} body={t("errorDirectEditingDisabled")} />;
  }

  return null;
}

function Panel({ title, body, children }: { title: string; body: string; children?: ReactNode }) {
  return (
    <Stack spacing={2} sx={{ py: 2 }}>
      <Box>
        <Typography variant="subtitle1" gutterBottom>
          {title}
        </Typography>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {body}
        </Typography>
      </Box>
      {children}
    </Stack>
  );
}
