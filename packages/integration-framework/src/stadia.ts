/** Stadia requires a key even when its host was set explicitly. */
export function isStadiaValhalla(url: string): boolean {
  const host = URL.parse(url)?.hostname.replace(/\.+$/, "");
  return host === "stadiamaps.com" || !!host?.endsWith(".stadiamaps.com");
}
