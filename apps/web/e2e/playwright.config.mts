import { defineConfig, type Project } from "playwright/test";

const fixturePort = 3001;
const crossOriginPort = 4311;
const webPort = 4314;
const sameOriginWebPort = 4312;
const gatewayPort = 4313;
const fixtureOrigin = `http://127.0.0.1:${fixturePort}`;
// Managed TileJSON and glyphs are always page-relative, even with a separate API.
function gateway(port: number, upstream: number, tilesOnly: boolean) {
  return {
    command: "node gateway.mts",
    cwd: import.meta.dirname,
    url: `http://127.0.0.1:${port}/offline`,
    env: {
      GATEWAY_PORT: String(port),
      GATEWAY_FIXTURE_ORIGIN: fixtureOrigin,
      GATEWAY_WEB_ORIGIN: `http://127.0.0.1:${upstream}`,
      GATEWAY_TILES_ONLY: tilesOnly ? "1" : "0",
    },
    stdout: "pipe" as const,
    reuseExistingServer: false,
  };
}

/**
 * Bundled Firefox and WebKit join only when asked for, so the nightly job keeps
 * to Chrome and needs no further browser downloads.
 */
const extraEngines: Project[] =
  process.env.OPENMAPX_E2E_ENGINES === "all"
    ? [
        { name: "firefox", use: { browserName: "firefox" } },
        { name: "webkit", use: { browserName: "webkit" } },
      ]
    : [];

/**
 * Browser journeys against the production build (`pnpm --filter @openmapx/web build`).
 *
 * The app runs from its standalone output with every API, tile and glyph origin
 * pointed at a local fixture server, so nothing leaves the machine. MapLibre
 * needs WebGL2; runners without a GPU get it from SwiftShader.
 *
 * Two copies of the app run: one on its own origin calling the fixture server
 * across origins, and one behind a gateway that serves page, API and tiles from
 * a single origin, as a Traefik deployment does.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: "../test-results/e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  // Software WebGL on a shared runner draws slowly; a journey that waits for
  // several redraws needs room beyond a single slow frame.
  timeout: 120_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never", outputFolder: "../playwright-report" }]]
    : "list",
  use: {
    baseURL: `http://127.0.0.1:${crossOriginPort}`,
    headless: true,
    viewport: { width: 1280, height: 800 },
    locale: "en-US",
    timezoneId: "Europe/Berlin",
    serviceWorkers: "block",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chrome",
      use: {
        channel: "chrome",
        launchOptions: {
          args: [
            "--use-angle=swiftshader",
            "--enable-unsafe-swiftshader",
            "--ignore-gpu-blocklist",
          ],
        },
      },
    },
    ...extraEngines,
  ],
  webServer: [
    {
      command: "node fixture-server.mts",
      cwd: import.meta.dirname,
      url: `${fixtureOrigin}/api/map-config`,
      env: { FIXTURE_PORT: String(fixturePort) },
      stdout: "pipe",
      reuseExistingServer: false,
    },
    {
      command: "node .next/standalone/apps/web/server.js",
      cwd: `${import.meta.dirname}/..`,
      url: `http://127.0.0.1:${webPort}/offline`,
      env: {
        PORT: String(webPort),
        HOSTNAME: "127.0.0.1",
        OPENMAPX_UI_GALLERY: "1",
        NEXT_PUBLIC_API_URL: fixtureOrigin,
        INTERNAL_API_URL: fixtureOrigin,
      },
      stdout: "pipe",
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "node .next/standalone/apps/web/server.js",
      cwd: `${import.meta.dirname}/..`,
      url: `http://127.0.0.1:${sameOriginWebPort}/offline`,
      env: {
        PORT: String(sameOriginWebPort),
        HOSTNAME: "127.0.0.1",
        NEXT_PUBLIC_API_URL: "",
        INTERNAL_API_URL: fixtureOrigin,
      },
      stdout: "pipe",
      reuseExistingServer: false,
      timeout: 60_000,
    },
    gateway(crossOriginPort, webPort, true),
    gateway(gatewayPort, sameOriginWebPort, false),
  ],
});
