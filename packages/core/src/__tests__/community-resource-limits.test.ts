// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are literal Docker Compose references under test
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import {
  BUILT_IN_SERVICES_WITHOUT_PRIVILEGE_LOCK,
  renderCompose,
  renderServiceSnippet,
} from "../services/compose-renderer";
import { validateServiceManifest } from "../services/manifest-schema";
import type { LoadedService, ServiceManifest } from "../services/types";

const validateCommunity = (raw: unknown) => validateServiceManifest(raw, { firstParty: false });
const validateFirstParty = (raw: unknown) => validateServiceManifest(raw, { firstParty: true });

function manifest(container: Record<string, unknown> = {}, quality = "community") {
  return {
    id: "community-limits",
    name: "Community Limits",
    version: "1.0.0",
    platform: "1.0",
    quality,
    container: { image: "alpine", tag: "latest", expose: [8080], ...container },
  };
}

function service(
  overrides: Partial<ServiceManifest["container"]>,
  { builtIn }: { builtIn: boolean },
): LoadedService {
  return {
    manifest: {
      id: builtIn ? "first-party-limits" : "community-limits",
      name: "Limits",
      version: "1.0.0",
      quality: builtIn ? "built-in" : "community",
      container: { image: "alpine", tag: "latest", expose: [8080], ...overrides },
    },
    directory: "/tmp/limits",
    isBuiltIn: builtIn,
    enabled: true,
    ...(builtIn ? {} : { extension: { id: "limits-ext", approvedGrants: [] } }),
  };
}

describe("community container memory limit", () => {
  it("is required", () => {
    const result = validateCommunity(manifest());
    expect(result.valid).toBe(false);
    expect(result.errors?.join("\n")).toMatch(/community_memory_limit_required/);
  });

  it.each(["6m", "64m", "512m", "1g", "1.5g", "2G", "512MB", "6144k", "0.01g", "6.5m"])(
    "accepts %s",
    (memory) => {
      expect(validateCommunity(manifest({ memory })).valid).toBe(true);
    },
  );

  it.each([
    "",
    "0m",
    "0g",
    "5m",
    "5.9m",
    "1k",
    "6143k",
    "0.005g",
    "512",
    "512x",
    "-1g",
    "lots",
    "1e3m",
    "512m 1g",
    "512m; privileged",
    "m",
    "${MEMORY}",
    "${MEMORY:-512m}",
    "$MEMORY",
  ])("rejects %j", (memory) => {
    const result = validateCommunity(manifest({ memory }));
    expect(result.valid).toBe(false);
    expect(result.errors?.join("\n")).toMatch(/community_memory_limit_required/);
  });

  it("is not required of a first-party service", () => {
    expect(validateFirstParty(manifest({}, "built-in")).valid).toBe(true);
  });

  it("is checked again when a hand-built community service is rendered", () => {
    expect(() => renderServiceSnippet(service({}, { builtIn: false }), {})).toThrow(
      /community_memory_limit_required/,
    );
    expect(() =>
      renderServiceSnippet(service({ memory: "${POSTGRES_PASSWORD}" }, { builtIn: false }), {}),
    ).toThrow(/community_memory_limit_required/);
  });
});

