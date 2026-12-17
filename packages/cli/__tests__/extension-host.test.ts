import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOST_EXTENSION_REQUEST_BYTES } from "@openmapx/core/api-contracts";
import { opsOperationSchema } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withLocalDeadline } from "../src/lib/execution-deadline";
import {
  changeHostExtension,
  HostExtensionError,
  installHostExtension,
  previewHostExtension,
  reconcileRestoredExtensions,
  updateHostExtension,
} from "../src/lib/extension-host";

const mocks = vi.hoisted(() => ({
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
vi.mock("../src/lib/agent-integrations", () => ({ runsInAgent: mocks.agent }));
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
const jobId = "28a72fd3-d742-499e-9478-dcc24cd390d5";
const accepted = JSON.stringify({ outcome: "queued", jobId });
const id = "example";
const token = "private-value";
const target = { id, confirmation: "a".repeat(64), settings: { token } };
const api = {
  serviceId: "api",
  containerId: "c".repeat(64),
  imageId: "sha256:" + "e".repeat(64),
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
  confirmation: target.confirmation,
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.current.mockReturnValue("applied");
  mocks.open.mockReturnValue(null);
  mocks.agent.mockReturnValue(false);
  mocks.pin.mockReturnValue({ imageReference: "api:local" });
  mocks.list.mockResolvedValue([api]);
  mocks.docker.mockImplementation(async (args: string[]) =>
    args[0] === "image" ? api.imageId : "healthy",
  );
  mocks.run.mockResolvedValue({ stdout: accepted, exitCode: 0 });
});
describe("operator admission through the installed API", () => {
  it("uses a single fixed command by full container ID; only stdin carries settings", async () => {
    await expect(installHostExtension(target)).resolves.toEqual({ jobId });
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
        input: JSON.stringify({ action: "install", target }),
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
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(target.confirmation);
    expect(JSON.stringify(mocks.audit.mock.calls)).toContain(jobId);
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
      mocks.repository.mockResolvedValueOnce({ valid: false });
      const admitted = opsOperationSchema.safeParse({
        kind: "serviceRepository.inspect",
        url: repo,
        serviceIds: ["demo"],
        ref,
      }).success;
      expect(admitted).toBe(ref !== "_release");
      await expect(previewHostExtension({ id })).rejects.toThrow();
      expect(mocks.repository).toHaveBeenCalledTimes(admitted ? 1 : 0);
      expect(mocks.run).toHaveBeenCalledOnce();
    },
  );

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

  it("allows a checked development image and sends an update", async () => {
    mocks.pin.mockReturnValue({ imageReference: null });
    await expect(updateHostExtension(target)).resolves.toEqual({ jobId });
    expect(JSON.parse(mocks.run.mock.calls[0]?.[2].input)).toEqual({ action: "update", target });
  });
  it.each([
    ["in the agent", () => mocks.agent.mockReturnValue(true)],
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
      () => mocks.list.mockResolvedValue([{ ...api, imageId: "sha256:" + "f".repeat(64) }]),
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
    const result = await installHostExtension(target).catch((err: unknown) => err);
    expect(result).toBeInstanceOf(HostExtensionError);
    expect(String(result)).not.toContain(token);
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it("requires a complete and bounded request before Docker", async () => {
    await expect(updateHostExtension({ ...target, confirmation: "" })).rejects.toBeInstanceOf(
      HostExtensionError,
    );
    await expect(
      updateHostExtension({
        ...target,
        settings: Object.fromEntries(
          Array.from({ length: HOST_EXTENSION_REQUEST_BYTES / 16_384 }, (_, i) => [
            String(i),
            "x".repeat(16_384),
          ]),
        ),
      }),
    ).rejects.toBeInstanceOf(HostExtensionError);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it.each([
    accepted + "\n" + accepted,
    token,
    JSON.stringify({ outcome: "queued", jobId: token }),
    JSON.stringify({ outcome: "refused", reason: "invalid", message: token }),
    JSON.stringify({ outcome: "preview", preview }),
    " ".repeat(4_194_304) + accepted,
  ])(
    "treats a malformed or mismatched response as ambiguous without retrying ($#)",
    async (stdout) => {
      mocks.run.mockResolvedValue({ exitCode: 0, stdout });
      const result = await installHostExtension(target).catch((err: unknown) => err);
      expect(result).toBeInstanceOf(HostExtensionError);
      expect(String(result)).toMatch(/Activity/);
      expect(String(result)).not.toContain(token);
      expect(mocks.run).toHaveBeenCalledTimes(1);
    },
  );
  it("does not mistake a queue acceptance for a review", async () => {
    await expect(previewHostExtension({ id })).rejects.toBeInstanceOf(HostExtensionError);
  });
  it("deducts a shutdown margin from a shorter inherited deadline", async () => {
    const start = Date.now();
    await withLocalDeadline(30_000, () => installHostExtension(target));
    const deadline = Number(mocks.run.mock.calls[0]?.[1][3].split("=")[1]);
    expect(deadline).toBeGreaterThanOrEqual(start + 24_900);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 25_100);
  });
  it("does not submit or start a host audit when no execution time remains", async () => {
    await expect(withLocalDeadline(4_000, () => installHostExtension(target))).rejects.toThrow(
      /Nothing was sent/,
    );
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
      await expect(installHostExtension(target)).rejects.toThrow(/Activity/);
      expect(aborted).toBe(true);
      expect(stillHandling).toBe(true);
      expect(counts()).toEqual(originalCounts);
      expect(mocks.run).toHaveBeenCalledTimes(1);
      expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), {
        action: "extension.install",
        phase: "unconfirmed",
      });
    },
  );
  it("distinguishes removing an installed extension from purging retained data", async () => {
    mocks.run.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ outcome: "refused", reason: "already-installed" }),
    });
    await expect(changeHostExtension({ action: "purge", target: { id } })).rejects.toThrow(
      /ext remove/,
    );
  });
  it("explains refusals using local messages", async () => {
    mocks.run.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ outcome: "refused", reason: "revoked" }),
    });
    await expect(updateHostExtension(target)).rejects.toThrow(/advisory|withdrawn/);
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), {
      action: "extension.update",
      phase: "refused",
      reason: "revoked",
    });
  });
  it("never relays a command error or reports success on process failure", async () => {
    mocks.run
      .mockRejectedValueOnce(Error(token))
      .mockResolvedValueOnce({ exitCode: 1, stdout: accepted });
    for (let i = 0; i < 2; i++) {
      const err = await installHostExtension(target).catch((e: unknown) => e);
      expect(String(err)).toMatch(/Activity/);
      expect(String(err)).not.toContain(token);
    }
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.any(String), {
      action: "extension.install",
      phase: "unconfirmed",
    });
  });
  it("preserves the job id if only the final audit write fails", async () => {
    mocks.audit
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw Error(token);
      });
    await expect(installHostExtension(target)).resolves.toEqual({ jobId });
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });
});

it("sends the explicit choice to the fixed executor without flags or URLs", async () => {
  const request = { action: "remove", target: { id, data: "keep" } } as const;
  await expect(changeHostExtension(request)).resolves.toEqual({ jobId });
  expect(JSON.parse(mocks.run.mock.calls[0]?.[2].input)).toEqual(request);
  expect(JSON.stringify(mocks.audit.mock.calls)).toContain("extension.remove");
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
