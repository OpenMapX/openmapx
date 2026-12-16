import type { IntegrationStore } from "@openmapx/cli/integration-store";
import type { OpsRuntime } from "./runtime";

export function installIntegrationRuntime(runtime: OpsRuntime, store: IntegrationStore): void {
  runtime["catalogIntegration.inspect"] = (operation, context) =>
    store.inspect(operation, context.signal);
  runtime["catalogIntegration.publish"] = (operation, context) =>
    store.publish(operation, context.signal);
  runtime["catalogIntegration.settle"] = (operation, context) =>
    store.settle(operation, context.signal);
  runtime["catalogIntegration.remove"] = (operation, context) =>
    store.remove(operation, context.signal);
  runtime["installedIntegrations.inspect"] = () => store.list();
}
