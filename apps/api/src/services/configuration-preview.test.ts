import { afterEach, describe, expect, it, vi } from "vitest";
import { serviceFixture } from "../routes/__tests__/helpers/service-admin-fixtures";
import {
  closeAdministrativeConfigurationRead,
  openAdministrativeConfigurationRead,
  withAdministrativeConfigurationReadScope,
} from "./administrative-configuration-context";
import { parseOverlay } from "./configuration-overlay";
import { mergeOverlay } from "./configuration-preview";
import { encrypt, secretAad } from "./secrets";

afterEach(() => {
  vi.unstubAllEnvs();
});

async function preview(
  serviceId: string,
  key: string,
  action: "set" | "delete",
  stored = true,
  ownerExtensionId: string | null = null,
) {
  vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0x71).toString("base64url"));
  const at = new Date();
  const context = openAdministrativeConfigurationRead({
    services: [serviceFixture(serviceId)],
    integrations: [],
    env: {},
    serviceRows: [],
    integrationRows: [],
    serviceSecretRows: stored
      ? [
          {
            serviceId,
            key,
            ...encrypt("private", secretAad.serviceSecret(serviceId, key)),
            ownerExtensionId,
            createdAt: at,
            updatedAt: at,
            updatedByUserId: null,
          },
        ]
      : [],
    integrationSecretRows: [],
    extensionSettingRows: [],
  });
  const overlay = parseOverlay({
    purpose: "service-secret",
    coordinatorMode: "ensure-running",
    changes: [
      {
        kind: "service-secret",
        serviceId,
        key,
        action,
        ...(action === "set" ? { value: "private" } : {}),
      },
    ],
  });
  try {
    const merged = await withAdministrativeConfigurationReadScope(context, () =>
      mergeOverlay(context, overlay),
    );
    expect(context.serviceSecretRows).toHaveLength(stored ? 1 : 0);
    return merged.serviceSecretRows;
  } finally {
    closeAdministrativeConfigurationRead(context);
  }
}

describe("service credential preview", () => {
  it("can remove a stored field that outlived its declaration without changing the source", async () => {
    await expect(preview("motis", "RETIRED", "delete")).resolves.toEqual([]);
  });
  it("does not allow writing undeclared values or removing arbitrary missing fields", async () => {
    await expect(preview("motis", "RETIRED", "set")).rejects.toThrow("Undeclared");
    await expect(preview("motis", "RETIRED", "delete", true, "other")).rejects.toThrow(
      "Undeclared",
    );
    await expect(preview("motis", "RETIRED", "delete", false)).rejects.toThrow("Undeclared");
  });
  it.each([
    ["dawarich-app", "DATABASE_PASSWORD"],
    ["data-manager", "TRANSITOUS_API_KEYS"],
  ])("protects %s managed values even when not declared", async (service, key) => {
    await expect(preview(service, key, "delete")).rejects.toThrow("Managed credential");
  });
});
