import type {
  OfflineMapPackageManifest,
  OfflinePackageBbox,
  OfflinePackageLocalStatus,
  OfflinePackageRequest,
} from "@openmapx/core";
import type { ArchiveUnavailable } from "@openmapx/core/navigation";

export type { OfflinePackageBbox, OfflinePackageLocalStatus, OfflinePackageRequest };

export interface OfflinePackageRecord {
  id: string;
  name: string;
  manifest: OfflineMapPackageManifest;
  status: OfflinePackageLocalStatus;
  bytesReceived: number;
  bytesTotal: number;
  verifiedPrefixBytes: number;
  createdAt: number;
  updatedAt: number;
  downloadedAt?: number;
  lastError?: { code: string; message: string };
}

/** Only IndexedDB metadata carries the browser storage choice. */
export interface BrowserPackageRecord extends OfflinePackageRecord {
  recordVersion: 1;
  byteStore: "indexeddb" | "opfs";
}

export type OfflinePackageEntry =
  | OfflinePackageRecord
  | {
      status: "unsupported";
      unavailable?: ArchiveUnavailable;
      id: string;
      name: string;
      updatedAt: number;
      bytesReceived: number;
    };

export interface OfflineArchiveFile {
  size(): Promise<number>;
  read(offset: number, length: number): Promise<Uint8Array>;
  append(chunk: Uint8Array): Promise<void>;
  truncate(size: number): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface OfflinePackageStorageEstimate {
  usage?: number;
  quota?: number;
  available?: number;
}

export interface OfflinePackageStorage {
  list(): Promise<OfflinePackageEntry[]>;
  get(packageId: string): Promise<OfflinePackageRecord | undefined>;
  /** Supply the observed updatedAt when reconciling a record after an asynchronous check. */
  put(record: OfflinePackageRecord, reconcileFrom?: number): Promise<void>;
  delete(packageId: string, unavailable?: ArchiveUnavailable): Promise<void>;
  openPartial(packageId: string): Promise<OfflineArchiveFile>;
  finalize(packageId: string): Promise<void>;
  openReady(packageId: string): Promise<OfflineArchiveFile>;
  /** Remove one browser archive file without deleting the area or the other file. */
  discardArchiveFile?(packageId: string, stage: "ready" | "partial"): Promise<void>;
  estimate(): Promise<OfflinePackageStorageEstimate>;
}

export interface OfflinePackageDownloadProgress {
  packageId: string;
  status: Extract<
    OfflinePackageLocalStatus,
    "preparing" | "downloading" | "paused" | "verifying" | "ready" | "error"
  >;
  bytesReceived: number;
  bytesTotal: number;
  speedBytesPerSecond: number;
  error?: { code: string; message: string };
}

export interface OfflinePackageEventMap {
  ready: { packageId: string };
  deleted: { packageId: string };
  changed: { packageId: string };
}

export type OfflinePackageEventName = keyof OfflinePackageEventMap;

export function packageBbox(record: OfflinePackageRecord): OfflinePackageBbox {
  return record.manifest.coverage.bbox;
}

export function packageRequest(record: OfflinePackageRecord): OfflinePackageRequest {
  return {
    bbox: record.manifest.coverage.bbox,
    minZoom: record.manifest.coverage.minZoom,
    maxZoom: record.manifest.coverage.maxZoom,
    provider: "openmapx",
  };
}
