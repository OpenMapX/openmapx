import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installThroughAgentContainer,
  removeThroughAgentContainer,
} from "../src/lib/agent-integrations";

const m = vi.hoisted(() => ({
  upload: "",
  audit: vi.fn(),
  exec: vi.fn(),
  compose: vi.fn(),
  stack: vi.fn(),
  docker: vi.fn(),
  open: vi.fn(),
}));
vi.mock("../src/lib/paths", () => ({
  repoPaths: () => ({ infraDir: "/installation/infra/docker" }),
  resolveInvocationPath: (name: string) => name,
}));
vi.mock("../src/lib/control-audit", () => ({ appendControlAudit: m.audit }));
vi.mock("../src/lib/docker", () => ({ dockerCompose: m.compose }));
vi.mock("../src/release-helper/plan", () => ({ stackContainers: m.stack }));
vi.mock("../src/release-helper/render", () => ({ helperDocker: m.docker }));
vi.mock("execa", () => ({ execa: m.exec }));
vi.mock("@openmapx/core/server", async (original) => ({
  services: {
    ...(await original<typeof import("@openmapx/core/server")>()).services,
    integrationUploadsDirectory: () => m.upload,
    currentConfigurationGeneration: () => "generation",
    openReleaseUpdate: m.open,
    configurationGenerationComposeFile: () => import.meta.filename,
    configurationImageReference: (_file: string, service: string) => `${service}:local`,
    readServiceReleaseImageSelection: () => ({ imageReference: "ops-agent:local" }),
    composeEnvironment: () => ({ PATH: "safe" }),
  },
}));
const id = "c".repeat(64);
const image = `sha256:${"a".repeat(64)}`;
const target = { serviceId: "ops-agent", containerId: id, imageId: image };
const digest = "a".repeat(64);
const input = {
  source: "https://archives.example.org/trail.tar.gz",
  artifact: true,
  sha256: digest,
};
describe("standalone operator commands", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    m.stack.mockResolvedValue([target]);
    m.docker.mockResolvedValueOnce(image).mockResolvedValue("healthy");
    m.open.mockReturnValue(null);
    m.exec.mockResolvedValue({ stdout: "", exitCode: 0 });
    m.compose.mockResolvedValue({ stdout: "", exitCode: 0 });
  });
  afterEach(() => {
    if (m.upload) rmSync(m.upload, { force: true, recursive: true });
    m.upload = "";
  });
  it("stages only the reviewed bytes, passes their digest and cleans up", async () => {
    m.upload = mkdtempSync(join(tmpdir(), "openmapx-host-review-"));
    const source = join(m.upload, "local.tgz");
    writeFileSync(source, "reviewed");
    const sha256 = createHash("sha256").update("reviewed").digest("hex");
    const staged = join(m.upload, `${sha256}.tar.gz`);
    m.exec.mockImplementation(async () => {
      expect(readFileSync(staged, "utf8")).toBe("reviewed");
      return { stdout: "", exitCode: 0 };
    });
    await installThroughAgentContainer({ source, sha256, artifact: true });
    expect(m.exec.mock.calls[0]?.[1]).toEqual([
      "exec",
      id,
      "node",
      "dist/cli.mjs",
      "integrations",
      "install",
      "--upload",
      sha256,
    ]);
    expect(existsSync(staged)).toBe(false);
    writeFileSync(source, "different");
    await expect(installThroughAgentContainer({ source, sha256, artifact: true })).rejects.toThrow(
      /mismatch/,
    );
    expect(m.exec).toHaveBeenCalledTimes(1);
  });
  it("keeps an invalid locator out of the audit and docker argv", async () => {
    const source = "https://example.org/integration.tar.gz?token=sentinel";
    await expect(installThroughAgentContainer({ ...input, source })).rejects.toThrow(
      "Invalid extension locator",
    );
    expect(m.exec).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
  it("addresses only the verified agent and audits the digest without the source", async () => {
    await installThroughAgentContainer(input);
    expect(m.exec.mock.calls[0]?.[1]).toEqual([
      "exec",
      id,
      "node",
      "dist/cli.mjs",
      "integrations",
      "install",
      input.source,
      "--artifact",
      "--sha256",
      digest,
    ]);
    expect(m.audit.mock.calls.map(([, e]) => e)).toEqual(
      ["requested", "committed"].map((phase) => ({
        action: "integration.install",
        sha256: digest,
        phase,
      })),
    );
    expect(m.audit).toHaveBeenCalledBefore(m.exec);
    expect(m.compose).not.toHaveBeenCalled();
  });
  it("audits removal by id", async () => {
    await removeThroughAgentContainer("trail");
    expect(m.exec.mock.calls[0]?.[1]).toEqual([
      "exec",
      id,
      "node",
      "dist/cli.mjs",
      "integrations",
      "remove",
      "trail",
    ]);
    expect(m.audit).toHaveBeenLastCalledWith(expect.anything(), {
      action: "integration.remove",
      integrationId: "trail",
      phase: "committed",
    });
  });
  it.each([
    "missing",
    "duplicate",
    "foreign",
    "image drift",
    "open update",
    "stopped",
    "audit failure",
  ])("refuses before exec with %s", async (problem) => {
    if (problem === "missing") m.stack.mockResolvedValue([]);
    if (problem === "duplicate") m.stack.mockResolvedValue([target, target]);
    if (problem === "foreign") m.stack.mockRejectedValue(Error("foreign"));
    if (problem === "image drift") m.stack.mockResolvedValue([{ ...target, imageId: "other" }]);
    if (problem === "open update") m.open.mockReturnValue({});
    if (problem === "stopped") m.docker.mockResolvedValue("unhealthy");
    if (problem === "audit failure")
      m.audit.mockImplementation(() => {
        throw Error("audit");
      });
    await expect(installThroughAgentContainer(input)).rejects.toThrow();
    expect(m.exec).not.toHaveBeenCalled();
    expect(m.compose).not.toHaveBeenCalled();
  });
  it.each(["bad", ""])("refuses unpinned archives before staging or exec (%s)", async (sha256) => {
    for (const source of ["trail.tar.gz", input.source])
      await expect(
        installThroughAgentContainer({ source, artifact: true, sha256 }),
      ).rejects.toThrow(/--sha256/);
    expect(m.exec).not.toHaveBeenCalled();
  });
  it.each(["SIGINT", "SIGTERM"] as const)(
    "records interrupted %s requests as unconfirmed",
    async (signal) => {
      const before = process.listeners(signal);
      let interrupted = false;
      m.exec.mockImplementation(async (_cmd, _args, options) => {
        // Only run the CLI listener, without sending a signal to the Vitest worker.
        const handler = process.listeners(signal).find((listener) => !before.includes(listener));
        handler?.(signal);
        interrupted = options.cancelSignal?.aborted === true;
        return { stdout: "", exitCode: 0 };
      });
      await expect(installThroughAgentContainer(input)).rejects.toThrow(/not confirm/);
      expect(interrupted).toBe(true);
      expect(process.listeners(signal)).toEqual(before);
      expect(m.audit).toHaveBeenLastCalledWith(expect.anything(), {
        action: "integration.install",
        sha256: digest,
        phase: "unconfirmed",
      });
    },
  );

  it("reports a refused inspection without echoing diagnostics", async () => {
    m.exec.mockResolvedValue({ exitCode: 3, stdout: "sentinel", stderr: "sentinel" });
    await expect(installThroughAgentContainer(input)).rejects.toThrow(
      /^Nothing was installed\. Check the archive, its SHA-256 and the integration manifest\.$/,
    );
    expect(m.audit).toHaveBeenLastCalledWith(expect.anything(), {
      action: "integration.install",
      sha256: digest,
      phase: "refused",
    });
    expect(m.exec).toHaveBeenCalledTimes(1);
  });

  it("records an absent integration as unchanged", async () => {
    m.exec.mockResolvedValue({ exitCode: 4, stdout: "", stderr: "sentinel" });
    await removeThroughAgentContainer("trail");
    expect(m.audit).toHaveBeenLastCalledWith(expect.anything(), {
      action: "integration.remove",
      integrationId: "trail",
      phase: "unchanged",
    });
  });

  it("never tries to run an invalid removal ID", async () => {
    await expect(removeThroughAgentContainer("../other")).rejects.toThrow(/Invalid integration ID/);
    expect(m.audit).not.toHaveBeenCalled();
    expect(m.exec).not.toHaveBeenCalled();
  });

  it.each([1, 125, 137])("keeps an uncertain exit %i unconfirmed", async (exitCode) => {
    m.exec.mockResolvedValue({ exitCode, stdout: "sentinel", stderr: "sentinel" });
    await expect(installThroughAgentContainer(input)).rejects.toThrow(/not confirm/);
    expect(m.audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ phase: "unconfirmed" }),
    );
  });

  it("does not print an untrusted error or retry an uncertain exec", async () => {
    m.exec.mockRejectedValue(Error("sentinel"));
    await expect(installThroughAgentContainer(input)).rejects.toThrow(/not confirm/);
    expect(m.exec).toHaveBeenCalledTimes(1);
    expect(m.audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ phase: "unconfirmed" }),
    );
  });
});
