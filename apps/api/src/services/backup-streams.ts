import { lstatSync } from "node:fs";
import { join } from "node:path";
import { assertBackupId } from "@openmapx/core/build-artifacts";
import type { BackupExportManifest } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { hostStatus, INFRA_DIR } from "./admin-ops";
import { BACKUP_RECIPIENT_GUIDANCE } from "./backup-export";

export interface OpenedBackupStream {
  contentLength: number;
  encrypted: true;
  recipients: string[];
  manifestSha256: string;
  manifest: BackupExportManifest;
  read<T>(use: (body: ReadableStream<Uint8Array>) => Promise<T>, signal: AbortSignal): Promise<T>;
}

/** Download and off-host copy share this encrypted, single-use stream. */
export async function openBackupStream(
  name: string,
  signal: AbortSignal,
): Promise<OpenedBackupStream> {
  signal.throwIfAborted();
  assertBackupId(name);
  const recipients = hostStatus()?.backup?.recipients;
  if (!recipients?.length) throw Error(BACKUP_RECIPIENT_GUIDANCE);

  const directory = join(INFRA_DIR, "backups", name);
  if (!lstatSync(directory).isDirectory()) throw Error("Invalid backup directory");
  const source = services.openPortableSource(directory);
  const { manifest } = source;
  if (manifest.name !== name) throw Error("Unexpected backup name");
  for (const member of source.members) {
    const file = lstatSync(join(directory, member.file));
    if (!file.isFile() || file.size !== member.sizeBytes) throw Error("Invalid backup file");
  }
  const abort = new AbortController();
  const plain = services.portableStream(source, AbortSignal.any([signal, abort.signal]));
  const body = await services.encryptStream(plain, recipients);
  let used = false;
  return {
    encrypted: true,
    recipients,
    contentLength: body.size(services.portableLength(source)),
    manifestSha256: source.manifestSha256,
    manifest: {
      name,
      createdAt: manifest.createdAt,
      expiresAt: manifest.expiresAt,
      scope: manifest.scope,
      labels: { ...manifest.labels },
      release: manifest.release && {
        release: manifest.release.release,
        manifestDigest: manifest.release.manifestDigest,
        ociDigest: manifest.release.ociDigest,
      },
    },
    async read(use, readSignal) {
      if (used) throw Error("Backup stream already read");
      used = true;
      const cancel = () => abort.abort(readSignal.reason);
      readSignal.addEventListener("abort", cancel, { once: true });
      try {
        readSignal.throwIfAborted();
        signal.throwIfAborted();
        return await use(body);
      } finally {
        readSignal.removeEventListener("abort", cancel);
        abort.abort();
        await body.cancel().catch(() => {});
      }
    },
  };
}
