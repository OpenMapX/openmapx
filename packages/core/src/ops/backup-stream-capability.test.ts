import { describe, expect, it } from "vitest";
import {
  BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS,
  type BackupStreamCapability,
  issueBackupStreamCapability,
  verifyBackupStreamCapability,
} from "./backup-stream-capability";

const token = Buffer.alloc(32, 7).toString("base64url");
const issuedAt = 1_796_000_000_000;
const input: BackupStreamCapability = {
  version: 1,
  streamId: "0193a8f2-7c4e-4d21-9b3f-5e8a1c2d4f60",
  backupId: "nightly-20261201",
  issuedAt,
  expiresAt: issuedAt + BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS,
};

describe("backup stream capability", () => {
  it("round-trips a capability for one stream", () => {
    const capability = issueBackupStreamCapability(token, input);
    expect(capability).toMatch(/^bkcap1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(verifyBackupStreamCapability(token, capability, issuedAt + 1)).toEqual(input);
  });

  // An API and an agent of neighbouring releases must agree on these bytes
  // during an update: the prefix, the key derivation and the signed text.
  it("keeps the capability bytes neighbouring releases exchange", () => {
    expect(issueBackupStreamCapability(token, input)).toBe(FROZEN_CAPABILITY);
    expect(verifyBackupStreamCapability(token, FROZEN_CAPABILITY, issuedAt)).toEqual(input);
  });

  it("refuses another token, a changed body and another prefix", () => {
    const capability = issueBackupStreamCapability(token, input);
    expect(() =>
      verifyBackupStreamCapability(Buffer.alloc(32, 8).toString("base64url"), capability, issuedAt),
    ).toThrow("Invalid backup stream capability");
    const [, body, signature] = capability.split(".");
    const changed = Buffer.from(JSON.stringify({ ...input, backupId: "other" }), "utf8").toString(
      "base64url",
    );
    expect(() =>
      verifyBackupStreamCapability(token, `bkcap1.${changed}.${signature}`, issuedAt),
    ).toThrow("Invalid backup stream capability");
    expect(() =>
      verifyBackupStreamCapability(token, `atcap1.${body}.${signature}`, issuedAt),
    ).toThrow("Invalid backup stream capability");
    expect(() => verifyBackupStreamCapability(token, "x".repeat(8193), issuedAt)).toThrow(
      "Invalid backup stream capability",
    );
  });

  it("refuses an expired capability and one issued in the future", () => {
    const capability = issueBackupStreamCapability(token, input);
    expect(() => verifyBackupStreamCapability(token, capability, input.expiresAt)).toThrow(
      "Expired backup stream capability",
    );
    expect(() => verifyBackupStreamCapability(token, capability, issuedAt - 5_001)).toThrow(
      "Expired backup stream capability",
    );
  });

  it("issues no capability that lives longer than an unread stream", () => {
    expect(() =>
      issueBackupStreamCapability(token, {
        ...input,
        expiresAt: issuedAt + BACKUP_STREAM_CAPABILITY_MAX_LIFETIME_MS + 1,
      }),
    ).toThrow("Invalid backup stream lifetime");
    expect(() => issueBackupStreamCapability(token, { ...input, expiresAt: issuedAt })).toThrow(
      "Invalid backup stream lifetime",
    );
    expect(() => issueBackupStreamCapability(token, { ...input, backupId: "../b1" })).toThrow();
  });
});

// HKDF-SHA-256 of the token with an empty salt and info
// "openmapx-backup-stream-v1", then HMAC-SHA-256 over "backup-stream-v1.<body>".
const FROZEN_CAPABILITY =
  "bkcap1.eyJiYWNrdXBJZCI6Im5pZ2h0bHktMjAyNjEyMDEiLCJleHBpcmVzQXQiOjE3OTYwMDA2MDAwMDAsImlzc3VlZEF0IjoxNzk2MDAwMDAwMDAwLCJzdHJlYW1JZCI6IjAxOTNhOGYyLTdjNGUtNGQyMS05YjNmLTVlOGExYzJkNGY2MCIsInZlcnNpb24iOjF9.l2dT-LiC_k67iHR-i2g9CtJtMRa5MwvgN3NkpHIVM_A";
