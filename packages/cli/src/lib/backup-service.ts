import { rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "@openmapx/core/release-files";
import { services } from "@openmapx/core/server";
import { z } from "zod";
import { type ComposeContext, dockerCompose, listRunningServices } from "./backup-common";
import { currentHostLease } from "./host-effect";

type BackupIntent = Pick<
  NonNullable<services.ExtensionRecord["pending"]>,
  "runningBefore" | "backup"
>;

export function backupIntent(
  name: string,
  targets: string[],
  running: Set<string>,
  held: readonly string[],
) {
  return {
    runningBefore: [...running].filter((service) => held.includes(service)),
    backup: { name, services: targets, complete: false },
  } satisfies BackupIntent;
}

/** A dead archive writer leaves exactly the same stopped container as an operator stop. */
export async function recoverBackupServices(ctx: ComposeContext, pending: BackupIntent) {
  if (!pending.backup || pending.backup.complete) return;
  const running = await listRunningServices(ctx);
  for (const service of pending.backup.services) {
    if (!pending.runningBefore.includes(service) || running.has(service)) continue;
    if (!currentHostLease()?.targets.includes(service))
      throw new Error("Missing backup recovery lease");
    await dockerCompose(ctx, ["start", service]);
    if (!(await listRunningServices(ctx)).has(service))
      throw new Error(`Backup target ${service} did not restart`);
  }
}

// The store lock serializes archives. A plain backup holds only one service
// lease at a time, so each stop needs its own fresh running-service baseline.
const file = (infraDir: string) => join(infraDir, "state/backup-create.json");
const serviceId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const intent = z.strictObject({
  leaseId: z.uuid(),
  runningBefore: z.array(serviceId).max(1),
  backup: z.strictObject({
    name: z.string().min(1).max(256),
    services: z.tuple([serviceId]),
    complete: z.literal(false),
  }),
});

export function recordBackupService(
  infraDir: string,
  name: string,
  service: string,
  running: Set<string>,
) {
  const held = currentHostLease();
  if (!held?.targets.includes(service)) throw Error("Missing backup lease");
  const pending = intent.parse({
    leaseId: held.leaseId,
    ...backupIntent(name, [service], running, held.targets),
  });
  atomicWrite(file(infraDir), JSON.stringify(pending), 0o600);
}

export function forgetBackupService(infraDir: string) {
  rmSync(file(infraDir), { force: true });
}

export function readBackupService(infraDir: string) {
  const bytes = services.readOwnedStateFile(file(infraDir), 4096, () => true);
  return bytes ? intent.parse(JSON.parse(bytes.toString("utf8"))) : null;
}
