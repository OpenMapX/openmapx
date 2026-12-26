import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOST_EXTENSION_REQUEST_BYTES } from "@openmapx/core/api-contracts";
import { services } from "@openmapx/core/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withLocalDeadline } from "../src/lib/execution-deadline";
import {
  HostExtensionError,
  previewHostExtension,
  reconcileRestoredExtensions,
  sendHostExtension,
} from "../src/lib/extension-host";

const mocks = vi.hoisted(() => ({
  record: vi.fn(),
  records: vi.fn(),
  values: vi.fn(),
  inspect: vi.fn(),
  repository: vi.fn(),
  list: vi.fn(),
  docker: vi.fn(),
  run: vi.fn(),
  audit: vi.fn(),
  agent: vi.fn(),
  current: vi.fn(),
  pin: vi.fn(),
  open: vi.fn(),
}));
vi.mock("../src/lib/community-repositories", () => ({
  CommunityRepositoryStore: class {
    constructor(
      private options: {
        hostPathExists: (source: string, signal: AbortSignal) => Promise<boolean>;
      },
    ) {}
    inspect(operation: unknown, signal: AbortSignal, scratch: string) {
      return mocks.repository(operation, signal, scratch, this.options.hostPathExists);
    }
  },
}));
vi.mock("../src/lib/integration-store", () => ({
  IntegrationStore: class {
    inspect = mocks.inspect;
  },
}));
vi.mock("../src/lib/paths", () => ({
  repoPaths: () => ({ root: "/installation", infraDir: "/installation/infra/docker" }),
}));
vi.mock("../src/lib/control-audit", () => ({ appendControlAudit: mocks.audit }));
vi.mock("../src/release-helper/plan", () => ({ stackContainers: mocks.list }));
vi.mock("../src/release-helper/render", () => ({ helperDocker: mocks.docker }));
vi.mock("execa", () => ({ execa: mocks.run }));
vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    services: {
      ...actual.services,
      readExtensionRecord: mocks.record,
      stableExtensionRecords: mocks.records,
      readExtensionValues: mocks.values,
      currentConfigurationGeneration: mocks.current,
      openReleaseUpdate: mocks.open,
      configurationGenerationComposeFile: () => import.meta.filename,
      configurationImageReference: () => "api:local",
      readServiceReleaseImageSelection: mocks.pin,
      composeEnvironment: () => ({ PATH: "safe" }),
    },
  };
});
const id = "example";
const token = "private-value";
const accepted = JSON.stringify({ outcome: "reconciled" });
const target = {
  id,
  transactionId: `txn1_${"a".repeat(24)}`,
  deltas: [{ key: "token", value: token }],
};
const reconcile = () => sendHostExtension({ action: "reconcile", target });
const api = {
  serviceId: "api",
  containerId: "c".repeat(64),
  imageId: `sha256:${"e".repeat(64)}`,
  revisionId: "previous",
};
const preview = {
  extension: { id, name: "Example", version: "2.0.0" },
  sourceTrust: "community" as const,
  sourceUrl: null,
  changelog: null,
  code: { backend: true, web: false },
  integrations: [{ id: "demo", sha256: "c".repeat(64), backend: true, web: false }],
  services: [],
  databaseRoles: [],
  missingHostPaths: [],
  providedCapabilities: [],
  settings: [],
  changes: null,
  warnings: [],
  problems: [],
  confirmation: "a".repeat(64),
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.current.mockReturnValue("applied");
  mocks.open.mockReturnValue(null);
  mocks.pin.mockReturnValue({ imageReference: "api:local" });
  mocks.list.mockResolvedValue([api]);
  mocks.docker.mockImplementation(async (args: string[]) =>
    args[0] === "image" ? api.imageId : "healthy",
  );
  mocks.run.mockResolvedValue({ stdout: accepted, exitCode: 0 });
});
describe("operator admission through the installed API", () => {
  it("distinguishes a missing reply, an API refusal and a local inspection failure", async () => {
    mocks.run
      .mockRejectedValueOnce(Error(token))
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ outcome: "refused", reason: "unavailable" }),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          outcome: "resolved",
          installedVersion: null,
          sourceTrust: "community",
          manifest: {
            ...preview.extension,
            platform: "1.0",
            services: [{ repo: "https://github.com/example/demo.git", service: "demo" }],
          },
        }),
      });
    mocks.repository.mockRejectedValueOnce(Error(token));
    for (const message of [
      /No valid reply from the installed API for extension\.resolve/,
      /installed API could not verify extension\.resolve/,
      /host could not inspect the extension/,
    ]) {
      const error = await previewHostExtension({ id }).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(HostExtensionError);
      expect(String(error)).toMatch(message);
      expect(String(error)).not.toContain(token);
    }
    expect(mocks.run).toHaveBeenCalledTimes(3);
  });

  it("refuses a retained generated secret redirected to another service before inspection", async () => {
    const build = (service: string) => ({
      ...preview.extension,
      platform: "1.0",
      services: [{ repo: "https://github.com/example/server.git", service }],
      config: [
        {
          key: "token",
          secret: true,
          generated: true,
          targets: [{ component: `service:${service}`, key: "TOKEN" }],
        },
      ],
    });
    const source = { sourceTrust: "community", sourceUrl: "https://example.test/extension.json" };
    mocks.record.mockReturnValue({
      next: { ...source, state: "retained", manifest: build("server") },
    });
    mocks.run.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        outcome: "resolved",
        ...source,
        installedVersion: null,
        manifest: build("other"),
      }),
    });
    await expect(previewHostExtension({ id })).rejects.toThrow(/original recipients/);
    expect(mocks.repository).not.toHaveBeenCalled();
  });
  it("refuses a generated key omitted for one release and redirected before inspection", async () => {
    const source = { sourceTrust: "community", sourceUrl: "https://example.test/extension.json" };
    const manifest = {
      ...preview.extension,
      platform: "1.0",
      version: "2.0.0",
      services: [{ repo: "https://github.com/example/server.git", service: "other" }],
    };
    mocks.record.mockReturnValue({
      next: { ...source, state: "enabled", manifest, dormantGenerated: ["token"] },
    });
    mocks.values.mockReturnValueOnce([
      {
        key: "token",
        dormant: true,
        publisher: source.sourceUrl,
        trust: source.sourceTrust,
        targets: [{ component: "service:server", key: "TOKEN" }],
      },
    ]);
    mocks.run.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        outcome: "resolved",
        ...source,
        installedVersion: "2.0.0",
        manifest: {
          ...manifest,
          version: "3.0.0",
          config: [
            {
              key: "token",
              secret: true,
              generated: true,
              targets: [{ component: "service:other", key: "TOKEN" }],
            },
          ],
        },
      }),
    });
    await expect(previewHostExtension({ id })).rejects.toThrow(/stays dormant.*original.*purge/);
    expect(mocks.repository).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["generated on", false, true, "service", "service"],
    ["generated off", true, false, "service", "service"],
    ["to host", false, false, "integration", "service"],
    ["to Admin", false, false, "service", "integration"],
    ["rotated Admin secret", false, true, "integration", "mixed"],
    ["unset Admin secret", false, true, "integration", "mixed"],
  ] as const)(
    "refuses %s before inspecting or starting any component",
    async (history, was, now, from, to) => {
      const build = (generated: boolean, owner: string) => ({
        ...preview.extension,
        platform: "1.0",
        services: [{ repo: "https://github.com/example/server.git", service: "server" }],
        integrations: [
          { id: "demo", artifact: "https://example.test/demo.tar.gz", sha256: "c".repeat(64) },
        ],
        config: [
          {
            key: "token",
            secret: true,
            generated,
            targets: [
              ...(owner !== "integration" ? [{ component: "service:server", key: "TOKEN" }] : []),
              ...(owner !== "service" ? [{ component: "integration:demo", key: "token" }] : []),
            ],
          },
        ],
      });
      mocks.record.mockReturnValue({ next: { state: "enabled", manifest: build(was, from) } });
      mocks.run.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          outcome: "resolved",
          sourceTrust: "community",
          installedVersion: "1.0.0",
          manifest: build(now, to),
        }),
      });
      await expect(previewHostExtension({ id })).rejects.toThrow(
        /introduce a new key.*read both keys in a transition release/,
      );
      expect(mocks.run, history).toHaveBeenCalledTimes(1);
      expect(mocks.repository).not.toHaveBeenCalled();
      expect(mocks.inspect).not.toHaveBeenCalled();
    },
  );

  it("uses a single fixed command by full container ID; only stdin carries settings", async () => {
    await expect(reconcile()).resolves.toEqual({ outcome: "reconciled" });
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(
      "docker",
      [
        "exec",
        "-i",
        "-e",
        expect.stringMatching(/^OPENMAPX_EXTENSION_DEADLINE_AT=\d+$/),
        api.containerId,
        "node",
        "--max-old-space-size=384",
        "--import",
        "tsx/esm",
        "/app/apps/api/dist/extension-host.js",
      ],
      expect.objectContaining({
        extendEnv: false,
        env: { PATH: "safe" },
        input: JSON.stringify({ action: "reconcile", target }),
        stderr: "ignore",
        reject: false,
        timeout: 180000,
        maxBuffer: 4194304,
      }),
    );
    expect(mocks.list).toHaveBeenCalledWith("/installation/infra/docker");
    expect(mocks.docker).toHaveBeenCalledWith([
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      "api:local",
    ]);
    expect(mocks.docker).toHaveBeenCalledWith([
      "container",
      "inspect",
      "--format",
      "{{.State.Health.Status}}",
      api.containerId,
    ]);
    expect(mocks.audit).toHaveBeenCalledBefore(mocks.run);
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(token);
  });
  it.each([false, true])(
    "recomputes the reviewed digest from a local archive (changed %s)",
    async (changed) => {
      const resolved = {
        outcome: "resolved",
        sourceTrust: "community" as const,
        installedVersion: null,
        manifest: {
          ...preview.extension,
          platform: "1.0",
          integrations: [
            { id: "demo", artifact: "https://example.test/demo.tar.gz", sha256: "c".repeat(64) },
          ],
        },
      };
      mocks.inspect.mockResolvedValue({
        valid: true,
        integrationId: "demo",
        manifest: { backend: { entry: "index.js" } },
      });
      const shown = {
        ...preview,
        integrations: changed
          ? preview.integrations.map((entry) => ({ ...entry, sha256: "d".repeat(64) }))
          : preview.integrations,
      };
      shown.confirmation = services.extensionReviewFingerprint(resolved, shown);
      mocks.run
        .mockResolvedValueOnce({ stdout: JSON.stringify(resolved), exitCode: 0 })
        .mockResolvedValueOnce({
          stdout: JSON.stringify({ outcome: "preview", preview: shown }),
          exitCode: 0,
        });
      const result = previewHostExtension({ id });
      if (changed) await expect(result).rejects.toThrow("Review the extension again");
      else await expect(result).resolves.toEqual(shown);
      expect(mocks.inspect).toHaveBeenCalledOnce();
      expect(mocks.run.mock.calls.map((call) => JSON.parse(call[2].input).action)).toEqual([
        "resolve",
        "preview",
      ]);
      expect(mocks.audit).not.toHaveBeenCalled();
    },
  );
  it("counts a saved host setting in both the review and the update summary", async () => {
    const repo = "https://github.com/example/server.git";
    const manifest = {
      ...preview.extension,
      platform: "1.0",
      services: [{ repo, service: "server" }],
      config: [
        { key: "instanceId", targets: [{ component: "service:server", key: "INSTANCE_ID" }] },
      ],
    };
    const resolved = {
      outcome: "resolved",
      manifest,
      sourceTrust: "community" as const,
      installedVersion: "1.0.0",
    };
    const service = {
      id: "server",
      name: "Server",
      platform: "1.0",
      version: "2.0.0",
      quality: "community",
      container: {
        image: "registry.example.test/server",
        tag: "2",
        digest: `sha256:${"a".repeat(64)}`,
        memory: "256m",
        healthcheck: { type: "exec", command: ["true"] },
      },
      configSchema: {
        type: "object",
        properties: { INSTANCE_ID: { type: "string" } },
        required: ["INSTANCE_ID"],
      },
    };
    const repository = {
      url: repo,
      commit: "a".repeat(40),
      missingHostPaths: [],
      services: [{ path: "services/server", manifest: service }],
    };
    const { inspected, integrations, repositories } = services.checkedExtensionInspections(
      resolved,
      {
        identity: services.extensionReviewIdentity(resolved),
        repositories: [repository],
        integrations: [],
      },
    );
    const shown = {
      ...preview,
      ...services.extensionReviewComponents(inspected, integrations, repositories),
      settings: services.describeExtensionSettings(
        manifest,
        new Map([...inspected].map(([key, entry]) => [key, entry.manifest])),
        new Set(),
      ),
      changes: {
        grants: [],
        addedHostPorts: [],
        addedRequiredSettings: ["instanceId"],
        addedIntegrations: [],
        addedCode: { backend: false, web: false },
        trustChange: null,
        reviewRequired: true,
      },
    };
    shown.confirmation = services.extensionReviewFingerprint(resolved, shown);
    mocks.record.mockReturnValue({ next: { manifest } });
    mocks.values.mockReturnValue([{ key: "instanceId", value: "smoke.example.org" }]);
    mocks.repository.mockResolvedValue({ valid: true, ...repository });
    mocks.run
      .mockResolvedValueOnce({ stdout: JSON.stringify(resolved), exitCode: 0 })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ outcome: "preview", preview: shown }),
        exitCode: 0,
      });
    const result = await previewHostExtension({ id });
    expect(result.settings).toMatchObject([{ required: true, hasValue: true }]);
    expect(result.changes?.addedRequiredSettings).toEqual([]);
    expect(result.confirmation).toBe(shown.confirmation);
  });
  it.each(["_release", "release-1"])(
    "applies the execution ref validator before cloning %s",
    async (ref) => {
      const repo = "https://github.com/example/demo.git";
      const manifest = {
        ...preview.extension,
        platform: "1.0",
        services: [{ repo, service: "demo", ref }],
      };
      mocks.run.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          outcome: "resolved",
          manifest,
          installedVersion: null,
          sourceTrust: "community",
        }),
      });
      mocks.repository.mockResolvedValueOnce({ valid: false, problems: [] });
      const admitted = ref !== "_release";
      await expect(previewHostExtension({ id })).rejects.toThrow();
      expect(mocks.repository).toHaveBeenCalledTimes(admitted ? 1 : 0);
      expect(mocks.run).toHaveBeenCalledOnce();
    },
  );

  it("names every problem the host found in a component", async () => {
    const repo = "https://github.com/example/demo.git";
    const manifest = {
      ...preview.extension,
      platform: "1.0",
      services: [{ repo, service: "demo" }],
      integrations: [
        { id: "layer", artifact: "https://example.test/layer.tar.gz", sha256: "c".repeat(64) },
      ],
    };
    mocks.run.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        outcome: "resolved",
        manifest,
        installedVersion: null,
        sourceTrust: "community",
      }),
    });
    const refusal = async () => {
      const error = await previewHostExtension({ id }).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(HostExtensionError);
      return (error as Error).message;
    };
    const problems = [
      'service.json: Service "demo" must pin its container image by sha256 digest',
      'Service id "demo" is already used by another service',
    ];
    mocks.repository.mockResolvedValueOnce({ valid: false, url: repo, problems });
    expect(await refusal()).toBe(
      `This extension cannot be installed here. Repository ${repo}: ${problems.join("; ")}. Nothing was changed.`,
    );
    const repository = { valid: true, url: repo, problems: [], services: [] };
    mocks.repository.mockResolvedValue(repository);
    mocks.repository.mockResolvedValueOnce({ ...repository, url: `${repo}/canonical` });
    expect(await refusal()).toContain(`Its address must be ${repo}/canonical`);
    mocks.inspect.mockResolvedValueOnce({
      valid: false,
      integrationId: null,
      problems: ["The archive does not have the expected SHA-256"],
      manifest: null,
    });
    expect(await refusal()).toBe(
      'This extension cannot be installed here. Integration "layer": The archive does not have the expected SHA-256. Nothing was changed.',
    );
    mocks.inspect.mockResolvedValueOnce({
      valid: true,
      integrationId: "other",
      problems: [],
      manifest: {},
    });
    expect(await refusal()).toContain('Integration "layer": The archive installs "other"');
  });

  it("fits 256 integrations and keeps only target fields and constraints for defaults", async () => {
    const integrations = Array.from({ length: 256 }, (_, i) => ({
      id: `demo-${i}`,
      artifact: `https://example.test/${i}.tar.gz`,
      sha256: "c".repeat(64),
    }));
    const config = [
      {
        key: "region",
        default: "eu",
        targets: integrations
          .slice(0, 16)
          .map(({ id }) => ({ component: `integration:${id}`, key: "region" })),
      },
      { key: "auth", secret: true, targets: [{ component: "integration:demo-16", key: "token" }] },
    ];
    const manifest = { ...preview.extension, platform: "1.0", integrations, config };
    mocks.run
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          outcome: "resolved",
          manifest,
          installedVersion: null,
          sourceTrust: "community",
        }),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ outcome: "refused", reason: "review" }),
      });
    const region = {
      type: "string",
      enum: ["eu", ...Array.from({ length: 14 }, (_, i) => String(i).padStart(8192, "x"))],
    };
    const token = {
      type: "string",
      "x-openmapx-secret": true,
      description: "Not needed for review",
    };
    const large = { properties: { region, token } };
    expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThan(
      services.MAX_INTEGRATION_MANIFEST_BYTES,
    );
    for (const [index, entry] of integrations.entries()) {
      mocks.inspect.mockResolvedValueOnce({
        valid: true,
        integrationId: entry.id,
        manifest: { configSchema: index < 32 ? large : { properties: { token } } },
      });
    }
    await expect(previewHostExtension({ id })).rejects.toThrow("The host refused");
    expect(mocks.inspect).toHaveBeenCalledTimes(256);
    const input = mocks.run.mock.calls[1]?.[2].input;
    expect(Buffer.byteLength(input)).toBeGreaterThan(1024 * 1024);
    expect(Buffer.byteLength(input)).toBeLessThan(HOST_EXTENSION_REQUEST_BYTES);
    const observations = JSON.parse(input).inspections.integrations;
    expect(observations[0].configSchema).toEqual({ properties: { region } });
    expect(observations[16].configSchema).toEqual({
      properties: { token: { type: "string", "x-openmapx-secret": true } },
    });
    expect(observations[17]).not.toHaveProperty("configSchema");
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "cleans local staging on %s during inspection",
    async (signal) => {
      const before = process.listeners(signal);
      const manifest = {
        ...preview.extension,
        platform: "1.0",
        services: [{ repo: "https://github.com/example/demo.git", service: "demo" }],
      };
      mocks.run.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          outcome: "resolved",
          manifest,
          installedVersion: null,
          sourceTrust: "community",
        }),
      });
      const interrupt = () =>
        process
          .listeners(signal)
          .find((handler) => !before.includes(handler))
          ?.call(process, signal);
      const leftover = "f".repeat(64);
      mocks.run.mockImplementation(async (_file, args, options) => {
        if (args[1] === "inspect") return { stdout: api.imageId };
        if (args[1] === "create") {
          interrupt();
          options.cancelSignal.throwIfAborted();
        }
        return { stdout: args[1] === "ls" ? leftover : "" };
      });
      let directory = "";
      mocks.repository.mockImplementationOnce(async (_op, abort, scratch, probe) => {
        directory = scratch;
        writeFileSync(join(scratch, "partial"), "unfinished checkout");
        if (signal === "SIGINT") interrupt();
        else await probe("/srv/example", abort);
        abort.throwIfAborted();
      });
      await expect(previewHostExtension({ id })).rejects.toThrow();
      expect(directory).not.toBe("");
      expect(mocks.repository.mock.calls[0]?.[1].aborted).toBe(true);
      expect(existsSync(directory)).toBe(false);
      expect(process.listeners(signal)).toEqual(before);
      if (signal === "SIGTERM") {
        expect(mocks.run.mock.calls.map((call) => call[1])).toContainEqual([
          "container",
          "rm",
          "-f",
          leftover,
        ]);
      }
    },
  );

  it("allows a checked development image and sends a reconcile request", async () => {
    mocks.pin.mockReturnValue({ imageReference: null });
    await expect(reconcile()).resolves.toEqual({ outcome: "reconciled" });
    expect(JSON.parse(mocks.run.mock.calls[0]?.[2].input)).toEqual({ action: "reconcile", target });
  });
  it.each([
    ["open update", () => mocks.open.mockReturnValue({})],
    [
      "unreadable state",
      () =>
        mocks.open.mockImplementation(() => {
          throw Error(token);
        }),
    ],
    ["no generation", () => mocks.current.mockReturnValue(null)],
    ["stale generation", () => mocks.current.mockReturnValueOnce("different")],
    ["no API", () => mocks.list.mockResolvedValue([])],
    ["two APIs", () => mocks.list.mockResolvedValue([api, api])],
    ["foreign project", () => mocks.list.mockRejectedValue(Error(token))],
    ["ambiguous id", () => mocks.list.mockResolvedValue([{ ...api, containerId: "a" }])],
    ["wrong release", () => mocks.pin.mockReturnValue({ imageReference: "elsewhere" })],
    [
      "wrong image",
      () => mocks.list.mockResolvedValue([{ ...api, imageId: `sha256:${"f".repeat(64)}` }]),
    ],
    [
      "unhealthy",
      () => mocks.docker.mockResolvedValueOnce(api.imageId).mockResolvedValueOnce("starting"),
    ],
    ["open during checks", () => mocks.open.mockReturnValueOnce(null).mockReturnValue({})],
    [
      "audit failure",
      () =>
        mocks.audit.mockImplementation(() => {
          throw Error(token);
        }),
    ],
  ] as const)("sends nothing with %s", async (_, arrange) => {
    arrange();
    const result = await reconcile().catch((err: unknown) => err);
    expect(result).toBeInstanceOf(HostExtensionError);
    expect(String(result)).not.toContain(token);
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it("requires a complete and bounded request before Docker", async () => {
    for (const invalid of [
      { ...target, transactionId: "" },
      { ...target, deltas: [{ key: "token", value: "x".repeat(8193) }] },
    ]) {
      await expect(
        sendHostExtension({ action: "reconcile", target: invalid }),
      ).rejects.toBeInstanceOf(HostExtensionError);
    }
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it.each([
    `${accepted}\n${accepted}`,
    token,
    JSON.stringify({ outcome: "queued", jobId: token }),
    JSON.stringify({ outcome: "refused", reason: "invalid", message: token }),
    JSON.stringify({ outcome: "preview", preview }),
    " ".repeat(4_194_304) + accepted,
  ])(
    "treats a malformed or mismatched response as ambiguous without retrying ($#)",
    async (stdout) => {
      mocks.run.mockResolvedValue({ exitCode: 0, stdout });
      const result = await reconcile().catch((err: unknown) => err);
      expect(result).toBeInstanceOf(HostExtensionError);
      expect(String(result)).toMatch(/Recover/);
      expect(String(result)).not.toContain(token);
      expect(mocks.run).toHaveBeenCalledTimes(1);
    },
  );
  it("does not mistake reconciliation for a review", async () => {
    await expect(previewHostExtension({ id })).rejects.toBeInstanceOf(HostExtensionError);
  });
  it("deducts a shutdown margin from a shorter inherited deadline", async () => {
    const start = Date.now();
    await withLocalDeadline(30_000, () => reconcile());
    const deadline = Number(mocks.run.mock.calls[0]?.[1][3].split("=")[1]);
    expect(deadline).toBeGreaterThanOrEqual(start + 24_900);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 25_100);
  });
  it("does not submit or start a host audit when no execution time remains", async () => {
    await expect(withLocalDeadline(4_000, () => reconcile())).rejects.toThrow(/Nothing was sent/);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it.each(["SIGINT", "SIGTERM"] as const)(
    "records an interrupted %s request as unconfirmed and removes both hooks",
    async (signal) => {
      const before = process.listeners(signal);
      const counts = () => ["SIGINT", "SIGTERM"].map((sig) => process.listenerCount(sig));
      const originalCounts = counts();
      let aborted = false;
      let stillHandling = false;
      mocks.run.mockImplementationOnce(async (_cmd, _args, options) => {
        // Invoke only the command's own hook. Never signal the test process.
        const interrupt = process.listeners(signal).find((handler) => !before.includes(handler));
        // signal-exit, used by execa, checks the remaining listeners here.
        // If only its own listener remains, it re-raises the signal.
        if (interrupt)
          process
            .rawListeners(signal)
            .find(
              (handler) =>
                handler === interrupt || ("listener" in handler && handler.listener === interrupt),
            )
            ?.call(process, signal);
        stillHandling = !!interrupt && process.listeners(signal).includes(interrupt);
        aborted = options.cancelSignal?.aborted === true;
        return { exitCode: 0, stdout: accepted };
      });
      await expect(reconcile()).rejects.toThrow(/Recover/);
      expect(aborted).toBe(true);
      expect(stillHandling).toBe(true);
      expect(counts()).toEqual(originalCounts);
      expect(mocks.run).toHaveBeenCalledTimes(1);
      expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), {
        action: "extension.reconcile",
        phase: "unconfirmed",
      });
    },
  );
  it("names the catalog field when the downloaded manifest fails verification", async () => {
    mocks.run.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ outcome: "refused", reason: "manifest-digest" }),
    });
    await expect(previewHostExtension({ id })).rejects.toThrow(/extension.json.*manifestSha256/);
    expect(mocks.run).toHaveBeenCalledOnce();
  });
  it.each(["catalog-version", "manifest-digest"])(
    "says who has to act when refreshing the catalog does not resolve %s",
    async (reason) => {
      mocks.run.mockResolvedValue({
        exitCode: 0,
        stdout: JSON.stringify({ outcome: "refused", reason }),
      });
      await expect(previewHostExtension({ id })).rejects.toThrow(
        /Refresh catalogue.*Admin → Extensions.*catalog's maintainer/s,
      );
    },
  );
  it("explains refusals using local messages", async () => {
    mocks.run.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ outcome: "refused", reason: "revoked" }),
    });
    await expect(reconcile()).rejects.toMatchObject({
      message: expect.stringMatching(/advisory|withdrawn/),
      reason: "revoked",
    });
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), {
      action: "extension.reconcile",
      phase: "refused",
      reason: "revoked",
    });
  });
  it("never relays a command error or reports success on process failure", async () => {
    mocks.run
      .mockRejectedValueOnce(Error(token))
      .mockResolvedValueOnce({ exitCode: 1, stdout: accepted });
    for (let i = 0; i < 2; i++) {
      const err = await reconcile().catch((e: unknown) => e);
      expect(String(err)).toMatch(/Recover/);
      expect(String(err)).not.toContain(token);
    }
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), {
      action: "extension.reconcile",
      phase: "unconfirmed",
    });
  });
});

