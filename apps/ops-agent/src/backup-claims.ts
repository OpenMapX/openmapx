/**
 * Read claims on backups: an export stream, an integrity verification or a
 * restore test holds one while it reads a backup. Claims live only in this
 * agent's memory, so an agent restart ends them all.
 */
import { BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS } from "@openmapx/core/ops";

export type BackupClaimKind = "export" | "verify" | "restore-test";
export type BackupClaimCancelReason = "restore" | "deletion" | "update";

/** How long a manual or count-retention delete waits for a backup's readers. */
export const BACKUP_DELETE_CLAIM_WAIT_MS = 60_000;
/** How long an opened stream waits for its reader; as long as its capability lives. */
export const BACKUP_STREAM_UNREAD_TTL_MS = BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS;
/**
 * The stream route's socket idle timeout. A reader that uploads one buffered
 * part at a time reads nothing while a part goes out over a slow uplink.
 */
export const BACKUP_STREAM_SOCKET_IDLE_MS = 60 * 60_000;

interface Claim {
  kind: BackupClaimKind;
  cancel(reason: BackupClaimCancelReason): void;
}

export class BackupClaims {
  readonly #claims = new Map<string, Set<Claim>>();
  readonly #waiters = new Map<string, Set<() => void>>();

  claim(
    backupId: string,
    kind: BackupClaimKind,
    cancel: (reason: BackupClaimCancelReason) => void,
  ): { release(): void } {
    const claim: Claim = { kind, cancel };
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

  /** Restore, ceiling deletion and a release-mode prepare: cancel and proceed. */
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

  /** Count-retention and manual delete: resolves false after `timeoutMs` if a claim is still held. */
  waitReleased(backupId: string, timeoutMs: number): Promise<boolean> {
    if (!this.isClaimed(backupId)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let waiters = this.#waiters.get(backupId);
      if (!waiters) {
        waiters = new Set();
        this.#waiters.set(backupId, waiters);
      }
      const set = waiters;
      const done = (released: boolean) => {
        clearTimeout(timer);
        set.delete(notify);
        if (set.size === 0 && this.#waiters.get(backupId) === set) this.#waiters.delete(backupId);
        resolve(released);
      };
      const notify = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      set.add(notify);
    });
  }

  #remove(backupId: string, claim: Claim): void {
    const held = this.#claims.get(backupId);
    if (!held?.delete(claim)) return;
    if (held.size > 0) return;
    this.#claims.delete(backupId);
    for (const notify of [...(this.#waiters.get(backupId) ?? [])]) notify();
  }
}
