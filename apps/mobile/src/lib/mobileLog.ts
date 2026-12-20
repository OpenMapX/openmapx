/**
 * Central diagnostic logging sink for `@openmapx/mobile`.
 *
 * Keeping `console.*` inside this single module lets Biome enforce `noConsole`
 * across `apps/mobile/src/**`.
 */
export const mobileLog = {
  error(...args: unknown[]): void {
    console.error(...args);
  },
};
