import { describe, expect, it } from "vitest";
import {
  CONDITIONS_ADMINISTRATION,
  CONDITIONS_ADMINISTRATION_URL,
  CONDITIONS_READER_URL,
  conditionsAdministrationGap,
} from "../conditions-administration";
import type { LoadedService } from "../types";

const { settings, serviceId, extensionId } = CONDITIONS_ADMINISTRATION;
const fields = {
  [settings.port]: { type: "string", default: "" },
  [settings.host]: { type: "string", default: "" },
  [settings.token]: { type: "string", "x-openmapx-secret": true },
};

function installed(
  change: {
    service?: Partial<LoadedService>;
    container?: Record<string, unknown>;
    properties?: Record<string, unknown>;
  } = {},
): LoadedService {
  return {
    manifest: {
      id: serviceId,
      name: serviceId,
      version: "1.0.0",
      quality: "community",
      container: { image: "example/ingest", tag: "1", expose: [4100], ...change.container },
      configSchema: { type: "object", properties: change.properties ?? fields },
    } as LoadedService["manifest"],
    directory: "/community/ingest",
    isBuiltIn: false,
    enabled: true,
    extension: { id: extensionId, approvedGrants: ["reachable-by-platform"] },
    ...change.service,
  };
}

describe("administered conditions service", () => {
  it("has one fixed address inside the stack", () => {
    expect(CONDITIONS_ADMINISTRATION_URL).toBe("http://openmapx-openconditions-ingest:4101");
    expect(CONDITIONS_READER_URL).toBe("http://openmapx-openconditions-ingest:4100");
  });

  it("uses a port that fetch connects to", async () => {
    // The Fetch standard blocks the ports of other protocols, which curl does not.
    const { port } = new URL(CONDITIONS_ADMINISTRATION_URL);
    const refusal = await fetch(`http://127.0.0.1:${port}`, { method: "HEAD" }).then(
      () => undefined,
      (error: Error) => (error.cause as Error).message,
    );
    expect(refusal).not.toBe("bad port");
  });

  it("is ready when the installed service is enabled, reachable and has the listener", () => {
    expect(conditionsAdministrationGap([installed()])).toBeNull();
  });

  it.each([
    ["nothing is installed", [], "not_installed"],
    [
      "another extension brought a service of that name",
      [installed({ service: { extension: { id: "other", approvedGrants: [] } } })],
      "not_installed",
    ],
    [
      "a service of that name belongs to no extension",
      [installed({ service: { extension: undefined } })],
      "not_installed",
    ],
    ["the service is not selected", [installed({ service: { enabled: false } })], "service_off"],
    ["the release has no administration port", [installed({ properties: {} })], "unsupported"],
    [
      "the release would take the token in the clear",
      [installed({ properties: { ...fields, [settings.token]: { type: "string" } } })],
      "unsupported",
    ],
    [
      "the operator did not approve the shared network",
      [installed({ service: { extension: { id: extensionId, approvedGrants: [] } } })],
      "not_reachable",
    ],
    [
      "the service uses the host's network",
      [installed({ container: { networkMode: "host" } })],
      "not_reachable",
    ],
  ])("is refused when %s", (_case, services, gap) => {
    expect(conditionsAdministrationGap(services)).toBe(gap);
  });
});
