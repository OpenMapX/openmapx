import { SCORE_CUTOFF, scoreCommand } from "@openmapx/command-palette";
import { adminDataOperationHref } from "./adminDataNavigation";
import {
  type AdminNavigationAccess,
  type AdminWorkspace,
  adminDestinations,
  SETTINGS_GROUPS,
  SETTINGS_TOPICS,
} from "./adminNavigation";
import type { AdminTranslator } from "./adminTranslator";
import { BACKUP_RETENTION_HREF } from "./backupRetentionLink";
export interface AdminSearchEntry {
  id: string;
  title: string;
  description: string;
  href: string;
  keywords?: readonly string[];
}
export interface AdminSearchMetadata {
  settings?: readonly {
    key: string;
    group: string;
    subgroup?: string;
    label: string;
    description?: string;
  }[];
  services?: readonly { id: string; name: string }[];
  integrations?: readonly { id: string; name: string }[];
  operations?: readonly {
    id: string;
    title: string;
    description: string;
    fields?: readonly { label: string }[];
  }[];
}
export function adminSettingHref(setting: { group: string; subgroup?: string; key: string }) {
  if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(setting.key)) return null;
  if (setting.group === "legal")
    return `/admin/privacy-setup?field=${encodeURIComponent(setting.key)}#${setting.subgroup === "retention" || setting.subgroup === "sources" ? "retention" : "operator"}`;
  const owner = SETTINGS_TOPICS.find((topic) => SETTINGS_GROUPS[topic] === setting.group);
  return owner ? `/admin/settings/${owner}?field=${encodeURIComponent(setting.key)}` : null;
}
/** Controls inside a page that search offers directly; keys name their `adminShared.search` copy. */
const SHORTCUTS = [
  {
    id: "audit-log",
    href: "/admin/activity?tab=audit",
    hostOnly: false,
    titleKey: "auditTitle",
    descriptionKey: "auditDescription",
    keywordsKey: "auditKeywords",
  },
  {
    id: "app-logs",
    href: "/admin/activity?tab=logs",
    hostOnly: false,
    titleKey: "logsTitle",
    descriptionKey: "logsDescription",
    keywordsKey: "logsKeywords",
  },
  {
    id: "jobs",
    href: "/admin/activity?tab=jobs",
    hostOnly: false,
    titleKey: "jobsTitle",
    descriptionKey: "jobsDescription",
    keywordsKey: "jobsKeywords",
  },
  {
    id: "bulk",
    href: "/admin/integrations/bulk",
    hostOnly: false,
    titleKey: "bulkTitle",
    descriptionKey: "bulkDescription",
    keywordsKey: "bulkKeywords",
  },
  {
    id: "email-smtp",
    href: "/admin/settings/email?field=smtp.host",
    hostOnly: false,
    titleKey: "emailSmtpTitle",
    descriptionKey: "emailSmtpDescription",
    keywordsKey: "emailSmtpKeywords",
  },
  {
    id: "transit-sources",
    href: "/admin/data/transit?tab=sources",
    hostOnly: false,
    titleKey: "transitSourcesTitle",
    descriptionKey: "transitSourcesDescription",
    keywordsKey: "transitSourcesKeywords",
  },
  {
    id: "backup-retention",
    href: BACKUP_RETENTION_HREF,
    hostOnly: true,
    titleKey: "backupRetentionTitle",
    descriptionKey: "backupRetentionDescription",
    keywordsKey: "backupRetentionKeywords",
  },
  {
    id: "release-selector",
    href: "/admin/system/updates#release-selector",
    hostOnly: true,
    titleKey: "releaseSelectorTitle",
    descriptionKey: "releaseSelectorDescription",
    keywordsKey: "releaseSelectorKeywords",
  },
] as const;
type AdminSearchShortcut = (typeof SHORTCUTS)[number];

