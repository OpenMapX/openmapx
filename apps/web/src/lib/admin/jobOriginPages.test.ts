import { expect, it } from "vitest";
import { jobOriginPage } from "./jobOriginPages";

it.each([
  ["service.restart", { service: "valhalla" }, "/admin/system/services/valhalla"],
  ["service.stop", { service: "demo/service" }, "/admin/system/services/demo%2Fservice"],
  ["service.restart", {}, null],
  ["service.restart", null, null],
  ["service.restart", { service: 3 }, null],
  ["service.restart", { service: ".." }, null],
  ["backup.copy.run", null, "/admin/system/backups"],
  ["extension.install", null, "/admin/extensions"],
  ["system.update", null, "/admin/system/updates"],
  ["system.converge", null, "/admin/system/updates"],
  ["system.revert", null, "/admin/system/updates"],
  ["system.diagnostics.collect", null, null],
  ["demo:refresh", null, null],
])("links %s back to its originating page", (type, payload, expected) => {
  expect(jobOriginPage(type as string, payload)).toBe(expected);
});
