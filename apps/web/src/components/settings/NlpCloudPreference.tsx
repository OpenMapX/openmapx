"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";
import { NlpConsentDialog } from "@/components/ui/NlpConsentDialog";
import { useNlpConsent } from "@/components/ui/nlpConsent";
import { SwitchRow } from "./settingsPrimitives";

export function NlpCloudPreference() {
  const t = useTranslations("search");
  const { scope, choice, save, providers } = useNlpConsent();
  const [confirming, setConfirming] = useState<string | null>(null);
  if (!scope) return null;
  const choose = (allowed: boolean) => {
    setConfirming(null);
    save(allowed);
  };
  const label = t("nlpCloudSearch");
  const description = t("nlpCloudHint", { provider: providers.join(", ") });
  const toggle = (enable: boolean) => (enable ? setConfirming(scope) : choose(false));
  return (
    <>
      <SwitchRow
        label={label}
        description={description}
        checked={choice === true}
        onChange={toggle}
      />
      {confirming === scope && (
        <NlpConsentDialog
          open
          providers={providers}
          onAccept={() => choose(true)}
          onDecline={() => choose(false)}
        />
      )}
    </>
  );
}
