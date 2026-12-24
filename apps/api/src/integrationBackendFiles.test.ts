import { globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HostIntegrationContext, IntegrationContext } from "@openmapx/integration-framework";
import ts from "typescript";
import { expect, it } from "vitest";

// getDisallowedSourceIds is also public, but only the host sees other integrations' sources.
type Privilege =
  Exclude<keyof HostIntegrationContext, keyof IntegrationContext> | "getDisallowedSourceIds";
const ordered = {
  getIntegrationsByDomain: "Find the providers in this generation",
  getProviderOrder: "Select providers in the operator's order",
};
const measured = {
  metricsRecorder: "Record provider calls and outcomes in host telemetry",
  providerHealth: "Respect open circuits and report probe outcomes",
};
const cache = {
  getProviderOrderFingerprint: "Invalidate cached results when the serving chain changes",
};
const policy = { getDisallowedSourceIds: "Check source policy before acquiring or serving data" };
const gated = {
  getDisallowedIntegrationIds: "Skip entire suppliers blocked by the data-use policy",
};
const traffic = {
  getRoadConditionsPolicySnapshot: "Match traffic receipts to the active policy lease",
};
const feeds = { attributionIndex: "Resolve credits for the feeds served by MOTIS" };

// A new use must carry a reason. Check that every
// host-only member is accounted for, even before a built-in starts using it.
const inventory = {
  "air-quality": {
    cursorCodec: "Sign and verify station snapshot cursors",
    ...policy,
    getIntegrationsByDomain: "Collect station providers",
    ...measured,
  },
  "data-source": {
    ...policy,
    getIntegrationsByDomain: "Discover data sources",
    metricsRecorder: "Measure shared mobility calls",
  },
  geocoding: { ...ordered, ...cache, ...gated, providerHealth: measured.providerHealth },
  "geocoding-db-ris": { attributionIndex: "Credit DB RIS station results" },
  "geocoding-entur": policy,
  "geocoding-photon": policy,
  hotels: policy,
  "overlay-satellite": policy,
  "knowledge-ourairports": { attributionIndex: "Credit airport details" },
  "landmark-models": { ...policy, getIntegrationsByDomain: "Find enabled landmark providers" },
  "live-transit-delfi-siri": policy,
  "live-transit-entur": policy,
  "live-transit-motis": feeds,
  "live-transit-siri-sx-ch": {
    getIntegrationsByDomain: "Bind the staged Swiss transit alert provider",
  },
  "overlay-live-transit": ordered,
  "overlay-tool-travel-time": ordered,
  "overlay-traffic-flow": ordered,
  "overlay-weather": policy,
  photos: { ...ordered, ...cache, ...policy, ...gated },
  "poi-search": { ...ordered, ...cache, ...policy },
  reviews: ordered,
  "reviews-mangrove": { ...policy, ...gated },
  "ride-hailing": { getIntegrationsByDomain: "Collect ride providers", ...measured, ...policy },
  "road-conditions": { ...ordered, ...policy, ...traffic },
  routing: { ...ordered, ...cache, ...measured, ...policy, ...traffic },
  "search-nlp": {
    ...ordered,
    ...policy,
    registerDisclosure: "Disclose the configured NLP backend",
  },
  "search-suggestions": {
    ...cache,
    ...gated,
    getIntegrationsByDomain: "Merge suggestion providers",
    getProviderOrder: "Avoid storing suggestions from a hosted geocoding primary",
    ...measured,
  },
  transit: { ...ordered, ...measured, ...policy },
  "transit-dynamic-registry": policy,
  "transit-entur": policy,
  "transit-mbta": policy,
  "transit-motis": feeds,
  "transit-opentransportdata-ch": { ...policy, ...gated },
  "transit-otp": policy,
  weather: { ...ordered, ...cache, ...policy, ...gated },
} satisfies Record<string, Partial<Record<Privilege, string>>>;

it("accounts for built-in backend access to host privileges", () => {
  const root = resolve(import.meta.dirname, "../../../integrations");
  const context = join(root, "../packages/integration-framework/src/context.ts");
  const sourceFile = ts.createSourceFile(
    context,
    readFileSync(context, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const host = sourceFile.statements.find(
    (node): node is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(node) && node.name.text === "HostIntegrationContext",
  );
  if (!host) throw Error("Missing HostIntegrationContext");
  const privileges = new Set(host.members.map((member) => member.name?.getText(sourceFile)));
  expect(new Set(Object.values(inventory).flatMap(Object.keys))).toEqual(privileges);
  // An approximation: computed keys, destructuring assignments and access
  // through a shared helper other than the ones named below are not seen.
  const actual: Record<string, Set<string>> = {};
  for (const file of globSync("*/**/*.{ts,mts,js,mjs}", {
    cwd: root,
    exclude: [
      "_*/**",
      "**/{node_modules,dist,__tests__,__fixtures__}/**",
      "**/*.{test,spec,fixture,fixtures}.*",
    ],
  })) {
    const id = file.split("/")[0];
    if (!id) continue;
    const source = readFileSync(join(root, file), "utf8");
    const record = (key: string) => {
      if (!privileges.has(key)) return;
      actual[id] ??= new Set();
      actual[id].add(key);
    };
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node)) record(node.name.text);
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
        record(node.argumentExpression.text);
      if (ts.isBindingElement(node)) {
        const key = node.propertyName ?? node.name;
        if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) record(key.text);
      }
      // This shared helper reads both members on its caller's behalf.
      if (
        ts.isImportSpecifier(node) &&
        (node.propertyName ?? node.name).text === "collectOrderedProviders"
      )
        Object.keys(ordered).forEach(record);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  }
  expect(Object.keys(actual).sort()).toEqual(Object.keys(inventory).sort());
  for (const [id, members] of Object.entries(inventory)) {
    for (const reason of Object.values(members)) expect(reason.trim()).not.toBe("");
    expect(actual[id], id).toEqual(new Set(Object.keys(members)));
  }
});
