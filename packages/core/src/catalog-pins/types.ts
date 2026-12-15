export interface TransitousLock {
  ref: string;
  submodules: Record<string, string>;
  lockedAt: string;
  lockedBy: string;
  comment?: string;
}
export interface GbfsCatalogLock {
  schemaVersion: 1;
  source: "mobilitydata-gbfs";
  commit: string;
  url: string;
  sha256: string;
  lockedAt: string;
  lockedBy: string;
}
export interface CatalogPinSet {
  schemaVersion: 1;
  generationId: string;
  transitous: TransitousLock;
  gbfs: GbfsCatalogLock;
}
export function catalogRevisionId(pins: CatalogPinSet): string {
  return pins.generationId;
}
