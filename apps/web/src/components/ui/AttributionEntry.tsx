"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { type AttributionDetail, attributionDetailParts } from "@openmapx/core/attribution";
import { useLocale, useTranslations } from "next-intl";
import { AttributionText } from "./AttributionText";

export function AttributionEntry({ entry }: { entry: AttributionDetail }) {
  const t = useTranslations("footer");
  const tc = useTranslations("common");
  const locale = useLocale();
  const parts = attributionDetailParts(entry, {
    modified: tc("dataModified"),
    terms: t("terms"),
    termsOfUse: t("termsOfUse"),
    source: t("sourceLink"),
    additionalSource: t("additionalSource"),
    varies: t("licenceVariesByItem"),
    retrieved: t("retrieved"),
  });
  const secondary = (scope: string | undefined) => scope === "service" || scope === "software";
  const ordered = [
    ...parts.filter((part) => !secondary(part.scope)),
    ...parts.filter((part) => secondary(part.scope)),
  ];
  const counts = new Map<string, number>();
  return (
    <Box component="section" sx={{ minWidth: 0 }}>
      {ordered.map((part) => {
        const id = JSON.stringify(part);
        const count = counts.get(id) ?? 0;
        counts.set(id, count + 1);
        const key = `${id}:${count}`;
        if (part.kind === "source")
          return (
            <Typography
              key={key}
              component="h3"
              sx={{ m: 0, fontSize: "0.9375rem", fontWeight: 600, lineHeight: 1.5 }}
            >
              <AttributionText html={part.html} />
            </Typography>
          );
        if (
          part.iso &&
          /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(part.iso) &&
          Number.isFinite(Date.parse(part.iso))
        ) {
          const when = new Intl.DateTimeFormat(locale, {
            dateStyle: "medium",
            timeStyle: "long",
            timeZone: "UTC",
          }).format(new Date(part.iso));
          return (
            <Box key={key} sx={{ mt: 0.5, color: "text.secondary" }}>
              {t("retrieved")}{" "}
              <time dateTime={part.iso} title={part.iso}>
                {when}
              </time>
            </Box>
          );
        }
        return (
          <Box
            key={key}
            sx={{
              mt: 0.5,
              color: "text.secondary",
              ...(secondary(part.scope) && { fontSize: "0.8125rem" }),
            }}
          >
            {part.subject && (
              <Box component="span" sx={{ mr: 0.75 }}>
                {part.subject}
              </Box>
            )}
            <AttributionText html={part.html} />
          </Box>
        );
      })}
    </Box>
  );
}
