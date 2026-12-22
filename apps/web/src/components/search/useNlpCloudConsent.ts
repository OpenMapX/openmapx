"use client";

import { type NlpCloudAccess, useNlpSearch } from "@openmapx/core";
import { useState } from "react";
import { useNlpConsent } from "@/components/ui/nlpConsent";
import { useIntegrationDisclosures } from "@/lib/integrationDisclosuresContext";
import type { NlpSubmissionContext } from "./searchSubmission";

type NlpCloudConsentInput = {
  /** The submitted search the parse answers, or null before any submit. */
  submission: NlpSubmissionContext | null;
  /** Whether this surface owns that submission as of this render. */
  owned: boolean;
  /** The same ownership, read at event time. */
  ownsSubmission: () => boolean;
  locale: string;
};

/** A parse response alone never identifies the processors a user could authorize. */
export function useNlpCloudConsent({
  submission,
  owned,
  ownsSubmission,
  locale,
}: NlpCloudConsentInput) {
  const integrationsLoading = useIntegrationDisclosures() === undefined;
  const { scope, choice, save, providers, requiresConsent } = useNlpConsent();
  const waitingForConsent = owned && scope !== null && choice === null;
  // An opt-in in Settings or another tab applies to future submissions.
  // Only the prompt for this particular search can upgrade it in place.
  const allowedScope = choice === true ? scope : null;
  const [grant, setGrant] = useState({ submission, scope: allowedScope });
  if (grant.submission !== submission) {
    setGrant({ submission, scope: allowedScope });
  } else if (grant.scope && grant.scope !== allowedScope) {
    setGrant({ submission, scope: null });
  }
  const cloudScope = grant.scope && grant.scope === allowedScope ? grant.scope : undefined;
  const cloudAccess: NlpCloudAccess = cloudScope
    ? requiresConsent
      ? "consented"
      : "defer-to-server"
    : "deny";

  const { data, isFetching, isError } = useNlpSearch(
    submission?.query ?? "",
    submission?.mapCenter ?? null,
    submission?.mapBbox ?? null,
    owned && !waitingForConsent && !integrationsLoading,
    locale,
    cloudAccess,
    cloudScope,
  );

  const choose = (allowed: boolean) => {
    if (!scope || !waitingForConsent || !ownsSubmission()) return;
    if (save(allowed) && allowed) setGrant({ submission, scope });
  };

  return {
    data: waitingForConsent ? undefined : data,
    fetching: isFetching,
    failed: isError,
    showConsent: waitingForConsent,
    consentProviders: providers,
    acceptConsent: () => choose(true),
    declineConsent: () => choose(false),
  };
}
