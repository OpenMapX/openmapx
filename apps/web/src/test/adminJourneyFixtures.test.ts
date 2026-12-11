import {
  accountAdminOperations,
  activityAdminOperations,
  dataManagerAdminOperations,
  extensionAdminOperations,
  integrationAdminOperations,
  privacyAdminOperations,
  serviceAdminOperations,
} from "@openmapx/core/api-contracts";
import { describe, expect, it } from "vitest";
import backupStates from "../../e2e/admin-backup-states.json";
import fixtures from "../../e2e/admin-fixtures.json";
import updateStates from "../../e2e/admin-update-states.json";

type Operation = {
  method: string;
  path: string;
  responses: Partial<Record<number, { schema?: { parse(value: unknown): unknown } }>>;
};
const operations = Object.values({
  ...accountAdminOperations,
  ...privacyAdminOperations,
  ...activityAdminOperations,
  ...dataManagerAdminOperations,
  ...extensionAdminOperations,
  ...integrationAdminOperations,
  ...serviceAdminOperations,
}) as unknown as readonly Operation[];

/** `base` with `overrides` merged in, as the fixture server merges an update state. */
function merged(base: unknown, overrides: unknown): unknown {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isRecord(base) || !isRecord(overrides)) return overrides;
  return Object.fromEntries(
    [...new Set([...Object.keys(base), ...Object.keys(overrides)])].map((key) => [
      key,
      key in overrides ? merged(base[key], overrides[key]) : base[key],
    ]),
  );
}

/** Answers that come from the auth service rather than an admin operation contract. */
const AUTH_ROUTES = new Set(["/api/me", "/api/auth/get-session", "/api/auth/admin/list-users"]);

