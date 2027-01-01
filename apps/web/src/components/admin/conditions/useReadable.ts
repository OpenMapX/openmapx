import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";

/**
 * Any JSON value of the service as one line: a person decides on it, so
 * nothing of it is dropped and nothing of it is shown as the kind of thing it
 * is. Numbers keep every digit.
 */
export function useReadable(): (value: unknown) => string {
  const t = useTranslations("adminConditions");
  const locale = useLocale();
  return useMemo(() => {
    const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 20 });
    const words = (value: unknown): string => {
      if (typeof value === "string") return value || "—";
      if (typeof value === "number") return number.format(value);
      if (typeof value === "boolean") return t("yesNo", { value: String(value) });
      if (Array.isArray(value)) return value.map(words).join(", ") || "—";
      if (value !== null && typeof value === "object")
        return (
          Object.entries(value)
            .map(([key, entry]) =>
              entry !== null && typeof entry === "object" && !Array.isArray(entry)
                ? `${key} (${words(entry)})`
                : `${key}: ${words(entry)}`,
            )
            .join(", ") || "—"
        );
      return "—";
    };
    return words;
  }, [t, locale]);
}
