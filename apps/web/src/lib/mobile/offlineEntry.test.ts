import { de, en } from "@openmapx/i18n";
import { expect, it, vi } from "vitest";

vi.mock("maplibre-gl", () => ({}));
vi.mock("./bridgeClient", () => ({
  BridgeClient: class {
    attach() {
      return true;
    }
    subscribe() {}
    async hello() {
      return { selectedProtocolVersion: null };
    }
  },
}));

it("shows a compatibility notice when the bundled map cannot negotiate", async () => {
  vi.stubGlobal("OFFLINE_COPY", { en, de });
  document.body.innerHTML =
    '<header><select></select><button></button></header><strong></strong><div role="status"></div><main></main><footer></footer>';
  try {
    await import("./offlineEntry");
    window.dispatchEvent(new Event("load"));
    await vi.waitFor(() =>
      expect(document.querySelector('[role="status"]')?.textContent).toBe(
        en.mobileShell.updateRequired,
      ),
    );
  } finally {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  }
});