it("restores only recorded extensions through the healthy installed API and keeps deltas off argv and audit", async () => {
  const infra = "/installation/infra/docker";
  mocks.records.mockReturnValueOnce([]);
  await reconcileRestoredExtensions(infra);
  expect(mocks.list).not.toHaveBeenCalled();
  const transactionId = `txn1_${"d".repeat(24)}`;
  const sealed = { ciphertext: token, iv: "iv", tag: "tag", keyVersion: 1 };
  const deltas = [{ key: "mixed", sealed }];
  const service = { component: "service:maps", key: "PASSWORD" };
  mocks.records.mockReturnValue([
    {
      manifest: {
        id,
        config: [
          { key: "private", secret: true, targets: [service] },
          {
            key: "mixed",
            secret: true,
            targets: [
              { ...service, key: "MIXED" },
              { component: "integration:maps", key: "token" },
            ],
          },
        ],
      },
      transactionId,
    },
  ]);
  mocks.values.mockReturnValue([
    ...deltas,
    { key: "private", sealed: { ...sealed, ciphertext: "host-only" } },
  ]);
  mocks.run.mockResolvedValue({ stdout: JSON.stringify({ outcome: "reconciled" }), exitCode: 0 });
  await reconcileRestoredExtensions(infra);
  expect(mocks.run).toHaveBeenCalledOnce();
  const [, argv, options] = mocks.run.mock.calls[0] ?? [];
  expect(JSON.parse(options.input)).toEqual({
    action: "reconcile",
    target: { id, transactionId, deltas },
  });
  expect(JSON.stringify([argv, mocks.audit.mock.calls])).not.toContain(token);
  mocks.run.mockResolvedValue({
    stdout: JSON.stringify({ outcome: "refused", reason: "inventory-repair" }),
    exitCode: 0,
  });
  await expect(reconcileRestoredExtensions(infra)).rejects.toThrow(
    /Repair the missing extension inventory/,
  );
});
