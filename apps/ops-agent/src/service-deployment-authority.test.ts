import { opsOperationSchema } from "@openmapx/core/ops";
import { expect, it } from "vitest";

it.each([
  "service.start",
  "service.recreate",
  "service.recreateIsolated",
  "service.pull",
  "service.remove",
  "stack.render",
  "serviceSelection.apply",
  "configurationMaintenance.prepare",
  "configuration.candidate.retain",
  "serviceRepository.publish",
  "catalogIntegration.publish",
  "extensionDatabase.provision",
  "extensionVolumes.remove",
  "extensionNetworks.remove",
])("refuses retired %s at the contract boundary", (kind) => {
  expect(() => opsOperationSchema.parse({ kind, serviceId: "motis" })).toThrow();
});
