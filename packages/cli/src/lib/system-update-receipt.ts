/** Private, durable client progress. This receipt grants no server authority. */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { atomicWrite, fsyncDirectory } from "@openmapx/core/release-files";
import { services } from "@openmapx/core/server";
import z from "zod/v4";
import { readPrivateOperatorFile } from "./admin-session";
import { resolveInvocationPath } from "./paths";

const stepSchema = z.strictObject({
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/),
  body: z.record(z.string(), z.json()).nullable(),
  response: z.json().optional(),
  finalStatus: z.number().int().min(400).max(499).optional(),
});
const identitySchema = z.strictObject({
  origin: z.url(),
  actorId: z.string().min(1),
  release: z.strictObject({
    releaseId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  configuredSelector: z.string().min(1),
  configurationIdentity: z.string().regex(/^[a-f0-9]{64}$/),
  createBackup: z.boolean().default(true),
});
/**
 * Version 2: one request, the update job, which takes the pre-update backup
 * itself. A version-1 receipt also sent its own backup, preview and apply.
 */
const schema = identitySchema.extend({
  version: z.literal(2),
  createdAt: z.iso.datetime(),
  steps: z.strictObject({ update: stepSchema }),
});
export type SystemUpdateReceipt = z.infer<typeof schema>;
export type UpdateStep = keyof SystemUpdateReceipt["steps"];

const EARLIER_RECEIPT =
  "This receipt was written by an earlier OpenMapX CLI, which took its own backup and sent its own preview and apply; it cannot be resumed. Inspect Activity, then run openmapx update apply with a new receipt.";

export class SystemUpdateReceiptStore {
  readonly path: string;
  constructor(path: string) {
    this.path = resolveInvocationPath(path);
  }
  private parent() {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.uid !== process.geteuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      throw Error("Receipt parent must be a private owned directory");
    return dir;
  }
  read(): SystemUpdateReceipt {
    let raw: unknown;
    try {
      this.parent();
      raw = JSON.parse(readPrivateOperatorFile(this.path, 128 * 1024));
    } catch {
      throw Error("Update receipt unavailable or unsafe; preserve it for inspection");
    }
    const parsed = schema.safeParse(raw);
    if (parsed.success) return parsed.data;
    if ((raw as { version?: unknown } | null)?.version === 1) throw Error(EARLIER_RECEIPT);
    throw Error("Update receipt unavailable or unsafe; preserve it for inspection");
  }
  /** One writer at a time; a second update command is refused at once while one runs. */
  private async locked<T>(run: () => T): Promise<T> {
    const lock = join(this.parent(), `.${basename(this.path)}.lock`);
    // The receipt is wherever the operator put it, so a busy message names the whole path.
    return services.withRecoverableLock(
      lock,
      { purpose: "system-update-receipt", waitMs: 0, name: lock },
      run,
    );
  }
  async create(identity: z.input<typeof identitySchema>): Promise<SystemUpdateReceipt> {
    return this.locked(() => {
      const value = schema.parse({
        ...identity,
        version: 2,
        createdAt: new Date().toISOString(),
        steps: { update: { key: `update:${randomUUID()}`, body: null } },
      });
      const fd = openSync(
        this.path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, JSON.stringify(value));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      fsyncDirectory(dirname(this.path));
      return value;
    });
  }
  async change(edit: (value: SystemUpdateReceipt) => void): Promise<SystemUpdateReceipt> {
    return this.locked(() => {
      const value = this.read();
      edit(value);
      const raw = JSON.stringify(schema.parse(value));
      if (Buffer.byteLength(raw) > 128 * 1024) throw Error("Update receipt limit exceeded");
      atomicWrite(this.path, raw);
      return value;
    });
  }
  async freeze(
    step: UpdateStep,
    body: NonNullable<SystemUpdateReceipt["steps"]["update"]["body"]>,
  ): Promise<SystemUpdateReceipt> {
    return this.change((value) => {
      const before = value.steps[step].body;
      if (before !== null && JSON.stringify(before) !== JSON.stringify(body))
        throw Error("Request body is frozen; receipt identity changed");
      value.steps[step].body = body;
    });
  }
}
