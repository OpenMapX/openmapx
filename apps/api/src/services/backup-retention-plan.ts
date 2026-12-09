import type { services } from "@openmapx/core/server";

export interface RetentionCandidate {
  name: string;
  createdAt: string;
  purpose: services.BackupPurpose;
  extensionId: string | null;
  corrupt: boolean;
}

export const PRE_UPDATE_KEEP = 2;
export const PRE_EXTENSION_UPDATE_KEEP_PER_EXTENSION = 2;

function createdAtMs(candidate: RetentionCandidate): number {
  const ms = Date.parse(candidate.createdAt);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

function oldestFirst(a: RetentionCandidate, b: RetentionCandidate): number {
  const byTime = createdAtMs(a) - createdAtMs(b);
  if (byTime !== 0 && !Number.isNaN(byTime)) return byTime;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

function groupKey(candidate: RetentionCandidate): string | null {
  switch (candidate.purpose) {
    case "scheduled":
      return "scheduled";
    case "pre-update":
      return "pre-update";
    case "pre-extension-update":
      return `pre-extension-update\u0000${candidate.extensionId ?? ""}`;
    case "manual":
      return null;
  }
}

/** Local backups count retention would delete, oldest first. Never touches corrupt entries or the one an open update names. */
export function planLocalCountRetention(input: {
  backups: readonly RetentionCandidate[];
  keepLocal: number;
  openUpdateBackupId: string | null;
}): string[] {
  const groups = new Map<string, { keep: number; members: RetentionCandidate[] }>();
  for (const candidate of input.backups) {
    if (candidate.corrupt || candidate.name === input.openUpdateBackupId) continue;
    const key = groupKey(candidate);
    if (key === null) continue;
    let group = groups.get(key);
    if (!group) {
      const keep =
        candidate.purpose === "scheduled"
          ? input.keepLocal
          : candidate.purpose === "pre-update"
            ? PRE_UPDATE_KEEP
            : PRE_EXTENSION_UPDATE_KEEP_PER_EXTENSION;
      group = { keep: Math.max(0, Math.floor(keep)), members: [] };
      groups.set(key, group);
    }
    group.members.push(candidate);
  }

  const doomed: RetentionCandidate[] = [];
  for (const group of groups.values()) {
    const ordered = [...group.members].sort(oldestFirst);
    doomed.push(...ordered.slice(0, Math.max(0, ordered.length - group.keep)));
  }
  return doomed.sort(oldestFirst).map((candidate) => candidate.name);
}
