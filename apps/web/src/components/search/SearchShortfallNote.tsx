"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { useCapabilities } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { ResultNotice } from "@/components/ui/ResultNotice";
import type { SearchShortfallState } from "./searchShortfall";

/** Says that nothing matches, or that this server has no search for places at all. */
function NoMatches({ coverageShown }: { coverageShown: boolean }) {
  const t = useTranslations("search");
  const { offers } = useCapabilities();
  return (
    <Typography
      role="status"
      variant="body2"
      component="div"
      sx={{ px: 2, py: 1.5, color: "text.secondary" }}
    >
      {t(coverageShown || offers("geocoding") ? "suggestionsNone" : "addressesNotOffered")}
    </Typography>
  );
}

/** Says why a search offers no place, and searches again where that can help. */
export function SearchShortfallNote({
  kind,
  pending,
  retry,
  coverageShown = false,
}: SearchShortfallState & {
  /** Whether the list already tells what this server can search. */
  coverageShown?: boolean;
}) {
  const t = useTranslations("search");
  const tc = useTranslations("common");
  if (kind === "none") return <NoMatches coverageShown={coverageShown} />;
  return (
    // The press must not take the focus from the field, which closes its list.
    <Box sx={{ p: 1 }} onMouseDown={(e) => e.preventDefault()}>
      <ResultNotice
        tone={kind === "failed" ? "error" : "info"}
        pending={pending}
        action={{
          label: tc("retry"),
          kind: "retry",
          onClick: () => {
            if (!pending) retry();
          },
        }}
      >
        {t(kind === "failed" ? "suggestionsFailed" : "suggestionsIncomplete")}
      </ResultNotice>
    </Box>
  );
}
