import { defineConfig } from "vitest/config";
import { localTestWorkers } from "./scripts/local-test-workers";
import { TimedTestSequencer } from "./scripts/timed-test-sequencer";
import { createRepoVitestAliases } from "./vitest.aliases";

// Single source of truth for the whole repo's test run. The projects split the
// suite by environment: `node` for backend/lib code, `web` and `web-own-process`
// (jsdom) for the Next.js app and the React-bound packages. Scope a run with
// `pnpm test --project 'web*'` / `--project node`, or filter by path/name
// (`pnpm vitest run <substring>`). There are intentionally no per-package
// vitest configs: this file owns discovery for every workspace.
const alias = createRepoVitestAliases(__dirname);

// Coverage instrumentation slows code down several times, most of all tests that
// parse many files. `scripts/` is not part of the report, and its tests scan the
// whole repository, so a coverage run leaves them to the plain one.
const withCoverage = process.argv.some((arg) => /^--coverage(\.|=|$)/.test(arg));

// Shared by both projects: workspace import aliases + global test APIs, plus the
// @mui/material inline. MUI 9.1.0 vendored its own Transition whose .mjs build
// imports `react-transition-group/TransitionGroupContext` as a bare,
// extensionless subpath; react-transition-group 4.4.5 ships no `exports` map, so
// Node's native ESM loader rejects it while vite's resolver handles it. Inlining
// MUI routes the import through vite, matching production resolution.
const shared = {
  resolve: { alias },
  test: {
    globals: true,
    // 5s (the default) is too tight under full-suite CPU saturation for the
    // legitimately slow tests: real crypto KDFs (mangrove-react keypair
    // decrypt) and the conformance test's 84 per-integration dynamic imports.
    // 15s keeps headroom while still catching a genuine hang.
    testTimeout: withCoverage ? 60_000 : 15_000,
    // Suite hooks boot whole Fastify apps and their route plugin graphs once per
    // file, which under the same saturation outlasts a single test. A hook that
    // times out leaves its fixtures unassigned for the teardown hooks.
    hookTimeout: withCoverage ? 120_000 : 30_000,
    server: { deps: { inline: [/@mui\/material/] } },
  },
};

// The `web` project loads jsdom once per worker and gives each test file a fresh
// VM context, which runs the suite about twice as fast as a process per file.
// Such a context lacks some of what Node adds to a process (`crypto.subtle`,
// `ReadableStream`, decompression) and keeps `window` and `location` fixed. A
// test that needs one of these belongs here and runs in a process of its own.
const webOwnProcess = [
  "apps/web/src/app/auth/confirm/page.test.tsx",
  "apps/web/src/app/mobile-auth/MobileAuthPage.test.tsx",
  "apps/web/src/components/admin/activity/__tests__/ActivityConsumers.test.tsx",
  "apps/web/src/components/admin/integrations/__tests__/IntegrationAdminConsumers.test.tsx",
  "apps/web/src/components/auth/PrivacyDataSection.test.tsx",
  "apps/web/src/components/map/CategoryResultMarkers.test.tsx",
  "apps/web/src/components/panels/place/PlaceReviewsTab.signing.test.tsx",
  "apps/web/src/components/panels/place/reviews/WriteReviewDialog.privacy.test.tsx",
  "apps/web/src/components/panels/place/reviews/WriteReviewDialog.signing.test.tsx",
  "apps/web/src/hooks/useExtensions.test.tsx",
  "apps/web/src/integration-api/overlay/rasterResponseProtocol.test.ts",
  "apps/web/src/lib/admin/integrationAdmin.test.tsx",
  "apps/web/src/lib/admin/serviceAdmin.test.tsx",
  "apps/web/src/lib/navigation/useNavigationVoice.test.ts",
  "apps/web/src/lib/offlineAreas/packageDownload.test.ts",
  "apps/web/src/lib/offlineAreas/pmtilesReader.test.ts",
  "apps/web/src/lib/platformCapabilities.test.ts",
  "apps/web/src/lib/setLocale.test.ts",
  "apps/web/src/proxy.test.ts",
  "integrations/fuel/__tests__/map-contributors.test.tsx",
  "integrations/overlay-live-transit/__tests__/popup.test.tsx",
  "packages/mangrove-react/src/useKeypair.test.tsx",
  "packages/mangrove-react/src/useSubmitReview.test.tsx",
];
const web = {
  ...shared.test,
  environment: "jsdom",
  setupFiles: ["./apps/web/src/test/setup.ts"],
};

