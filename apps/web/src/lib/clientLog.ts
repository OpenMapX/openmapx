/**
 * Central diagnostic logging sink for `@openmapx/web` browser code.
 *
 * Keeping `console.*` inside this single module lets Biome enforce `noConsole`
 * across `apps/web/src/**` while preserving structured error-boundary and
 * runtime diagnostics for browser verification and tests.
 */
export const clientLog = {
  warn(...args: unknown[]): void {
    console.warn(...args);
  },
  error(...args: unknown[]): void {
    console.error(...args);
  },
};
