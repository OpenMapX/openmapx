"use client";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
export type EmailProvider = "emaillabs" | "lettermint" | "smtp";
/** The provider's state as the `providerState` message's select code. */
function providerState(selected: boolean, configured: boolean) {
  if (selected) return configured ? "saved" : "incomplete";
  return configured ? "configured" : "optional";
}
export const EMAIL_PROVIDER_NAMES = {
  emaillabs: "EmailLabs",
  lettermint: "Lettermint",
  smtp: "SMTP",
};
const present = (value: unknown) => typeof value === "string" && value.length > 0;
export function configuredEmailProvider(
  provider: string | undefined,
  values: Record<string, unknown>,
) {
  if (provider === "emaillabs")
    return ["emaillabs.appKey", "emaillabs.secretKey", "emaillabs.smtpAccount"].every((key) =>
      present(values[key]),
    );
  if (provider === "lettermint") return present(values["lettermint.apiToken"]);
  const host = values["smtp.host"];
  return provider === "smtp" && typeof host === "string" && host.trim().length > 0;
}
/** Mirrors saved-field precedence, never a delivery-health claim or a provider switch. */
export function savedEmailProvider(values: Record<string, unknown>): EmailProvider {
  return configuredEmailProvider("emaillabs", values)
    ? "emaillabs"
    : configuredEmailProvider("lettermint", values)
      ? "lettermint"
      : "smtp";
}
export function EmailSettingsSection({
  provider,
  label,
  description,
  focusKey,
  selected,
  configured,
  dirty,
  error,
  children,
}: {
  provider?: string;
  label?: string;
  description?: string;
  focusKey?: string;
  selected: boolean;
  configured: boolean;
  dirty: boolean;
  error?: boolean;
  children: ReactNode;
}) {
  const t = useTranslations("adminSettings");
  const [expanded, setExpanded] = useState(selected || !!focusKey || !!error);
  const [previousError, setPreviousError] = useState(error);
  if (previousError !== error) {
    setPreviousError(error);
    if (error) setExpanded(true);
  }
  const [prevFocusKey, setPrevFocusKey] = useState(focusKey);
  if (prevFocusKey !== focusKey) {
    setPrevFocusKey(focusKey);
    if (focusKey) setExpanded(true);
  }
  if (!provider || !Object.hasOwn(EMAIL_PROVIDER_NAMES, provider))
    return (
      <Stack sx={{ gap: 1.5, pb: provider === "common" ? 1.5 : 0 }}>
        {label && (
          <Stack sx={{ gap: 0.5 }}>
            <Typography component="h2" variant="subtitle2">
              {label}
            </Typography>
            {description && (
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {description}
              </Typography>
            )}
          </Stack>
        )}
        {children}
      </Stack>
    );
  return (
    <Box
      component="details"
      open={expanded}
      onToggle={(event) => setExpanded((event.currentTarget as HTMLDetailsElement).open)}
      sx={{ minWidth: 0, borderTop: 1, borderColor: "divider" }}
    >
      <Box
        component="summary"
        sx={{
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 1,
          minHeight: 44,
          py: 1,
          listStyle: "none",
          "&::-webkit-details-marker": { display: "none" },
          "&:hover, &:focus-visible": { color: "primary.main" },
        }}
      >
        <Stack
          component="span"
          direction="row"
          sx={{ alignItems: "center", gap: 1, flex: "1 1 auto" }}
        >
          <ExpandMoreIcon
            fontSize="small"
            sx={{ transform: expanded ? "none" : "rotate(-90deg)" }}
          />
          <Typography component="span" variant="subtitle2">
            {label}
          </Typography>
        </Stack>
        {dirty && !expanded && (
          <Typography component="span" variant="caption" sx={{ fontWeight: 600 }}>
            {t("editor.unsaved")}
          </Typography>
        )}
        <Typography
          component="span"
          variant="body2"
          sx={{ color: error ? "error.main" : "text.secondary", fontWeight: selected ? 600 : 400 }}
        >
          {error
            ? t("checkProvider")
            : t("providerState", { state: providerState(selected, configured) })}
        </Typography>
      </Box>
      <Stack sx={{ gap: 1.5, pb: 1.5 }}>
        {description && (
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {description}
          </Typography>
        )}
        {children}
      </Stack>
    </Box>
  );
}
