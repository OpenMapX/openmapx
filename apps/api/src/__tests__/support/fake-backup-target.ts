import {
  BackupTargetError,
  type BackupTargetProvider,
  type BackupTargetUpload,
} from "@openmapx/integration-framework/backup-target";

export interface FakeBackupTarget extends BackupTargetProvider {
  /** Every call in order, as `check`, `list`, `put <name>`, `get <name>`, `delete <name>`, `abort <name>`. */
  calls(): string[];
  objects: Map<string, { bytes: Uint8Array; lastModified: string }>;
  uploads: BackupTargetUpload[];
  /** Makes the next calls of `method` throw `error`. */
  failing(method: "check" | "list" | "put" | "get" | "delete" | "abort", error: Error): void;
  /** The text of a stored object. */
  text(name: string): string;
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** An in-memory target that behaves like the provider interface says: a failed put stores nothing. */
export function fakeBackupTarget(
  options: { lifecycleRule?: "present" | "unchecked"; now?: () => Date } = {},
): FakeBackupTarget {
  const log: string[] = [];
  const failures = new Map<string, Error>();
  const objects = new Map<string, { bytes: Uint8Array; lastModified: string }>();
  const uploads: BackupTargetUpload[] = [];
  const now = options.now ?? (() => new Date());
  const fail = (method: string) => {
    const error = failures.get(method);
    if (error) throw error;
  };
  return {
    objects,
    uploads,
    calls: () => [...log],
    failing: (method, error) => {
      failures.set(method, error);
    },
    text: (name) => Buffer.from(objects.get(name)?.bytes ?? new Uint8Array()).toString("utf8"),
    label: () => "Fake target",
    async check() {
      log.push("check");
      fail("check");
      return { lifecycleRule: options.lifecycleRule ?? "present" };
    },
    async list(namePrefix) {
      log.push("list");
      fail("list");
      return {
        objects: [...objects]
          .filter(([name]) => name.startsWith(namePrefix))
          .map(([name, object]) => ({
            name,
            size: object.bytes.byteLength,
            lastModified: object.lastModified,
          })),
        uploads: uploads.filter((upload) => upload.name.startsWith(namePrefix)),
      };
    },
    async put(name, body, size) {
      log.push(`put ${name}`);
      fail("put");
      const bytes = await readAll(body);
      if (bytes.byteLength !== size) throw new BackupTargetError("unavailable", "Size mismatch");
      objects.set(name, { bytes, lastModified: now().toISOString() });
      return { size: bytes.byteLength };
    },
    async get(name) {
      log.push(`get ${name}`);
      fail("get");
      const object = objects.get(name);
      if (!object) throw new BackupTargetError("not-found");
      return new ReadableStream({
        start(controller) {
          controller.enqueue(object.bytes);
          controller.close();
        },
      });
    },
    async delete(name) {
      log.push(`delete ${name}`);
      fail("delete");
      objects.delete(name);
    },
    async abortUpload(name, uploadId) {
      log.push(`abort ${name}`);
      fail("abort");
      const index = uploads.findIndex(
        (upload) => upload.name === name && upload.uploadId === uploadId,
      );
      if (index >= 0) uploads.splice(index, 1);
    },
  };
}
