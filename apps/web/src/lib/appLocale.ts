/** The language the app is shown in, for code outside React; components use `useLocale`. */
export function appLocale(): string {
  return document.documentElement.lang || "en";
}
