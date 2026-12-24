import { compassPoint } from "@openmapx/core";
import { useTranslations } from "next-intl";

/** Short compass point the wind comes from, in the app's language: "SO" in German for 135°. */
export function useWindDirection(): (degrees: number | null | undefined) => string | undefined {
  const t = useTranslations("weather.compass");
  return (degrees) => {
    const point = degrees == null ? undefined : compassPoint(degrees);
    return point && t(point);
  };
}