describe("community container hardening", () => {
  it("limits processes, blocks privilege gain and keeps the memory limit", () => {
    const snippet = renderServiceSnippet(service({ memory: "256m" }, { builtIn: false }), {});
    expect(snippet.security_opt).toEqual(["no-new-privileges:true"]);
    expect(snippet).not.toHaveProperty("pids_limit");
    expect(snippet.deploy?.resources?.limits).toEqual({ memory: "256m", pids: 512 });
  });

  it("appears in the rendered Compose file", () => {
    const { composeYaml } = renderCompose([service({ memory: "256m" }, { builtIn: false })], {});
    const rendered = load(composeYaml) as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(rendered.services["community-limits"]).toMatchObject({
      security_opt: ["no-new-privileges:true"],
      deploy: { resources: { limits: { memory: "256m", pids: 512 } } },
    });
  });

  it("gives a first-party service the privilege lock but only its declared limits", () => {
    const snippet = renderServiceSnippet(service({}, { builtIn: true }), {});
    expect(snippet).not.toHaveProperty("pids_limit");
    expect(snippet.security_opt).toEqual(["no-new-privileges:true"]);
    expect(snippet.deploy).toBeUndefined();

    const sized = renderServiceSnippet(service({ memory: "2g" }, { builtIn: true }), {});
    expect(sized.deploy?.resources?.limits).toEqual({ memory: "2g" });
    expect(sized).not.toHaveProperty("pids_limit");
    expect(sized.security_opt).toEqual(["no-new-privileges:true"]);
  });

  it("leaves a listed first-party service without the privilege lock", () => {
    const listed = service({}, { builtIn: true });
    listed.manifest = { ...listed.manifest, id: "nominatim" };
    expect(BUILT_IN_SERVICES_WITHOUT_PRIVILEGE_LOCK.has("nominatim")).toBe(true);
    expect(renderServiceSnippet(listed, {})).not.toHaveProperty("security_opt");
  });

  it("drops all capabilities from a community service by default", () => {
    const snippet = renderServiceSnippet(service({ memory: "256m" }, { builtIn: false }), {});
    expect(snippet.cap_drop).toEqual(["ALL"]);
    expect(snippet).not.toHaveProperty("cap_add");
  });

  it("never narrows the default drop to a community manifest's list", () => {
    expect(
      renderServiceSnippet(service({ memory: "256m", capDrop: ["MKNOD"] }, { builtIn: false }), {})
        .cap_drop,
    ).toEqual(["ALL"]);
    expect(
      renderServiceSnippet(service({ memory: "256m", capDrop: ["ALL"] }, { builtIn: false }), {})
        .cap_drop,
    ).toEqual(["ALL"]);
  });

  it("adds back only requested capabilities once all are approved", () => {
    const capAdd = ["NET_RAW", "CHOWN"];
    const granted = service({ memory: "256m", capAdd }, { builtIn: false });
    granted.extension = { id: "limits-ext", approvedGrants: ["capability:NET_RAW"] };
    expect(() => renderServiceSnippet(granted, {})).toThrow(/capability:CHOWN/);
    granted.extension.approvedGrants = [
      "capability:NET_RAW",
      "capability:CHOWN",
      "capability:KILL",
    ];
    const snippet = renderServiceSnippet(granted, {});
    expect(snippet.cap_add).toEqual(capAdd);
    expect(snippet.cap_drop).toEqual(["ALL"]);
  });

  it("refuses a blanket capability grant even at render time", () => {
    const invalid = service({ memory: "256m", capAdd: ["ALL"] }, { builtIn: false });
    invalid.extension = { id: "limits-ext", approvedGrants: ["capability:ALL"] };
    expect(() => renderServiceSnippet(invalid, {})).toThrow(/cap_add_all_forbidden/);
  });

  it("leaves a first-party service's capabilities as declared", () => {
    expect(renderServiceSnippet(service({}, { builtIn: true }), {})).not.toHaveProperty("cap_drop");
  });

  it("keeps a first-party service's declared capability drop", () => {
    expect(
      renderServiceSnippet(service({ capDrop: ["ALL"] }, { builtIn: true }), {}),
    ).toMatchObject({ cap_drop: ["ALL"] });
  });

  it("never renders a community service under a listed first-party id", () => {
    const community = service({ memory: "256m" }, { builtIn: false });
    community.manifest = { ...community.manifest, id: "nominatim" };
    expect(() => renderServiceSnippet(community, {})).toThrow(/has the id of a built-in service/);
  });
});

const composeAvailable =
  spawnSync("docker", ["compose", "version"], { stdio: "ignore", timeout: 15_000 }).status === 0;

// Compose rejects a service that sets pids_limit beside deploy.resources.limits,
// so the rendered file has to parse with the real tool. `config` only reads and
// validates the file: it starts, pulls and builds nothing.
describe.skipIf(!composeAvailable)(
  "community Compose output with the docker compose parser",
  () => {
    it("is a valid project beside a first-party service", () => {
      const { composeYaml } = renderCompose(
        [
          service({ memory: "256m" }, { builtIn: false }),
          service({ memory: "2g" }, { builtIn: true }),
          {
            ...service(
              { memory: "256m", gpu: { driver: "nvidia", count: "all", capabilities: ["gpu"] } },
              { builtIn: false },
            ),
            manifest: {
              ...service(
                { memory: "256m", gpu: { driver: "nvidia", count: "all", capabilities: ["gpu"] } },
                { builtIn: false },
              ).manifest,
              id: "community-gpu",
            },
            extension: { id: "community-gpu-ext", approvedGrants: ["gpu"] },
          },
        ],
        {},
      );
      const directory = mkdtempSync(join(tmpdir(), "openmapx-compose-parse-"));
      try {
        const file = join(directory, "docker-compose.yml");
        writeFileSync(file, composeYaml);
        const output = execFileSync(
          "docker",
          [
            "compose",
            "--project-name",
            "openmapx-parse-check",
            "-f",
            file,
            "config",
            "--format",
            "json",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
        );
        const project = JSON.parse(output) as {
          services: Record<
            string,
            {
              cap_drop?: string[];
              security_opt?: string[];
              deploy?: { resources?: { limits?: Record<string, unknown> } };
            }
          >;
        };
        expect(project.services["community-limits"]?.cap_drop).toEqual(["ALL"]);
        expect(project.services["community-limits"]?.security_opt).toEqual([
          "no-new-privileges:true",
        ]);
        expect(project.services["community-limits"]?.deploy?.resources?.limits).toMatchObject({
          memory: String(256 * 1024 * 1024),
          pids: 512,
        });
        expect(project.services["community-gpu"]?.deploy?.resources?.limits).toMatchObject({
          pids: 512,
        });
        expect(
          project.services["first-party-limits"]?.deploy?.resources?.limits,
        ).not.toHaveProperty("pids");
        expect(project.services["first-party-limits"]?.security_opt).toEqual([
          "no-new-privileges:true",
        ]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  },
);
