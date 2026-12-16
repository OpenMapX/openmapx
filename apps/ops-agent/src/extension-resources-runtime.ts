import {
  createExtensionResources,
  type ExtensionResourcesOptions,
} from "@openmapx/cli/extension-resources";
import type { OpsRuntime } from "./runtime";

export function installExtensionResourcesRuntime(
  runtime: OpsRuntime,
  options: ExtensionResourcesOptions,
): void {
  const resources = createExtensionResources(options);
  runtime["extensionVolumes.inspect"] = (operation, context) =>
    resources.inspectVolumes(operation, context.signal);
  runtime["extensionVolumes.remove"] = (operation, context) =>
    resources.removeVolumes(operation, context.signal);
  runtime["extensionNetworks.remove"] = (operation, context) =>
    resources.removeNetworks(operation, context.signal);
}
