import Box from "@mui/material/Box";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

/** What only some readers want to know, behind a line that says so. */
export function Details({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <Box component="details" sx={{ typography: "body2" }}>
      <Box component="summary" sx={{ cursor: "pointer", color: "text.secondary" }}>
        {summary}
      </Box>
      {children}
    </Box>
  );
}

/** The service's own words, which are English and name every particular. */
export function ServiceDetails({ message }: { message: string }) {
  const t = useTranslations("adminConditions");
  return (
    <Details summary={t("serviceWords")}>
      <Box lang="en" sx={{ overflowWrap: "anywhere" }}>
        {message}
      </Box>
    </Details>
  );
}
