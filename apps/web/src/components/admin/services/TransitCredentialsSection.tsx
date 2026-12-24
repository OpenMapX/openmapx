"use client";
import Paper from "@mui/material/Paper";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";

export function TransitCredentialsSection({ proposalId = "<id>" }: { proposalId?: string }) {
  const t = useTranslations("adminServices");
  return (
    <Paper id="feed-credentials" variant="outlined" sx={{ p: 2, overflowWrap: "anywhere" }}>
      <Typography component="h2" variant="subtitle1" gutterBottom>
        {t("transitFeedCredentials")}
      </Typography>
      <Typography variant="body2">
        {t.rich("transitCredentialsOnHost", {
          id: proposalId,
          code: (chunks) => <code>{chunks}</code>,
        })}
      </Typography>
    </Paper>
  );
}
