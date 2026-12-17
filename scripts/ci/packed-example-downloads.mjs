// Preloaded only for this fixture's host CLI preview and install. Supply bytes
// at the download boundary so the host still verifies every pin and archive.
// No published artifacts, production URL exceptions or local HTTP server.
import { constants, copyFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";

const dir = process.env.PACKED_EXAMPLE_DIR;
const moduleUrl = new URL("../../packages/cli/src/lib/integration-store.ts", import.meta.url);
const { IntegrationStore } = await import(moduleUrl);
class FixtureStore extends IntegrationStore {
  constructor(options) {
    super({
      ...options,
      async download({ url, destination }) {
        const match =
          /^https:\/\/packed\.invalid\/(sample-(?:search|facts|overlay)\.tar\.gz)$/.exec(url.href);
        if (!match) throw Error("Unexpected packed example URL");
        copyFileSync(join(dir, match[1]), destination, constants.COPYFILE_EXCL);
      },
    });
  }
}
mock.module(moduleUrl.href, { exports: { IntegrationStore: FixtureStore } });
