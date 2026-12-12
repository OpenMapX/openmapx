import { spawnSync } from "node:child_process";
import { constants as C, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import type { AnchoredDirectory } from "@openmapx/core/build-artifacts";
import {
  artifactImportPreviewSchema,
  artifactStageClaimSchema,
  canonicalJson,
  stageClaimSettlementSchema,
  stageInspectionBindingSchema,
  transferStageSchema,
} from "@openmapx/core/ops";
import z from "zod/v4";
import { absent, failed } from "./errors";

const id = z.uuid();
const integrationClaimRecordSchema = z.strictObject({
  claim: artifactStageClaimSchema,
  settlement: stageClaimSettlementSchema.nullable(),
  preparation: z.record(z.string(), z.unknown()).nullable(),
  transactionId: z.uuid().nullable(),
});
const metaSchema = z.strictObject({
  stage: transferStageSchema,
  ownerId: z.string().min(1).max(128),
  operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  createdAt: z.number().safe().int(),
  policyRevision: z.string().regex(/^[a-f0-9]{64}$/),
  declaredBytes: z.number().safe().int().nonnegative().nullable(),
  expectedSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  reservedBytes: z.number().safe().int().nonnegative(),
  directory: z.strictObject({ dev: z.string(), ino: z.string() }),
  content: z
    .strictObject({
      dev: z.string(),
      ino: z.string(),
      size: z.string(),
      mtimeNs: z.string(),
      ctimeNs: z.string(),
    })
    .nullable(),
  integrationInspection: stageInspectionBindingSchema.nullable().default(null),
  importPreview: z
    .strictObject({
      preview: artifactImportPreviewSchema,
      targetFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      preparationId: z.uuid(),
    })
    .nullable()
    .default(null),
  claims: z.array(integrationClaimRecordSchema).max(8).default([]),
  attempts: z
    .array(
      z.strictObject({
        attemptId: z.uuid(),
        openedAt: z.number().int().safe(),
        deadlineAt: z.number().int().safe(),
      }),
    )
    .max(32),
});
export type Meta = z.infer<typeof metaSchema>;

/** The sole on-disk format and writer lock for stage metadata. Keep writes
 * synchronous: no I/O with a caller, stream or purpose runs under the lock.
 * A sweep snapshot is only a work list. Callers must re-read before deletion. */
export class StageRecords {
  constructor(private readonly records: AnchoredDirectory) {}
  withWriter<T>(run: () => T): T {
    if (process.platform === "linux") {
      // Reopen the pinned directory for an independent open file description.
      // flock locks fd 3 without resolving a caller-supplied path. The parent
      // keeps the lock until close, including automatic close on process death.
      this.records.check();
      const fd = openSync(this.records.anchor, C.O_RDONLY | C.O_DIRECTORY);
      try {
        const lock = spawnSync("/usr/bin/flock", ["-n", "3"], {
          stdio: ["ignore", "ignore", "ignore", fd],
          env: {},
          timeout: 2000,
          killSignal: "SIGKILL",
        });
        // A legacy directory lock has no provable owner. Never reclaim it.
        if (
          lock.error ||
          lock.status !== 0 ||
          lstatSync(this.records.name("writer"), { throwIfNoEntry: false })
        )
          failed(503, "Artifact transfer state is busy or unavailable");
        return run();
      } finally {
        closeSync(fd);
      }
    }
    let guard: AnchoredDirectory;
    try {
      mkdirSync(this.records.name("writer"), { mode: 0o700 });
      guard = this.records.directory("writer");
    } catch {
      failed(503, "Artifact transfer state is busy or unavailable");
    }
    try {
      return run();
    } finally {
      const stat = { dev: String(guard.stat.dev), ino: String(guard.stat.ino) };
      guard.close();
      this.records.removeDirectory("writer", stat);
    }
  }
  load(stageId: string): Meta {
    id.parse(stageId);
    try {
      const meta = metaSchema.parse(
        JSON.parse(this.records.read(`${stageId}.json`, 30000).toString("utf8")),
      );
      if (meta.stage.stageId !== stageId) throw Error("Stage identity changed");
      return meta;
    } catch (error) {
      if (absent(error)) failed(404, "Artifact stage not found");
      throw error;
    }
  }
  save(meta: Meta) {
    this.records.write(`${meta.stage.stageId}.json`, canonicalJson(metaSchema.parse(meta)));
  }
  private names() {
    return this.records.listBounded(10005).filter((name) => /^[a-f0-9-]{36}\.json$/.test(name));
  }
  all(): Meta[] {
    return this.names().map((name) => this.load(name.slice(0, -5)));
  }

  /** A non-mutating capacity check inside an existing reservation. If a
   * concurrent metadata replacement interrupted the read, retry under lock.
   * Any reservation change itself still requires a fresh locked check. */
  observeCapacity(): Meta[] {
    try {
      return this.all();
    } catch {
      return this.withWriter(() => this.all());
    }
  }

  remove(stageId: string) {
    this.records.removeFile(`${id.parse(stageId)}.json`);
  }
  sweepCandidates() {
    return this.withWriter(() => {
      const names = this.names().sort();
      let after = "";
      try {
        after = z
          .strictObject({ after: z.string().max(64) })
          .parse(JSON.parse(this.records.read("sweep-cursor.json", 1024).toString("utf8"))).after;
      } catch (error) {
        if (!absent(error)) throw error;
      }
      const ordered = [
        ...names.filter((name) => name > after),
        ...names.filter((name) => name <= after),
      ].slice(0, 1000);
      const entries = ordered.map((name) => this.load(name.slice(0, -5)));
      this.records.write("sweep-cursor.json", JSON.stringify({ after: ordered.at(-1) ?? "" }));
      return entries.map((meta) => ({
        stageId: meta.stage.stageId,
        ownerId: meta.ownerId,
        expiresAt: meta.stage.expiresAt,
        cleanup: meta.stage.cleanup,
        mayNeedRecovery: ["uploading", "validating", "failed"].includes(meta.stage.state),
      }));
    });
  }
}
