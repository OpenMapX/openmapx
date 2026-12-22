"use client";

import FormControlLabel from "@mui/material/FormControlLabel";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { NlpConsentDialog } from "@/components/ui/NlpConsentDialog";
import { useNlpConsent } from "@/components/ui/nlpConsent";
import { SwitchRow } from "./settingsPrimitives";

export function NlpCloudPreference({ compact = false }: { compact?: boolean }) {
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
      {compact ? (
        <FormControlLabel
          control={<Switch checked={choice === true} onChange={(_, checked) => toggle(checked)} />}
          label={
            <Stack spacing={0.5}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {label}
              </Typography>
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {description}
              </Typography>
            </Stack>
          }
          sx={{ alignItems: "flex-start", m: 0 }}
        />
      ) : (
        <SwitchRow
          label={label}
          description={description}
          checked={choice === true}
          onChange={toggle}
        />
      )}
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
