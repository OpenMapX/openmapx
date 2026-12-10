import { RESTORE_REPLAY_PENDING_MESSAGE, RestoreReplayPendingError } from "@openmapx/core/jobs";
import { describe, expect, it, vi } from "vitest";
import { applyRequiredMigrations } from "./startup-migrations.js";

const replayed = async () => {};

describe("applyRequiredMigrations", () => {
  it("completes the required migration before startup can continue", async () => {
    const order: string[] = [];
    const migration = Promise.withResolvers<void>();
    const startup = applyRequiredMigrations({
      migrationsDirectory: "/app/migrations",
      directoryExists: () => true,
      assertNoPendingRestoreReplay: async () => {
        order.push("check-replay");
      },
      migrate: async () => {
        order.push("migrate");
        await migration.promise;
      },
    }).then(() => order.push("continue-startup"));

    await vi.waitFor(() => expect(order).toEqual(["check-replay", "migrate"]));
    migration.resolve();
    await startup;
    expect(order).toEqual(["check-replay", "migrate", "continue-startup"]);
  });

  it("refuses to migrate a restored database whose erasures are not replayed", async () => {
    const migrate = vi.fn();

    const refusal = applyRequiredMigrations({
      migrationsDirectory: "/app/migrations",
      directoryExists: () => true,
      assertNoPendingRestoreReplay: async () => {
        throw new RestoreReplayPendingError();
      },
      migrate,
    });

    // Passed on unchanged, so the API start and the one-off migration print the same text.
    await expect(refusal).rejects.toBeInstanceOf(RestoreReplayPendingError);
    await expect(refusal).rejects.toThrow(RESTORE_REPLAY_PENDING_MESSAGE);
    expect(migrate).not.toHaveBeenCalled();
  });

  it("rejects a failed migration so startup never reaches its listener", async () => {
    const listen = vi.fn();

    await expect(
      (async () => {
        await applyRequiredMigrations({
          migrationsDirectory: "/app/migrations",
          directoryExists: () => true,
          assertNoPendingRestoreReplay: replayed,
          migrate: async () => {
            throw new Error("database refused migration");
          },
        });
        listen();
      })(),
    ).rejects.toThrow("Required database migration failed");

    expect(listen).not.toHaveBeenCalled();
  });

  it("rejects a missing migration artifact rather than skipping schema setup", async () => {
    const migrate = vi.fn();

    await expect(
      applyRequiredMigrations({
        migrationsDirectory: "/app/migrations",
        directoryExists: () => false,
        assertNoPendingRestoreReplay: replayed,
        migrate,
      }),
    ).rejects.toThrow("Required database migrations are missing");

    expect(migrate).not.toHaveBeenCalled();
  });
});
