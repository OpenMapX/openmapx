import { BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS } from "@openmapx/core/ops";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKUP_STREAM_SOCKET_IDLE_MS,
  BACKUP_STREAM_UNREAD_TTL_MS,
  BackupClaims,
} from "./backup-claims";
import { endReadClaimsForPreparedUpdate } from "./maintenance-runtime";

const noop = () => {};
let claims: BackupClaims;

beforeEach(() => {
  claims = new BackupClaims();
});

describe("backup read claims", () => {
  it("keeps the waits and lifetimes the backups design names", () => {
    expect(BACKUP_STREAM_UNREAD_TTL_MS).toBe(10 * 60_000);
    expect(BACKUP_STREAM_SOCKET_IDLE_MS).toBe(60 * 60_000);
    // A capability never outlives the stream it opens.
    expect(BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS).toBe(BACKUP_STREAM_UNREAD_TTL_MS);
  });

  it("releases a claim once, however often its holder releases it", () => {
    const first = claims.claim("b1", noop);
    claims.claim("b1", noop);
    first.release();
    first.release();
    expect(claims.isClaimed("b1")).toBe(true);
  });

  it("cancels every claim for a prepared update", () => {
    const cancel = vi.fn();
    claims.claim("b1", cancel);
    claims.claim("b2", cancel);
    claims.cancel("all", "update");
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledWith("update");
    expect(claims.isClaimed("b1")).toBe(false);
    expect(claims.isClaimed("b2")).toBe(false);
  });

  it("cancels only the claims on the backups a deletion removes", () => {
    const deleted = vi.fn();
    const kept = vi.fn();
    claims.claim("old", deleted);
    claims.claim("new", kept);
    claims.cancel(["old", "missing"], "deletion");
    expect(deleted).toHaveBeenCalledWith("deletion");
    expect(kept).not.toHaveBeenCalled();
    expect(claims.isClaimed("old")).toBe(false);
    expect(claims.isClaimed("new")).toBe(true);
  });

  it("ends a claim before its holder hears of the cancel", () => {
    let claimedWhenCancelled: boolean | undefined;
    claims.claim("b1", () => {
      claimedWhenCancelled = claims.isClaimed("b1");
      throw new Error("holder failed to stop");
    });
    claims.cancel("all", "update");
    expect(claimedWhenCancelled).toBe(false);
  });
});

describe("read claims at a configuration maintenance's prepare", () => {
  const release = { state: "prepared" as const, steps: [{ phase: "release-handoff" }] };
  const configuration = {
    state: "prepared" as const,
    steps: [{ phase: "configuration-render" }],
  };

  it("ends every read claim with reason update at a release-mode prepare", () => {
    const cancel = vi.fn();
    claims.claim("b1", cancel);
    endReadClaimsForPreparedUpdate(release as never, claims);
    expect(cancel).toHaveBeenCalledWith("update");
    expect(claims.isClaimed("b1")).toBe(false);
  });

  it("leaves read claims alone at a configuration-mode prepare", () => {
    const cancel = vi.fn();
    claims.claim("b1", cancel);
    endReadClaimsForPreparedUpdate(configuration as never, claims);
    expect(cancel).not.toHaveBeenCalled();
    expect(claims.isClaimed("b1")).toBe(true);
  });

  it("leaves read claims alone when a release-mode prepare was refused", () => {
    const cancel = vi.fn();
    claims.claim("b1", cancel);
    endReadClaimsForPreparedUpdate({ ...release, state: "settled" } as never, claims);
    expect(cancel).not.toHaveBeenCalled();
  });
});
