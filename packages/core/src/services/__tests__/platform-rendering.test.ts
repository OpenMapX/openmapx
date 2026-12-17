import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assert, expect, it } from "vitest";
import { renderServiceSnippet } from "../compose-renderer";
import { resolvePlatformConfiguration } from "../platform-configuration";
import type { LoadedService } from "../types";

const services: LoadedService[] = [
  "api",
  "web",
  "traefik",
  "tileserver",
  "ops-agent",
  "data-manager",
  "redis",
].map((id) => ({
  manifest: JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, "../../../../../services", id, "service.json"),
      "utf8",
    ),
  ),
  directory: "/synthetic/" + id,
  isBuiltIn: true,
  enabled: true,
}));
// A recovery kit can still contain an adopted domain. Restoring it must not
// leave individual services reading a different origin from the host.
it("materializes the recovery kit's adopted origin in every built-in origin consumer", () => {
  const platform = {
    version: 1 as const,
    domain: { source: "database" as const, value: "new.example.test" },
  };
  const values = resolvePlatformConfiguration({ saved: platform }).values;
  const context = {
    domain: values.domain,
    platform,
    platformValues: values,
    existsSync: () => true,
    allServices: services,
  };
  const byId = (id: string) => {
    const service = services.find((s) => s.manifest.id === id);
    assert.isDefined(service, id);
    return renderServiceSnippet(service, context);
  };
  expect(byId("api").environment).toMatchObject({
    DOMAIN: "new.example.test",
    CORS_ORIGIN: "https://new.example.test",
    BETTER_AUTH_URL: "https://new.example.test",
    PASSKEY_RP_ID: "new.example.test",
    PASSKEY_ORIGIN: "https://new.example.test,openmapx://",
  });
  expect(byId("web").environment?.NEXT_PUBLIC_API_URL).toBe("https://new.example.test");
  expect(byId("tileserver").command).toEqual([
    "--public_url",
    "https://new.example.test/tiles/",
    "--ignore-missing-files",
  ]);
});
