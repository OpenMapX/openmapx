/**
 * Central diagnostic logging sink for `@openmapx/core` and built-in backend
 * integrations that run without a request-scoped `IntegrationContext.logger`.
 *
 * Keeping `console.*` inside this single module lets Biome enforce `noConsole`
 * across `packages/core/src/**` and `integrations/**` while keeping diagnostic
 * output observable by runtime harnesses and tests.
 */
export const coreLog = {
  info(...args: unknown[]): void {
    console.log(...args);
  },
  warn(...args: unknown[]): void {
    console.warn(...args);
  },
  error(...args: unknown[]): void {
    console.error(...args);
  },
};
