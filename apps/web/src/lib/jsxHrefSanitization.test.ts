// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_DIR = fileURLToPath(new URL("..", import.meta.url));

// These values are code-built URLs, module constants, internal route strings,
// or in-repo legal/notice data. Runtime third-party URLs must use safeHref.
// CredentialSetupGuide and PlaceAirportInfo sanitize their values in a helper
// before the JSX binding; IntegrationDetail sanitizes DpaChip's local binding.
const ALLOWED: Record<string, string[]> = {
  "app/(legal)/LegalTabBar.tsx": ["p.href"],
  "app/(legal)/terms/content.en.tsx": ["row.url", "row.licenseUrl"],
  "app/(legal)/terms/content.de.tsx": ["row.url", "row.licenseUrl"],
  "app/(legal)/licenses/page.tsx": ["notice.licenseUrl", "notice.projectUrl"],
  // Its type admits only paths below /settings/.
  "app/settings/SettingsLinks.tsx": ["href"],
  // A relative place link with the percent-encoded share token in the fragment.
  "app/s/[token]/SharedViewClient.tsx": ["placeAppUrl(place, token)"],
  // Draft targets are built by adminSettingHref, the auth policy page and ConfigSchemaForm.
  // The menu also requires the path to match a registered admin destination.
  "components/admin/AdminDraftSummary.tsx": ["resumeHref"],
  "components/admin/AdminSidebar.tsx": ["entry.href"],
  "components/admin/AdminTopBar.tsx": ["crumb.href"],
  // The sign-in page path with a return target that safeReturnPath reduces to a same-site path.
  "components/auth/freshSignIn.tsx": ["freshSignInHref(returnPath)"],
  "components/admin/AdminSignInRequired.tsx": ["freshSignInHref(returnPath)"],
  // Paths of files this build ships, named by a literal scheme and the installed MapLibre version.
  "components/map/MapResourceHints.tsx": [
    'openMapXStyleUrl("light")',
    'openMapXStyleUrl("dark")',
    "mapLibreWorkerUrl(maplibrePackage.version)",
  ],
  // `External` links only what its own safeHref call returns; its callers hand it the raw value.
  "components/admin/conditions/ConditionsTerms.tsx": ["safe", "text(terms.licenceUrl)", "termsUrl"],
  // Constant addresses of this project's documentation, and of where OpenConditions takes reports.
  "components/admin/conditions/FeedEndpoints.tsx": ["REPORT"],
  "components/admin/conditions/ConditionsUnavailable.tsx": ["GUIDE"],
  "components/admin/conditions/RestoreState.tsx": ["GUIDE"],
  // A fixed admin path with the service's id encoded.
  "components/admin/conditions/StatusTab.tsx": ["logs"],
  // A `safeHref(...)` result held in a const; an address it refuses is reported instead of linked.
  "components/admin/conditions/LoginDialog.tsx": ["address"],
  "components/menu/MenuRow.tsx": ["href"],
  "components/admin/shared/AdminPageHeader.tsx": ["backHref"],
  // Summary links come from the deployment-filtered registry and fixed internal paths.
  "components/admin/overview/InstanceSummary.tsx": ["health.href", "href", "serviceLink.href"],
  "components/admin/overview/RecentActivity.tsx": [
    "href",
    'adminJobHref({ id: job.id, source: job.source, returnTo: "/admin" })',
  ],
  // Registry entries and validated job-return values are internal administration destinations.
  "components/admin/data/DataWorkspace.tsx": ["entry.href"],
  "components/admin/activity/JobList.tsx": ["selection.returnTo"],
  // jobOriginPage returns a fixed admin path, encoding a service id and refusing dot segments.
  "components/admin/activity/JobDetail.tsx": ["originPage"],
  // The API base joined with the SDK's diagnostics report route, whose job id it encodes.
  "components/admin/system/SystemHealth.tsx": ["downloadHref"],
  // adminJobHref validates the source/id and encodes every runtime part into an internal query.
  "components/admin/activity/AdminJobLink.tsx": ["adminJobHref({ id, source, returnTo })"],
  "components/admin/activity/AdminJobTray.tsx": [
    "adminJobHref({ id: job.jobId, source: job.source, returnTo: job.returnTo })",
  ],
  "components/admin/services/TransitSourcesSection.tsx": [
    'adminJobHref({ id: syncJob?.jobId ?? lastJobId ?? "", source: "data-manager" })',
  ],
  "components/admin/services/BackupTargetSection.tsx": [
    'adminJobHref({ id: target.lastCopy.jobId, source: "application" })',
  ],
  "components/admin/services/BackupStatusStrip.tsx": [
    'adminJobHref({ id: jobId, source: "application", returnTo: "/admin/system/backups" })',
  ],
  "components/admin/services/NotablePlacesMaintenance.tsx": [
    `lastAcceptedJobId ? adminJobHref({ id: lastAcceptedJobId, source: "application", returnTo: "/admin/data/search", }) : "/admin/activity"`,
  ],
  "components/admin/services/OvertureMaintenance.tsx": [
    `lastAcceptedJobId ? adminJobHref({ id: lastAcceptedJobId, source: "application", returnTo: "/admin/data/overture", }) : "/admin/activity"`,
  ],
  "components/admin/services/SearchIndexMaintenance.tsx": [
    `lastAcceptedJobId ? adminJobHref({ id: lastAcceptedJobId, source: "application", returnTo: "/admin/data/search", }) : "/admin/activity"`,
  ],
  "components/auth/MangroveLocalAccountSection.tsx": ["MANGROVE_HOME_URL"],
  "components/panels/place/reviews/WriteReviewDialog.tsx": ["MANGROVE_HOME_URL"],
  // phoneHref puts a literal "tel:" in front of the number.
  "components/panels/place/PlaceOverviewTab.tsx": ["plusCodeUrl(plusCode)", "phoneHref(phone)"],
  // Both bindings are `safeHref(...)` results, held in a const so the button is
  // rendered only when sanitization actually returned a URL.
  "components/panels/place/contributions/OsmContributionGate.tsx": ["messagesHref", "termsHref"],
  // All three are `safeHref(...)` results, each held in a const so its link is
  // rendered only when sanitization actually returned a URL. Every input is
  // third-party: `website` comes from the NSI-derived brand catalog, while
  // `authorUrl` is pulled out of Wikimedia Commons' `Artist` HTML blob by
  // `extractHref` and `licenseUrl` off a Commons `extmetadata` field: an
  // href parsed out of remote HTML is exactly the shape `safeHref` exists for.
  "components/panels/category/BrandHeaderCard.tsx": ["website", "authorUrl", "licenseUrl"],
  "components/admin/integrations/CredentialSetupGuide.tsx": ["url", "buildMailto(setup.email)"],
  "components/panels/place/PlaceAirportInfo.tsx": ["airport.homeLink", "ourAirportsUrl"],
  "components/panels/place/DataSourceSections.tsx": ["rentalUri"],
  "components/admin/integrations/IntegrationDetail.tsx": ["href", "privacyHref"],
  // The chip renders an anchor only when safeHref(attr?.url) returns a URL.
  "components/ui/AttributionStrip.tsx": ["link"],
  // A `safeHref(...)` result held in a const so the Website pill can be conditional.
  "components/ui/PlaceResultRow.tsx": ["website", "phoneHref(phone)"],
  // A `safeHref(...)` result held in a const so the link of an alert can be conditional.
  "components/panels/transit/AlertCard.tsx": ["href"],
};

function collectTsxFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectTsxFiles(full));
    else if (entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx")) files.push(full);
  }
  return files;
}

function lineNumber(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function readExpression(source: string, openBrace: number): string | undefined {
  let depth = 1;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  for (let index = openBrace + 1; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBrace + 1, index).trim();
    }
  }
  return undefined;
}

function findUnsafeHrefs(file: string): string[] {
  const source = fs.readFileSync(file, "utf8");
  const relative = path.relative(SRC_DIR, file);
  const allowed = new Set(ALLOWED[relative] ?? []);
  const offenders: string[] = [];

  for (const match of source.matchAll(/href=\{/g)) {
    const expression = readExpression(source, (match.index ?? 0) + "href=".length);
    if (!expression) continue;
    if (
      expression.startsWith("safeHref(") ||
      expression.startsWith('"') ||
      expression.startsWith("'") ||
      expression.startsWith("`") ||
      [...allowed].some((entry) => entry.replace(/\s+/g, " ") === expression.replace(/\s+/g, " "))
    ) {
      continue;
    }
    offenders.push(`${relative}:${lineNumber(source, match.index ?? 0)}: ${expression}`);
  }
  return offenders;
}

describe("JSX href sanitization coverage", () => {
  const files = collectTsxFiles(SRC_DIR);

  it("guards every runtime URL passed through JSX href", () => {
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.flatMap(findUnsafeHrefs);
    expect(offenders).toEqual([]);
  });
});
