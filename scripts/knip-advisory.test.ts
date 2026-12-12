import { expect, it } from "vitest";
import advisory from "./knip-advisory.mjs";

it("excludes whole directory names anywhere in a path and file suffixes only at the end", () => {
  const files = [
    "apps/api/src/__tests__/nested/helper.ts",
    "packages/core/src/generated/nested/client.ts",
    "apps/web/src/card.test.tsx",
    "apps/api/src/route.spec.js",
    "packages/core/src/client.generated.ts",
    "packages/core/src/client.d.ts",
    "apps/api/src/testing-tools/helper.ts",
    "packages/core/src/regenerated/client.ts",
    "apps/web/src/card.test.tsx/entry.ts",
    "apps/api/src/route.spec.js.map.ts",
  ];
  const exports = Object.fromEntries(files.map((file) => [file, { symbol: {} }]));
  const result = advisory({ issues: { files: {}, exports, types: {} }, counters: {} });
  expect(Object.keys(result.issues.exports)).toEqual([
    "apps/api/src/testing-tools/helper.ts",
    "packages/core/src/regenerated/client.ts",
    "apps/web/src/card.test.tsx/entry.ts",
    "apps/api/src/route.spec.js.map.ts",
  ]);
});

it("keeps test-backed production gaps without treating registered modules and SDKs as private", () => {
  const files = [
    "apps/api/src/unwired.ts",
    "packages/core/src/service.ts",
    "integrations/transit/index.ts",
    "packages/integration-sdk/src/hooks.ts",
    "apps/web/src/app/page.tsx",
    "apps/web/src/test/fakeMap.ts",
    "apps/mobile/config/mobileConfig.ts",
    "apps/mobile/plugins/carConfigTransforms.ts",
    "apps/mobile/qa/validateReport.ts",
    "apps/mobile/release/manifest.ts",
    "apps/mobile/compliance/permissions.ts",
    "packages/brands/src/generate.ts",
    "apps/web/src/generated/client.ts",
    "apps/web/src/widgets/unused.tsx",
  ];
  const issues = Object.fromEntries(files.map((file) => [file, { [file]: { symbol: file } }]));
  const input = { issues: { files: issues, exports: issues, types: {} }, counters: {} };
  const tests = new Set([
    "apps/api/src/unwired.test.ts",
    "packages/core/src/__tests__/service.test.ts",
    "integrations/transit/index.test.ts",
    "packages/integration-sdk/src/hooks.test.ts",
    "apps/web/src/app/page.test.tsx",
    "apps/web/src/generated/client.test.ts",
  ]);
  const result = advisory(input, (file: string) => tests.has(file.replaceAll("\\", "/")));
  expect(Object.keys(result.issues.files)).toEqual([
    "apps/api/src/unwired.ts",
    "packages/core/src/service.ts",
  ]);
  expect(Object.keys(result.issues.exports)).toEqual([
    "apps/api/src/unwired.ts",
    "packages/core/src/service.ts",
    "apps/web/src/widgets/unused.tsx",
  ]);
  expect(result.counters).toMatchObject({ files: 2, exports: 3, types: 0 });
});
