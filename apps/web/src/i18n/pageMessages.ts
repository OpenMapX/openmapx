import type { AbstractIntlMessages } from "next-intl";

/**
 * Catalogue namespaces no page reads: the API uses them for emails and data
 * exports, the mobile app for its own screens.
 */
export const UNSENT_NAMESPACES: ReadonlySet<string> = new Set([
  "mobilePermissions",
  "mobileShell",
  "privacyExport",
]);

/**
 * Catalogue namespaces only admin pages read. The root layout leaves them out
 * of every page's payload; the admin layout sends only these namespaces, and
 * `AdminMessagesProvider` merges them with the public catalogue already on
 * the page. Admin code rendered on public pages, such as the impersonation
 * banner and the unsaved-draft guard, reads public namespaces.
 */
export const ADMIN_NAMESPACES: ReadonlySet<string> = new Set([
  "adminActivity",
  "adminConditions",
  "adminCoverage",
  "adminExtensions",
  "adminIntegrations",
  "adminNavigation",
  "adminOverview",
  "adminPages",
  "adminSearchIndex",
  "adminServices",
  "adminSettings",
  "adminShared",
  "adminSystem",
  "adminTransit",
  "adminUsers",
  "privacyAdmin",
  "privacySetup",
]);

/** The part of the catalogue that every page gets. */
export function publicPageMessages(messages: AbstractIntlMessages): AbstractIntlMessages {
  return Object.fromEntries(
    Object.entries(messages).filter(
      ([namespace]) => !ADMIN_NAMESPACES.has(namespace) && !UNSENT_NAMESPACES.has(namespace),
    ),
  );
}

/** The admin namespaces alone, which admin pages add to the public catalogue. */
export function adminPageMessages(messages: AbstractIntlMessages): AbstractIntlMessages {
  return Object.fromEntries(
    Object.entries(messages).filter(([namespace]) => ADMIN_NAMESPACES.has(namespace)),
  );
}
