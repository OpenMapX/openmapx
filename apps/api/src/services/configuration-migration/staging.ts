import { randomBytes } from "node:crypto";
import { uuidv7 } from "@openmapx/core/ids/uuidv7";
import { canonicalJson } from "@openmapx/core/ops";
import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "../../db";
import { configurationMigrationPreview } from "../../db/schema";
import type { ConfigurationWriteTransaction } from "../administrative-configuration-writer-owner";
import { decrypt, encrypt, secretAad } from "../secrets";

export class MigrationConflict extends Error {
  constructor() {
    super("Migration preview is unavailable or changed; create a fresh preview");
  }
}
export type MigrationStage = {
  version: 1;
  actorId: string;
  kind: "migration" | "credentials";
  previewId: string;
  fingerprint: string;
  expiresAt: string;
  value: unknown;
};
const stages = new WeakSet<MigrationStage>();
function immutableStage<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) immutableStage(child);
    Object.freeze(value);
  }
  return value;
}
export function assertRetainedMigrationStage(stage: MigrationStage) {
  if (!stages.has(stage) || !Object.isFrozen(stage)) throw new MigrationConflict();
}
function sealed(stage: MigrationStage) {
  const text = canonicalJson(stage);
  if (Buffer.byteLength(text) > 1179648) throw new MigrationConflict();
  return encrypt(text, secretAad.configurationMigrationPreview(stage.previewId));
}
/** A successful transfer already deleted its preview in the same transaction. */
export async function pruneMigrationStages() {
  return db
    .delete(configurationMigrationPreview)
    .where(lt(configurationMigrationPreview.expiresAt, new Date()))
    .returning({ id: configurationMigrationPreview.id });
}

let stagePruneTimer: ReturnType<typeof setInterval> | undefined;

export function startMigrationStagePruning(): void {
  if (stagePruneTimer) return;
  stagePruneTimer = setInterval(() => {
    void pruneMigrationStages().catch(() => {});
  }, 60000);
  stagePruneTimer.unref();
}

export function stopMigrationStagePruning(): void {
  clearInterval(stagePruneTimer);
  stagePruneTimer = undefined;
}

export async function retainMigrationStage(input: {
  actorId: string;
  kind: MigrationStage["kind"];
  value: unknown;
}) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(71955,1)`);
    await tx
      .delete(configurationMigrationPreview)
      .where(lt(configurationMigrationPreview.expiresAt, new Date()));
    const [counts] = await tx
      .select({
        total: sql<number>`count(*)::int`,
        actor: sql<number>`count(*) filter (where ${configurationMigrationPreview.actorUserId} = ${input.actorId})::int`,
      })
      .from(configurationMigrationPreview);
    if (!counts || counts.total >= 4096 || counts.actor >= 100) throw new MigrationConflict();
    const stage: MigrationStage = {
      ...input,
      version: 1,
      previewId: uuidv7(),
      fingerprint: randomBytes(32).toString("hex"),
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    };
    await tx.insert(configurationMigrationPreview).values({
      id: stage.previewId,
      actorUserId: stage.actorId,
      kind: stage.kind,
      intentFingerprint: stage.fingerprint,
      ...sealed(stage),
      createdAt: new Date(new Date(stage.expiresAt).getTime() - 600000),
      expiresAt: new Date(stage.expiresAt),
    });
    immutableStage(stage);
    stages.add(stage);
    return stage;
  });
}
export async function readMigrationStage(
  input: { actorId: string; previewId: string; fingerprint: string; kind: MigrationStage["kind"] },
  database: ConfigurationWriteTransaction = db,
) {
  const [row] = await database
    .select()
    .from(configurationMigrationPreview)
    .where(
      and(
        eq(configurationMigrationPreview.id, input.previewId),
        eq(configurationMigrationPreview.actorUserId, input.actorId),
        eq(configurationMigrationPreview.kind, input.kind),
        eq(configurationMigrationPreview.intentFingerprint, input.fingerprint),
      ),
    );
  if (!row || row.expiresAt <= new Date()) throw new MigrationConflict();
  try {
    const stage: MigrationStage = JSON.parse(
      decrypt(row, secretAad.configurationMigrationPreview(row.id)),
    );
    if (
      stage.version !== 1 ||
      stage.actorId !== row.actorUserId ||
      stage.kind !== row.kind ||
      stage.previewId !== row.id ||
      stage.fingerprint !== row.intentFingerprint ||
      stage.expiresAt !== row.expiresAt.toISOString()
    )
      throw new MigrationConflict();
    immutableStage(stage);
    stages.add(stage);
    return stage;
  } catch {
    throw new MigrationConflict();
  }
}
export async function replaceMigrationStage(input: {
  actorId: string;
  previewId: string;
  fingerprint: string;
  kind: MigrationStage["kind"];
  value: unknown;
}) {
  return db.transaction(async (tx) => {
    const stage = await readMigrationStage(input, tx),
      fingerprint = randomBytes(32).toString("hex"),
      next = { ...stage, fingerprint, value: input.value };
    const rows = await tx
      .update(configurationMigrationPreview)
      .set({ intentFingerprint: fingerprint, ...sealed(next) })
      .where(
        and(
          eq(configurationMigrationPreview.id, input.previewId),
          eq(configurationMigrationPreview.intentFingerprint, input.fingerprint),
          sql`${configurationMigrationPreview.expiresAt} > now()`,
        ),
      )
      .returning({ id: configurationMigrationPreview.id });
    if (rows.length !== 1) throw new MigrationConflict();
    immutableStage(next);
    stages.add(next);
    return next;
  });
}
export async function consumeMigrationStage(
  stage: MigrationStage,
  database: ConfigurationWriteTransaction,
) {
  assertRetainedMigrationStage(stage);
  const rows = await database
    .delete(configurationMigrationPreview)
    .where(
      and(
        eq(configurationMigrationPreview.id, stage.previewId),
        eq(configurationMigrationPreview.actorUserId, stage.actorId),
        eq(configurationMigrationPreview.intentFingerprint, stage.fingerprint),
        eq(configurationMigrationPreview.kind, stage.kind),
        sql`${configurationMigrationPreview.expiresAt} > now()`,
      ),
    )
    .returning({ id: configurationMigrationPreview.id });
  if (rows.length !== 1) throw new MigrationConflict();
}
