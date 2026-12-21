import type { AttributionLogo } from "@openmapx/mobility-core/licensing";
/** Required branding, from reviewed local assets, never provider image URLs. */
export const ATTRIBUTION_LOGO_ASSETS: Record<
  AttributionLogo,
  { src: string; darkSrc?: string; name: string; href: string }
> = {
  openweather: {
    src: "/attribution/openweather.png",
    darkSrc: "/attribution/openweather-white.png",
    name: "OpenWeather",
    href: "https://openweathermap.org/",
  },
  mapillary: { src: "/mapillary-logo.svg", name: "Mapillary", href: "https://www.mapillary.com/" },
  maptiler: {
    src: "/attribution/maptiler.svg",
    name: "MapTiler",
    href: "https://www.maptiler.com/",
  },
  tdx: { src: "/attribution/tdx.png", name: "TDX", href: "https://tdx.transportdata.tw/" },
};
