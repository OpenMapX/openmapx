import type { WebIntegrationModule } from "./contract";

/**
 * Names the slots a bundle fills. An identity function in the package itself,
 * not a host member, so a module that calls it at top level also loads in an
 * author's unit test before any host is provided.
 */
export function defineWebIntegration<T extends WebIntegrationModule>(module: T): T {
  return module;
}