/** Search copy in the reader's language. */
export interface AdminSearchCopy {
  destination(
    id: string,
    workspace?: AdminWorkspace,
  ): { title: string; description: string; keywords?: string[] };
  shortcut(shortcut: AdminSearchShortcut): {
    title: string;
    description: string;
    keywords: readonly string[];
  };
  integration: string;
  service: string;
}

/**
 * Builds search copy from the `adminNavigation` and `adminShared` catalogues.
 * Shortcut keywords are one comma-separated message per locale.
 */
export function adminSearchCopy(
  navigation: AdminTranslator<"adminNavigation">,
  shared: AdminTranslator<"adminShared">,
): AdminSearchCopy {
  return {
    destination: (id, workspace) => ({
      title: id === "data" ? navigation("dataDirectory") : navigation(`destinations.${id}.label`),
      keywords: workspace ? [navigation(`primary.${workspace}`)] : [],
      description: navigation(`destinations.${id}.description`),
    }),
    shortcut: (shortcut) => ({
      title: shared(`search.${shortcut.titleKey}`),
      description: shared(`search.${shortcut.descriptionKey}`),
      keywords: shared(`search.${shortcut.keywordsKey}`)
        .split(",")
        .map((keyword) => keyword.trim())
        .filter(Boolean),
    }),
    integration: shared("search.integration"),
    service: shared("search.service"),
  };
}

export function buildAdminSearchEntries(
  access: AdminNavigationAccess,
  copy: AdminSearchCopy,
  metadata: AdminSearchMetadata = {},
): AdminSearchEntry[] {
  const entries: AdminSearchEntry[] = adminDestinations(access).map((entry) => ({
    id: entry.id,
    ...copy.destination(entry.id, entry.workspace),
    href: entry.href,
  }));
  if (access.role !== "admin") return entries;
  for (const shortcut of SHORTCUTS)
    if (!shortcut.hostOnly || access.selfHosted !== false)
      entries.push({ id: shortcut.id, ...copy.shortcut(shortcut), href: shortcut.href });
  for (const setting of metadata.settings ?? []) {
    const href = adminSettingHref(setting);
    if (href) {
      const owner =
        SETTINGS_TOPICS.find((topic) => SETTINGS_GROUPS[topic] === setting.group) ??
        "privacy-setup";
      const topic = copy.destination(owner).title;
      entries.push({
        id: `setting:${setting.key}`,
        title: setting.label,
        description: [topic, setting.description].filter(Boolean).join(" · "),
        href,
        keywords: [setting.key],
      });
    }
  }
  for (const entry of metadata.integrations ?? [])
    entries.push({
      id: `integration:${entry.id}`,
      title: entry.name,
      description: copy.integration,
      href: `/admin/integrations/${encodeURIComponent(entry.id)}`,
      keywords: [entry.id],
    });
  if (access.selfHosted !== false)
    for (const entry of metadata.services ?? [])
      entries.push({
        id: `service:${entry.id}`,
        title: entry.name,
        description: copy.service,
        href: `/admin/system/services/${encodeURIComponent(entry.id)}`,
        keywords: [entry.id],
      });
  for (const entry of access.selfHosted === false ? [] : (metadata.operations ?? []))
    entries.push({
      id: `operation:${entry.id}`,
      title: entry.title,
      description: entry.description,
      href: adminDataOperationHref(entry.id),
      keywords: [entry.id, ...(entry.fields ?? []).map((field) => field.label)],
    });
  return entries;
}
export function searchAdminEntries(entries: AdminSearchEntry[], query: string): AdminSearchEntry[] {
  if (query.length > 200) return [];
  if (!query.trim()) return entries.slice(0, 30);
  return entries
    .map((entry) => ({
      entry,
      score: scoreCommand(query, {
        id: entry.id,
        group: "actions",
        iconKey: "",
        label: entry.title,
        sublabel: entry.description,
        keywords: [...(entry.keywords ?? [])],
        run() {},
      }),
    }))
    .filter(({ score }) => score >= SCORE_CUTOFF)
    .sort((a, b) => b.score - a.score)
    .slice(0, 30)
    .map(({ entry }) => entry);
}