describe("admin journey fixtures", () => {
  it.each(Object.entries(fixtures).filter(([path]) => !AUTH_ROUTES.has(path)))(
    "answers %s with a body its admin contract accepts",
    (path, body) => {
      const gets = operations.filter((entry) => entry.method === "GET");
      // A fixture for one record answers its templated path, such as `/requests/:id`.
      const operation =
        gets.find((entry) => entry.path === path) ??
        gets.find((entry) =>
          new RegExp(`^${entry.path.replace(/:[A-Za-z]+/g, "[^/]+")}$`).test(path),
        );
      expect(operation?.responses[200]?.schema).toBeDefined();
      expect(() => operation?.responses[200]?.schema?.parse(body)).not.toThrow();
    },
  );

  it.each(
    Object.entries(updateStates).flatMap(([state, answers]) =>
      Object.entries(answers).map(([path, overrides]) => [state, path, overrides] as const),
    ),
  )("answers %s's %s with a body its admin contract accepts", (_state, path, overrides) => {
    const operation = operations.find((entry) => entry.method === "GET" && entry.path === path);
    const body = merged((fixtures as Record<string, unknown>)[path], overrides);
    expect(operation?.responses[200]?.schema).toBeDefined();
    expect(() => operation?.responses[200]?.schema?.parse(body)).not.toThrow();
  });

  it.each(
    Object.entries(backupStates).flatMap(([state, answers]) =>
      Object.entries(answers).map(([path, overrides]) => [state, path, overrides] as const),
    ),
  )(
    "answers backup state %s's %s with a body its admin contract accepts",
    (_state, path, overrides) => {
      const operation = operations.find((entry) => entry.method === "GET" && entry.path === path);
      const body = merged((fixtures as Record<string, unknown>)[path], overrides);
      expect(operation?.responses[200]?.schema).toBeDefined();
      expect(() => operation?.responses[200]?.schema?.parse(body)).not.toThrow();
    },
  );

  it("offers every state the Backups page is shown in", () => {
    expect(Object.keys(backupStates).sort()).toEqual(
      [
        "copy-failed",
        "empty",
        "failed",
        "no-target",
        "normal",
        "offhost",
        "recipients-unusable",
        "refused",
        "running",
        "stale",
        "unavailable",
        "unencrypted",
        "unsafe",
        "verify-failed",
        "verify-off",
        "verify-passed",
        "verify-running",
      ].sort(),
    );
    const status = (state: keyof typeof backupStates) =>
      merged(
        fixtures["/api/admin/services/backups/status"],
        (backupStates[state] as Record<string, unknown>)["/api/admin/services/backups/status"] ??
          {},
      ) as Record<string, unknown>;
    expect(status("running").slotHolder).toMatchObject({ type: "backup.schedule.run" });
    expect(status("stale").stale).not.toBeNull();
    expect(status("failed").lastRun).toMatchObject({ outcome: "failed" });
    expect(status("unavailable").inventoryAvailable).toBe(false);
    expect(status("unavailable").nextScheduledAt).toBeNull();
    const staleList = backupStates.stale["/api/admin/services/backups"].backups;
    expect(
      staleList.filter(
        (backup) =>
          backup.scope === "instance" &&
          backup.restorable &&
          backup.createdAt > String(status("stale").lastInstanceBackupAt),
      ),
    ).toEqual([]);
    const unsafe = backupStates.unsafe["/api/admin/services/backups"].backups;
    expect(unsafe.map((backup) => backup.corruptReason)).toEqual(
      expect.arrayContaining(["unsafe_entry", "missing_file"]),
    );
    const target = (state: keyof typeof backupStates) =>
      status(state).target as Record<string, unknown> | null;
    expect(target("normal")).toBeNull();
    expect(target("no-target")).toBeNull();
    expect(target("offhost")).toMatchObject({ lifecycleRule: "present", refusal: null });
    expect(target("offhost")?.copiesNeedingRemovedKey).not.toBeNull();
    expect(target("copy-failed")?.lastCopy).toMatchObject({ outcome: "failed" });
    expect(target("refused")?.refusal).toEqual(expect.any(String));
    expect(status("unencrypted").encryption).toBe("off");
    expect(status("verify-passed").lastRestoreTest).toMatchObject({ ok: true, skipped: null });
    expect(status("verify-failed").lastRestoreTest).toMatchObject({ ok: false, skipped: null });
    expect(status("verify-running")).toMatchObject({
      verifying: true,
      verification: { level: "restore", status: "running" },
    });
    expect(status("verify-off").verifyWeekly).toBe(false);
    expect(status("normal").verifyWeekly).toBe(true);
    expect(status("recipients-unusable").encryption).toBe("unsupported");
    // The strip, the download dialog and the settings agree on the recipients.
    const recipients = (state: keyof typeof backupStates) =>
      (
        merged(
          fixtures["/api/admin/platform/configuration"],
          (backupStates[state] as Record<string, unknown>)["/api/admin/platform/configuration"] ??
            {},
        ) as { values: { backupRecipients: string[] } }
      ).values.backupRecipients;
    for (const state of Object.keys(backupStates) as (keyof typeof backupStates)[]) {
      const encryption = status(state).encryption;
      if (encryption === "on" || encryption === "unsupported")
        expect(recipients(state).length).toBeGreaterThan(0);
      if (encryption === "off") expect(recipients(state)).toEqual([]);
    }
    // The weekly test's switch in the settings agrees with the strip.
    const weeklySwitch = (state: keyof typeof backupStates) => {
      const settings = merged(
        fixtures["/api/admin/settings"],
        (backupStates[state] as Record<string, unknown>)["/api/admin/settings"] ?? {},
      ) as { groups: { settings: { key: string; value: unknown }[] }[] };
      return settings.groups
        .flatMap((group) => group.settings)
        .find((entry) => entry.key === "backups.verifyWeekly")?.value;
    };
    for (const state of Object.keys(backupStates) as (keyof typeof backupStates)[])
      expect(weeklySwitch(state)).toBe(status(state).verifyWeekly);
    // The failed test is the one the list shows on the tested backup.
    const failedTest = status("verify-failed").lastRestoreTest as { backup: string; at: string };
    const tested = backupStates["verify-failed"]["/api/admin/services/backups"].backups.find(
      (backup) => backup.name === failedTest.backup,
    );
    expect(tested?.checks.restoreTest).toMatchObject({ at: failedTest.at, ok: false });
    // A running test names a backup the list shows.
    const running = status("verify-running").verification as { name: string };
    expect(fixtures["/api/admin/services/backups"].backups.map((backup) => backup.name)).toContain(
      running.name,
    );
    // A backup the list marks as copied is among the target's copies.
    const offhost = backupStates.offhost["/api/admin/services/backups"];
    const copies = new Set(offhost.target.copies.map((copy) => copy.name));
    for (const backup of offhost.backups)
      expect(copies.has(backup.name)).toBe(backup.locations.includes("target"));
  });

  it("marks a backup not fully restorable only for a cause the agent reports", () => {
    const known = new Set(["database", "volume", "recovery-kit", "extension-state"]);
    const lists = [
      fixtures["/api/admin/services/backups"].backups,
      ...Object.values(backupStates).map(
        (answers) =>
          (answers as Record<string, { backups?: Record<string, unknown>[] }>)[
            "/api/admin/services/backups"
          ]?.backups ?? [],
      ),
    ] as {
      restorable?: boolean;
      scope?: string;
      components?: { kind: string }[];
    }[][];
    const partial = lists.flat().filter((backup) => backup.restorable === false);
    expect(partial.length).toBeGreaterThan(0);
    for (const backup of partial)
      expect(
        (backup.components ?? []).some((component) => !known.has(component.kind)) ||
          !["instance", "services"].includes(backup.scope ?? ""),
      ).toBe(true);
  });

  it("offers every runtime state the services pages are shown in", () => {
    const all = fixtures as Record<string, unknown>;
    const list = fixtures["/api/admin/services"].services;
    const byId = new Map(list.map((service) => [service.id, service]));
    expect(byId.get("api")).toMatchObject({
      status: "running",
      health: "healthy",
      drift: "current",
    });
    expect(byId.get("valhalla")).toMatchObject({ status: "running", drift: "image" });
    expect(byId.get("pelias")).toMatchObject({ status: "running", health: "unhealthy" });
    expect(byId.get("motis")).toMatchObject({ status: "running", health: "none" });
    expect(byId.get("osrm")).toMatchObject({ status: "restarting", restartCount: 7 });
    expect(byId.get("otp")).toMatchObject({ status: "unverified" });
    expect(
      list.some((service) => service.status === "running" && service.health === "unhealthy"),
    ).toBe(true);
    for (const integration of fixtures["/api/admin/integrations"]) {
      for (const requirement of integration.requires ?? []) {
        if (integration.status === "healthy" && "service" in requirement)
          expect(byId.get(requirement.service)?.status).toBe("running");
      }
    }
    expect(fixtures["/api/admin/services"].summary).toEqual({
      running: 4,
      stopped: 3,
      unknown: 0,
      total: 7,
    });
    expect(all["/api/admin/services/api/stats"]).toMatchObject({ memoryLimitBytes: 2147483648 });
    expect(all["/api/admin/services/valhalla/stats"]).toMatchObject({ memoryLimitBytes: null });
    // A restarting or unverified container has no reading: the stats route answers 404.
    expect(all["/api/admin/services/osrm/stats"]).toBeUndefined();
    expect(all["/api/admin/services/otp/stats"]).toBeUndefined();
    // Each service's page agrees with its row in the list.
    const runtimeKeys = ["enabled", "status", "health", "restartCount", "startedAt", "drift"];
    for (const id of ["api", "valhalla", "pelias", "motis", "osrm", "otp"]) {
      const detail = all[`/api/admin/services/${id}`] as Record<string, unknown>;
      const row = byId.get(id) as Record<string, unknown>;
      expect(detail.manifest).toMatchObject({ id });
      for (const key of [...runtimeKeys, "actions"]) expect(detail[key]).toEqual(row[key]);
    }
  });

  it("offers every state the Updates page is shown in", () => {
    expect(Object.keys(updateStates).sort()).toEqual(
      ["available", "checking", "none", "open", "unreadable", "updating"].sort(),
    );
  });

  it("answers the safe-mode state the integration list asks for, with safe mode off", () => {
    expect((fixtures as Record<string, unknown>)["/api/admin/safe-mode"]).toEqual({
      active: false,
      reason: null,
      integrationId: null,
    });
  });

  it("signs in an administrator with the same identity everywhere", () => {
    const session = fixtures["/api/auth/get-session"];
    expect(fixtures["/api/me"].user).toMatchObject({ id: session.user.id, role: "admin" });
    expect(session.user.role).toBe("admin");
    expect(fixtures["/api/auth/admin/list-users"].users.map((user) => user.id)).toContain(
      session.user.id,
    );
  });
});
