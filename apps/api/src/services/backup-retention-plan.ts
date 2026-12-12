import { services } from "@openmapx/core/server";

import type { BackupInventory } from "./backup-inventory";

export function retentionCandidate(entry: BackupInventory["backups"][number]): RetentionCandidate {
  const labels = entry.labels ?? {};
  const extension = Object.hasOwn(labels, services.BACKUP_RESERVED_LABELS.extension)
    ? labels[services.BACKUP_RESERVED_LABELS.extension]
    : undefined;
  return {
    name: entry.backupId,
    createdAt: entry.createdAt,
    purpose: services.backupPurposeOf(labels),
    extensionId: extension ?? null,
    foreign: entry.foreign === true || entry.incompatibleKeys === true,
    corrupt: entry.corrupt === true || entry.checks?.integrity?.ok === false,
  };
}

export interface RetentionCandidate {
  name: string;
  createdAt: string;
  purpose: services.BackupPurpose;
  extensionId: string | null;
  foreign?: boolean;
  corrupt: boolean;
}

export const PRE_UPDATE_KEEP = 2;
export const PRE_EXTENSION_UPDATE_KEEP_PER_EXTENSION = 2;

function oldestFirst(a: RetentionCandidate, b: RetentionCandidate): number {
  const byTime = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (byTime !== 0) return byTime;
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

/**
 * Local backups count retention would delete, oldest first. Never touches corrupt entries, entries whose creation
 * time cannot be read, or the one an open update names. A `keepLocal` that is not an integer of at least 1 deletes
 * no scheduled backup.
 */
export function planLocalCountRetention(input: {
  backups: readonly RetentionCandidate[];
  keepLocal: number;
  openUpdateBackupId: string | null;
}): string[] {
  const keepScheduled =
    Number.isInteger(input.keepLocal) && input.keepLocal >= 1 ? input.keepLocal : null;
  const groups = new Map<string, { keep: number; members: RetentionCandidate[] }>();
  for (const candidate of input.backups) {
    if (candidate.foreign || candidate.corrupt || candidate.name === input.openUpdateBackupId)
      continue;
    if (Number.isNaN(Date.parse(candidate.createdAt))) continue;
    if (candidate.purpose === "scheduled" && keepScheduled === null) continue;
    const key = groupKey(candidate);
    if (key === null) continue;
    let group = groups.get(key);
    if (!group) {
      const keep =
        candidate.purpose === "scheduled"
          ? (keepScheduled ?? Number.POSITIVE_INFINITY)
          : candidate.purpose === "pre-update"
            ? PRE_UPDATE_KEEP
            : PRE_EXTENSION_UPDATE_KEEP_PER_EXTENSION;
      group = { keep, members: [] };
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
