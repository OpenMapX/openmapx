/**
 * Read claims on backups: an export stream holds one while it reads a backup.
 * Claims live only in this agent's memory, so an agent restart ends them all.
 */
import { BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS } from "@openmapx/core/ops";

export type BackupClaimCancelReason = "deletion" | "update";

/** How long an opened stream waits for its reader; as long as its capability lives. */
export const BACKUP_STREAM_UNREAD_TTL_MS = BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS;
/**
 * The stream route's socket idle timeout. A reader that uploads one buffered
 * part at a time reads nothing while a part goes out over a slow uplink.
 */
export const BACKUP_STREAM_SOCKET_IDLE_MS = 60 * 60_000;

interface Claim {
  cancel(reason: BackupClaimCancelReason): void;
}

export class BackupClaims {
  readonly #claims = new Map<string, Set<Claim>>();

  claim(backupId: string, cancel: (reason: BackupClaimCancelReason) => void): { release(): void } {
    const claim: Claim = { cancel };
    let held = this.#claims.get(backupId);
    if (!held) {
      held = new Set();
      this.#claims.set(backupId, held);
    }
    held.add(claim);
    return { release: () => this.#remove(backupId, claim) };
  }

  isClaimed(backupId: string): boolean {
    return (this.#claims.get(backupId)?.size ?? 0) > 0;
  }

  /** Ceiling deletion and a release-mode prepare: cancel and proceed. */
  cancel(backupIds: readonly string[] | "all", reason: BackupClaimCancelReason): void {
    const ids = backupIds === "all" ? [...this.#claims.keys()] : [...new Set(backupIds)];
    for (const backupId of ids) {
      for (const claim of [...(this.#claims.get(backupId) ?? [])]) {
        // The claim ends before its holder hears of it, so whoever cancelled
        // proceeds at once, whatever the holder still has to close.
        this.#remove(backupId, claim);
        try {
          claim.cancel(reason);
        } catch {
          // A holder that fails to stop is no reason to keep the claim.
        }
      }
    }
  }

  #remove(backupId: string, claim: Claim): void {
    const held = this.#claims.get(backupId);
    if (!held?.delete(claim)) return;
    if (held.size > 0) return;
    this.#claims.delete(backupId);
  }
}
