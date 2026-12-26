import type {
  NativeToWebPayload,
  NativeToWebType,
  WebToNativeMessage,
} from "@openmapx/core/navigation";
import { replyTo } from "@openmapx/navigation-session";
import {
  instanceArchiveKey,
  NativeArchiveError,
  type NativeArchivePort,
} from "./nativeArchiveModule";

interface Dependencies {
  port: NativeArchivePort;
  /** Exact web origin of the mounted server; never supplied by the page. */
  instanceOrigin: string;
  resolveInstanceKey?: (origin: string) => Promise<string>;
  isCurrent(nonce: string, generation?: number): boolean;
  send<T extends NativeToWebType>(
    type: T,
    payload: NativeToWebPayload<T>,
    options: ReturnType<typeof replyTo>,
  ): unknown;
}

/**
 * Answers `archive.*` bridge commands against the mounted server's own archive
 * directory, fenced to the originating document nonce and generation.
 */
export class ArchiveController {
  private instanceKeyPromise: Promise<string> | undefined;

  constructor(private readonly deps: Dependencies) {}

  private instanceKey(): Promise<string> {
    if (!this.instanceKeyPromise) {
      const resolveKey = this.deps.resolveInstanceKey ?? instanceArchiveKey;
      this.instanceKeyPromise = resolveKey(this.deps.instanceOrigin).catch((error) => {
        this.instanceKeyPromise = undefined;
        throw error;
      });
    }
    return this.instanceKeyPromise;
  }

  async dispatch(message: WebToNativeMessage): Promise<void> {
    const target = replyTo(message);
    const current = () => this.deps.isCurrent(target.channelNonce, target.channelGeneration);
    if (!current()) return;
    const reply = <T extends NativeToWebType>(type: T, payload: NativeToWebPayload<T>) => {
      if (current()) this.deps.send(type, payload, target);
    };

    try {
      const key = await this.instanceKey();
      if (!current()) return;

      // Validate the full record in the shell. The store compares the same
      // revision under its lock before it reads, writes, verifies or removes.
      const packageId =
        message.type === "archive.put"
          ? message.payload.record.id
          : message.type.startsWith("archive.") && "packageId" in message.payload
            ? message.payload.packageId
            : undefined;
      const snapshot = packageId ? await this.deps.port.getPackage(key, packageId) : undefined;
      if (!current()) return;
      const revision = snapshot?.revision;
      if (snapshot && message.type !== "archive.get") {
        const confirmed =
          message.type === "archive.delete" ? message.payload.unavailable : undefined;
        if ("state" in snapshot) {
          if (
            !confirmed ||
            confirmed.packageId !== snapshot.packageId ||
            confirmed.state !== snapshot.state ||
            confirmed.readyBytes !== snapshot.readyBytes ||
            confirmed.partialBytes !== snapshot.partialBytes
          )
            throw new NativeArchiveError("invalid-data");
        } else if (confirmed) throw new NativeArchiveError("invalid-data");
        else if (
          !snapshot.record &&
          !["archive.put", "archive.verify", "archive.stat"].includes(message.type)
        )
          throw new NativeArchiveError("not-found");
      }
      switch (message.type) {
        case "archive.list": {
          const records = await this.deps.port.listPackages(key);
          reply("archive.listed", { records });
          break;
        }
        case "archive.get": {
          if (!snapshot) throw new NativeArchiveError("invalid-data");
          const { revision: _private, ...result } = snapshot;
          reply("archive.record", result);
          break;
        }
        case "archive.put": {
          if (
            message.payload.reconcileFrom !== undefined &&
            (!snapshot ||
              "state" in snapshot ||
              snapshot.record?.updatedAt !== message.payload.reconcileFrom)
          )
            throw new NativeArchiveError("invalid-data");
          await this.deps.port.putPackage(key, message.payload.record, revision);
          reply("archive.ok", {});
          break;
        }
        case "archive.delete": {
          if (!current()) return;
          await this.deps.port.deletePackage(key, message.payload.packageId, revision);
          reply("archive.ok", {});
          break;
        }
        case "archive.stat": {
          const status = await this.deps.port.statArchive(
            key,
            message.payload.packageId,
            message.payload.stage,
          );
          reply("archive.status", status);
          break;
        }
        case "archive.read": {
          const chunk = await this.deps.port.readArchive(
            key,
            message.payload.packageId,
            message.payload.stage,
            message.payload.offset,
            message.payload.length,
            revision,
          );
          reply("archive.chunk", chunk);
          break;
        }
        case "archive.append": {
          if (!current()) return;
          const written = await this.deps.port.appendArchive(
            key,
            message.payload.packageId,
            message.payload.data,
            message.payload.byteLength,
            revision,
          );
          reply("archive.written", written);
          break;
        }
        case "archive.truncate": {
          if (!current()) return;
          const written = await this.deps.port.truncateArchive(
            key,
            message.payload.packageId,
            message.payload.size,
            revision,
          );
          reply("archive.written", written);
          break;
        }
        case "archive.finalize": {
          const stored = snapshot;
          if (!stored || "state" in stored || !stored.record) {
            reply("native.error", { code: "not-found" });
            break;
          }
          if (!current()) return;
          const finalized = await this.deps.port.finalizeArchive(
            key,
            message.payload.packageId,
            stored.record.manifest.archive.sha256,
            stored.record.manifest.archive.byteLength,
            revision,
          );
          reply("archive.finalized", finalized);
          break;
        }
        case "archive.verify": {
          const stored = snapshot;
          if (!stored || "state" in stored || !stored.record) {
            reply("archive.verified", { ok: false, byteLength: 0, reason: "missing" });
            break;
          }
          if (!current()) return;
          const verified = await this.deps.port.verifyArchive(
            key,
            message.payload.packageId,
            stored.record.manifest.archive.sha256,
            stored.record.manifest.archive.byteLength,
            revision,
          );
          reply("archive.verified", verified);
          break;
        }
        case "archive.estimate": {
          const estimated = await this.deps.port.estimateStorage(key);
          reply("archive.estimated", estimated);
          break;
        }
        case "archive.glyph-read": {
          const chunk = await this.deps.port.readGlyph(
            key,
            message.payload.version,
            message.payload.assetKey,
            message.payload.offset,
          );
          reply("archive.glyph-chunk", chunk);
          break;
        }
        case "archive.glyph-write": {
          if (!current()) return;
          await this.deps.port.writeGlyph(
            key,
            message.payload.version,
            message.payload.assetKey,
            message.payload.offset,
            message.payload.data,
            message.payload.byteLength,
            message.payload.eof,
          );
          reply("archive.ok", {});
          break;
        }
        case "archive.glyph-delete": {
          if (!current()) return;
          await this.deps.port.deleteGlyph(key, message.payload.version, message.payload.assetKey);
          reply("archive.ok", {});
          break;
        }
      }
    } catch (error) {
      reply("native.error", {
        code: error instanceof NativeArchiveError ? error.code : "unavailable",
      });
    }
  }
}
