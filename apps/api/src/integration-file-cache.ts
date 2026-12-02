import { promisify } from "node:util";
import { brotliCompress, gzip } from "node:zlib";
import { BROTLI_OPTIONS, type ResponseEncoding } from "./utils/response-compression";

export type FileEncoding = ResponseEncoding;

/**
 * The bytes and compressed forms the cache holds for all integrations
 * together. Four times the largest web entry an archive may carry (16 MiB),
 * so even a maximal bundle and its forms fit beside the rest, while typical
 * bundles, assets and message files of tens or hundreds of KiB fit by the
 * hundred. The API process holds at most this much for the file route.
 */
export const INTEGRATION_FILE_CACHE_BYTES = 64 * 1024 * 1024;

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Compresses on the libuv pool, off the event loop, with the plugin's settings. */
export function compressFile(encoding: FileEncoding, bytes: Buffer): Promise<Buffer> {
  return encoding === "br" ? brotli(bytes, BROTLI_OPTIONS) : gzipAsync(bytes);
}

/** A file whose bytes matched the SHA-256 recorded for its integration's digest. */
export interface CachedFile {
  readonly bytes: Buffer;
  readonly sha256: string;
}

interface Entry extends CachedFile {
  readonly key: string;
  readonly directory: string;
  readonly digest: string;
  readonly encodings: Map<FileEncoding, Promise<Buffer>>;
  size: number;
}

/**
 * Verified integration files in memory, keyed by the integration directory,
 * the digest it was described under and the path, with least-recently-used
 * eviction under a total byte budget. Only bytes that matched the recorded
 * hash enter it, so serving them never serves anything the digest does not
 * name, whatever the disk holds by then.
 */
export class VerifiedFileCache {
  private readonly entries = new Map<string, Entry>();
  private readonly maxBytes: number;
  private readonly compress: typeof compressFile;
  private held = 0;

  constructor(options: { maxBytes?: number; compress?: typeof compressFile } = {}) {
    this.maxBytes = options.maxBytes ?? INTEGRATION_FILE_CACHE_BYTES;
    this.compress = options.compress ?? compressFile;
  }

  /** The bytes and compressed forms held now. */
  get heldBytes(): number {
    return this.held;
  }

  get(directory: string, digest: string, path: string): CachedFile | undefined {
    const key = keyOf(directory, digest, path);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  /**
   * Holds verified bytes and returns the held file, or undefined when the
   * bytes alone exceed the budget and the caller serves them uncached.
   */
  add(
    directory: string,
    digest: string,
    path: string,
    bytes: Buffer,
    sha256: string,
  ): CachedFile | undefined {
    if (bytes.length > this.maxBytes) return undefined;
    const key = keyOf(directory, digest, path);
    this.remove(key);
    const entry: Entry = {
      key,
      directory,
      digest,
      bytes,
      sha256,
      encodings: new Map(),
      size: bytes.length,
    };
    this.entries.set(key, entry);
    this.held += entry.size;
    this.evict();
    return entry;
  }

  /**
   * The file compressed with `encoding`, built once and shared by every
   * request that asks while it is being built. A failed build is forgotten,
   * so a later request tries again.
   */
  encode(file: CachedFile, encoding: FileEncoding): Promise<Buffer> {
    const entry = file as Entry;
    const pending = entry.encodings.get(encoding);
    if (pending) return pending;
    const built = this.compress(encoding, entry.bytes).then(
      (encoded) => {
        if (this.entries.get(entry.key) === entry) {
          entry.size += encoded.length;
          this.held += encoded.length;
          this.evict();
        }
        return encoded;
      },
      (error: unknown) => {
        entry.encodings.delete(encoding);
        throw error;
      },
    );
    entry.encodings.set(encoding, built);
    return built;
  }

  /** Drops every file whose directory and digest `keep` does not accept. */
  retain(keep: (directory: string, digest: string) => boolean): void {
    for (const entry of [...this.entries.values()])
      if (!keep(entry.directory, entry.digest)) this.remove(entry.key);
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.held -= entry.size;
  }

  private evict(): void {
    for (const key of this.entries.keys()) {
      if (this.held <= this.maxBytes) return;
      this.remove(key);
    }
  }
}

const keyOf = (directory: string, digest: string, path: string) =>
  `${directory}\0${digest}\0${path}`;

/** The cache the file route uses; pruned with the recorded file sets. */
export const integrationFileCache = new VerifiedFileCache();