export default defineConfig({
  test: {
    sequence: { sequencer: TimedTestSequencer },
    // The VM pool retains modules from earlier jsdom contexts. Recycle a
    // worker between files before six growing heaps push the host into swap.
    vmMemoryLimit: "512MiB",
    // CI runners are ours alone. `--maxWorkers` still decides where it is given.
    ...(process.env.CI ? {} : { maxWorkers: localTestWorkers() }),
    // Collected non-gating in CI for now (no thresholds) to establish an honest
    // repo-wide baseline; gate later. `include` spans real source only.
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      // The report is the point of the non-gating coverage run; write it even
      // when a test fails so one slow test does not discard the baseline.
      reportOnFailure: true,
      include: [
        "apps/*/src/**",
        "packages/*/src/**",
        "packages/*/*.ts",
        "integrations/**",
        "services/data-manager/**",
      ],
      exclude: [
        "**/node_modules/**",
        "**/*.test.ts",
        "**/*.test.tsx",
        "**/*.d.ts",
        "**/__tests__/**",
        "**/test/**",
        "**/*.config.*",
        "**/types.ts",
        "**/types/**",
      ],
    },
    projects: [
      {
        ...shared,
        test: {
          ...shared.test,
          name: "node",
          environment: "node",
          setupFiles: ["./vitest.setup.node.ts"],
          include: [
            "apps/api/src/**/*.test.ts",
            "apps/api/scripts/**/*.test.ts",
            "apps/transitous-runner/src/**/*.test.ts",
            // Mobile Node-side config/plugin tests only. React Native component
            // and coordinator tests run under `apps/mobile`'s own jest-expo
            // project, which neither Vitest environment can host.
            "apps/mobile/config/**/*.test.ts",
            "apps/mobile/plugins/**/*.test.ts",
            "apps/mobile/scripts/**/*.test.ts",
            "apps/mobile/qa/**/*.test.ts",
            "apps/mobile/release/**/*.test.ts",
            "apps/mobile/compliance/**/*.test.ts",
            "apps/mobile/store/**/*.test.ts",
            "integrations/**/*.test.ts",
            "packages/**/*.test.ts",
            ...(withCoverage ? [] : ["scripts/**/*.test.ts"]),
            "services/dawarich-app/**/*.test.ts",
            "services/dawarich-sidekiq/**/*.test.ts",
            "services/data-manager/**/*.test.ts",
            "services/motis/**/*.test.ts",
            "services/motis-feed-proxy/**/*.test.ts",
            "services/redis/**/*.test.ts",
            "services/valhalla/**/*.test.ts",
            "services/brouter/**/*.test.ts",
          ],
          // jsdom-owned paths run in the `web` project below: exclude here so
          // they don't run twice.
          exclude: [
            "**/node_modules/**",
            "packages/core/src/hooks/**",
            "packages/mangrove-react/**",
          ],
        },
      },
      {
        ...shared,
        test: {
          ...web,
          name: "web",
          pool: "vmForks",
          include: [
            "apps/web/src/**/*.test.ts?(x)",
            "packages/core/src/hooks/**/*.test.ts?(x)",
            "packages/mangrove-react/**/*.test.ts?(x)",
            // Integration map-layer/legend components render React against jsdom
            // and import the web app's `@/*` aliases, so they belong here rather
            // than in the plain-node `integrations/**/*.test.ts` suite above.
            "integrations/**/*.test.tsx",
          ],
          exclude: ["**/node_modules/**", ...webOwnProcess],
        },
      },
      {
        ...shared,
        test: { ...web, name: "web-own-process", include: webOwnProcess },
      },
    ],
  },
});
