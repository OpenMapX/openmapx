import type { WebSdk } from "./contract";
import { bindHost, standInHost } from "./host";

/**
 * Binds the members a unit test needs; every other member keeps throwing.
 * Each call replaces the previous one, so call `provideWebSdkHost({})` to reset.
 */
export function provideWebSdkHost(host: Partial<WebSdk>): void {
  bindHost({ ...standInHost(), ...host });
}
