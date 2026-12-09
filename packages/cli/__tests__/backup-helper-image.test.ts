import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runsInAgent } from "../src/lib/agent-integrations";
import {
  BACKUP_HELPER_IMAGE_PATTERN,
  type DockerRunner,
  resolveBackupHelperImage,
} from "../src/lib/backup-helper-image";

vi.mock("../src/lib/agent-integrations", () => ({ runsInAgent: vi.fn(() => false) }));

const REF = `ghcr.io/openmapx/ops-agent@sha256:${"a".repeat(64)}`;
const OWN = `sha256:${"b".repeat(64)}`;
const RECORDED = `sha256:${"c".repeat(64)}`;
const FORMAT = '{{.Image}} {{index .Config.Labels "com.docker.compose.service"}}';
const containerId = "13c34b8c0880f6d122cdc77dd7b7e0ba2a2999a68a1e9599feee938304796c96";
/** `/proc/self/mountinfo` inside a container Docker started. */
const mountinfo = [
  "1001 980 0:52 / / rw,relatime master:500 - overlay overlay rw",
  `1015 1001 254:1 /var/lib/docker/containers/${containerId}/resolv.conf /etc/resolv.conf rw,relatime - ext4 /dev/vda1 rw`,
  `1016 1001 254:1 /var/lib/docker/containers/${containerId}/hostname /etc/hostname rw,relatime - ext4 /dev/vda1 rw`,
  `1017 1001 254:1 /var/lib/docker/containers/${containerId}/hosts /etc/hosts rw,relatime - ext4 /dev/vda1 rw`,
  "",
].join("\n");

let root: string;
let infraDir: string;
let emptyInfraDir: string;
let calls: string[][];
let answers: Map<string, { exitCode: number; stdout: string }>;
const runner: DockerRunner = async (args) => {
  calls.push(args);
  // Docker answers an unknown container with exit 1, as `container inspect` does.
  return answers.get(JSON.stringify(args)) ?? { exitCode: 1, stdout: "" };
};
const answer = (args: string[], stdout: string) =>
  answers.set(JSON.stringify(args), { exitCode: 0, stdout });

function agentService(): coreServices.LoadedService {
  return {
    manifest: {
      id: "ops-agent",
      name: "ops-agent",
      version: "1.0.0",
      quality: "built-in",
      container: { image: "ghcr.io/openmapx/ops-agent", tag: "fixture" },
    },
    directory: "/trusted/services/ops-agent",
    isBuiltIn: true,
    enabled: false,
  };
}

async function recordGeneration(images: Record<string, string>) {
  await coreServices.commitConfigurationGeneration({
    infraDir,
    services: [agentService()],
    input: {
      domain: "maps.example.test",
      selectedRoots: ["ops-agent"],
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
    imageIds: async () => images,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-helper-image-"));
  infraDir = join(root, "infra/docker");
  emptyInfraDir = join(root, "empty/infra/docker");
  mkdirSync(infraDir, { recursive: true });
  mkdirSync(emptyInfraDir, { recursive: true });
  calls = [];
  answers = new Map();
  vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", undefined);
  vi.mocked(runsInAgent).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("prefers the launcher's digest-pinned image", async () => {
  vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", REF);
  await recordGeneration({ "ops-agent": RECORDED });
  await expect(resolveBackupHelperImage(infraDir, runner)).resolves.toBe(REF);
  expect(calls).toEqual([]);
});

it("refuses a tag reference", async () => {
  vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", "ghcr.io/openmapx/ops-agent:latest");
  await expect(resolveBackupHelperImage(emptyInfraDir, runner)).rejects.toThrow(
    "No pinned helper image is available",
  );
});

it("uses the agent's own image inside the agent", async () => {
  vi.mocked(runsInAgent).mockReturnValue(true);
  answer(["container", "inspect", "--format", "{{.Id}}", containerId], `${containerId}\n`);
  answer(["container", "inspect", "--format", FORMAT, containerId], `${OWN} ops-agent\n`);
  await expect(resolveBackupHelperImage(emptyInfraDir, runner, { mountinfo })).resolves.toBe(OWN);
});

it("passes over a container of another service and uses the recorded agent image", async () => {
  vi.mocked(runsInAgent).mockReturnValue(true);
  await recordGeneration({ "ops-agent": RECORDED });
  answer(["container", "inspect", "--format", "{{.Id}}", containerId], `${containerId}\n`);
  answer(["container", "inspect", "--format", FORMAT, containerId], `${OWN} api\n`);
  await expect(resolveBackupHelperImage(infraDir, runner, { mountinfo })).resolves.toBe(RECORDED);
});

it("passes over a container Docker does not confirm", async () => {
  vi.mocked(runsInAgent).mockReturnValue(true);
  await expect(resolveBackupHelperImage(emptyInfraDir, runner, { mountinfo })).rejects.toThrow(
    "No pinned helper image is available; render the stack first",
  );
  expect(calls).toEqual([["container", "inspect", "--format", "{{.Id}}", containerId]]);
});

it("uses the current generation's recorded agent image on a host without the launcher", async () => {
  await recordGeneration({ "ops-agent": RECORDED });
  await expect(resolveBackupHelperImage(infraDir, runner)).resolves.toBe(RECORDED);
  expect(calls).toEqual([]);
});

it("refuses when nothing names a pinned image", async () => {
  await expect(resolveBackupHelperImage(emptyInfraDir, runner)).rejects.toThrow(
    "No pinned helper image is available; render the stack first",
  );
  await recordGeneration({});
  await expect(resolveBackupHelperImage(infraDir, runner)).rejects.toThrow(
    "No pinned helper image is available; render the stack first",
  );
});

it("accepts image ids and digest references only", () => {
  expect(BACKUP_HELPER_IMAGE_PATTERN.test(OWN)).toBe(true);
  expect(BACKUP_HELPER_IMAGE_PATTERN.test(REF)).toBe(true);
  expect(BACKUP_HELPER_IMAGE_PATTERN.test(`node:24.22.2-alpine@sha256:${"d".repeat(64)}`)).toBe(
    true,
  );
  expect(BACKUP_HELPER_IMAGE_PATTERN.test("alpine")).toBe(false);
  expect(BACKUP_HELPER_IMAGE_PATTERN.test("alpine:3")).toBe(false);
  expect(BACKUP_HELPER_IMAGE_PATTERN.test(`${REF} --privileged`)).toBe(false);
});
