import { useTranslations } from "next-intl";
import { useCallback } from "react";

/** What a WMO weather code says, in the app's language. */
export function useWeatherCondition(): (code: number) => string {
  const t = useTranslations("weather.conditions");
  return useCallback((code) => (t.has(String(code)) ? t(String(code)) : t("unknown")), [t]);
}
