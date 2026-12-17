import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  installStandaloneIntegration,
  removeStandaloneIntegration,
} from "../src/lib/standalone-integrations";
import { artifact, fixture, record, roots } from "./fixtures/integration-store";

const audit = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/control-audit", () => ({ appendControlAudit: audit }));
let host: ReturnType<typeof fixture>;
vi.mock("../src/lib/extension-host", () => ({
  extensionStores: () => ({ integrations: host.store }),
}));
vi.mock("../src/lib/paths", () => ({
  repoPaths: () => ({ root: host.root, infraDir: join(host.root, "infra/docker") }),
  resolveInvocationPath: (name: string) => name,
}));
vi.mock("../src/lib/host-effect", () => ({
  withHostTargets: async (_input: unknown, run: () => Promise<void>) => run(),
}));
beforeEach(() => {
  host = fixture();
  audit.mockReset();
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
it("installs only the reviewed bytes, cleans up and removes locally by id", async () => {
  const id = "intg-demo";
  const pin = await artifact(host, id);
  const options = { source: pin.path, artifact: true, sha256: pin.sha256 };
  await expect(
    installStandaloneIntegration({ ...options, sha256: "a".repeat(64) }),
  ).rejects.toThrow(/mismatch/);
  expect(record(host, id)).toBeUndefined();
  await installStandaloneIntegration(options);
  expect(record(host, id)).toMatchObject({ extensionId: null });
  expect(
    readdirSync(services.integrationUploadsDirectory(join(host.root, "infra/docker"))),
  ).toEqual([]);
  expect(JSON.stringify(audit.mock.calls)).not.toContain(pin.path);
  await removeStandaloneIntegration(id);
  expect(record(host, id)).toBeUndefined();
  await removeStandaloneIntegration(id);
  expect(audit).toHaveBeenLastCalledWith(expect.anything(), {
    action: "integration.remove",
    integrationId: id,
    phase: "unchanged",
  });
});
it("refuses a built-in or invalid id without publishing", async () => {
  const pin = await artifact(host, "example-routing");
  await expect(
    installStandaloneIntegration({ source: pin.url, artifact: true, sha256: pin.sha256 }),
  ).rejects.toThrow();
  await expect(removeStandaloneIntegration("../invalid")).rejects.toThrow();
  expect(record(host, "example-routing")).toBeUndefined();
});
