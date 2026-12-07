import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { knownSettlement } from "../build-artifacts/lease-store";
import { canonicalJson } from "./canonical-json";
import type { ExecutionRef } from "./execution-ref";
import {
  negotiateHelperInterface,
  parseHelperInterfaceVersions,
  releaseHelperContainerName,
  releaseHelperDeadlines,
  releaseHelperRunArgs,
  releaseLeaseSettlement,
} from "./release-helper-launch";
import {
  CONFIGURATION_MAINTENANCE_BUDGET_MS,
  RELEASE_HELPER_ADOPT_MS,
  RELEASE_MAINTENANCE_BUDGET_MS,
  RELEASE_OUTCOMES,
} from "./release-helper-records";

const A = "0b6c3a7e-4f2d-4c1b-9a8e-5d7f6e3c2b1a";
const U = "6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
const image = `sha256:${"c".repeat(64)}`;
const attemptFile = "/srv/openmapx/infra/docker/state/ops-agent/release-updates/U/attempt-1.json";
const facts = {
  user: "1000:1000",
  groups: ["999"],
  dockerSocketSource: "/var/run/docker.sock",
  rootMounts: [
    {
      source: "/srv/openmapx/infra/docker",
      target: "/srv/openmapx/infra/docker",
      readOnly: true,
    },
    {
      source: "/srv/openmapx/infra/docker/state",
      target: "/srv/openmapx/infra/docker/state",
      readOnly: false,
    },
  ],
};
const input = { rootDir: "/srv/openmapx", attemptId: A, attemptFile, helperImageId: image };
const h = 3_600_000;
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");
const child: ExecutionRef = {
  executor: "host-cli",
  principal: "host-cli",
  executionId: randomUUID(),
  operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
  operationFingerprint: "a".repeat(64),
  fingerprint: "b".repeat(64),
  deadlineAt: 24 * h,
};

describe("the release-helper launch, version 1", () => {
  it("builds exactly the version-1 docker run arguments", () => {
    expect(releaseHelperRunArgs(facts, input)).toEqual([
      "run",
      "--detach",
      "--pull=never",
      "--name",
      `openmapx-release-helper-${A}`,
      "--label",
      `openmapx.release-helper=${A}`,
      "--user",
      "1000:1000",
      "--group-add",
      "999",
      "--network",
      "none",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=64m",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      "512m",
      "--pids-limit",
      "256",
      "--mount",
      "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock",
      "--mount",
      "type=bind,source=/srv/openmapx/infra/docker,target=/srv/openmapx/infra/docker,readonly",
      "--mount",
      "type=bind,source=/srv/openmapx/infra/docker/state,target=/srv/openmapx/infra/docker/state",
      "--env",
      "OPENMAPX_ROOT_DIR=/srv/openmapx",
      "--env",
      `OPENMAPX_RELEASE_HELPER_ATTEMPT=${attemptFile}`,
      "--workdir",
      "/app/apps/ops-agent",
      "--entrypoint",
      "/sbin/tini",
      image,
      "--",
      "node",
      "dist/release-helper.mjs",
    ]);
    // An installed release launches every later candidate's helper with these arguments.
    expect(releaseHelperContainerName(A)).toBe(`openmapx-release-helper-${A}`);
  });

  it("passes no other environment variable and no restart policy", () => {
    const args = releaseHelperRunArgs(facts, input);
    expect(args.filter((_, i) => args[i - 1] === "--env").map((arg) => arg.split("=")[0])).toEqual([
      "OPENMAPX_ROOT_DIR",
      "OPENMAPX_RELEASE_HELPER_ATTEMPT",
    ]);
    expect(args).not.toContain("--restart");
    expect(args).not.toContain("--rm");
  });

  it("refuses a mount outside the instance, an attempt file outside the state and a pulled image", () => {
    expect(() =>
      releaseHelperRunArgs(
        { ...facts, rootMounts: [{ source: "/etc", target: "/etc", readOnly: true }] },
        input,
      ),
    ).toThrow("Release helper launch rejected");
    expect(() =>
      releaseHelperRunArgs(facts, { ...input, attemptFile: "/srv/openmapx/attempt.json" }),
    ).toThrow("Release helper launch rejected");
    expect(() =>
      releaseHelperRunArgs(facts, {
        ...input,
        attemptFile: "/srv/openmapx/infra/docker/state/../.env",
      }),
    ).toThrow("Release helper launch rejected");
    expect(() =>
      releaseHelperRunArgs(facts, { ...input, helperImageId: "openmapx/ops-agent:latest" }),
    ).toThrow("Release helper launch rejected");
  });

  it("negotiates the highest common interface version over the exact label grammar", () => {
    expect(parseHelperInterfaceVersions("1,2")).toEqual([1, 2]);
    expect(parseHelperInterfaceVersions(" 1")).toEqual([]);
    expect(parseHelperInterfaceVersions("1, 2")).toEqual([]);
    expect(parseHelperInterfaceVersions("one")).toEqual([]);
    expect(parseHelperInterfaceVersions("0")).toEqual([]);
    expect(parseHelperInterfaceVersions("10000")).toEqual([]);
    expect(parseHelperInterfaceVersions(undefined)).toEqual([]);
    expect(parseHelperInterfaceVersions(null)).toEqual([]);
    expect(negotiateHelperInterface([1, 2], [1])).toBe(1);
    expect(negotiateHelperInterface([1, 2, 3], [3, 2])).toBe(3);
    expect(negotiateHelperInterface([2], [1])).toBeNull();
    expect(negotiateHelperInterface([1])).toBe(1);
  });

  it("derives the child deadlines from the 26-hour root", () => {
    expect(RELEASE_MAINTENANCE_BUDGET_MS).toBe(26 * h);
    expect(CONFIGURATION_MAINTENANCE_BUDGET_MS).toBe(h);
    expect(RELEASE_HELPER_ADOPT_MS).toBe(600_000);
    expect(releaseHelperDeadlines(5 * 60_000, 26 * h)).toEqual({
      childDeadlineAt: 24 * h + 5 * 60_000,
      stopAt: 25 * h + 5 * 60_000,
    });
    expect(releaseHelperDeadlines(3 * h, 26 * h)).toEqual({
      childDeadlineAt: 25 * h,
      stopAt: 26 * h,
    });
    expect(releaseHelperDeadlines(25 * h - 9 * 60_000, 26 * h)).toBeNull();
    expect(releaseHelperDeadlines(25 * h + 5 * 60_000, 26 * h)).toBeNull();
    // The deadline rule of the release-helper interface.
  });

  it("settles every outcome known, with the outcome in the receipt", () => {
    for (const outcome of RELEASE_OUTCOMES) {
      const settlement = releaseLeaseSettlement(child, { updateId: U, attemptId: A, outcome });
      expect(knownSettlement(settlement)).toBe(true);
      expect(settlement.identity).toEqual(child);
      expect(settlement.publication).toBe("committed");
      expect(settlement.terminalReceiptDigest).toBe(
        sha256Hex(canonicalJson({ kind: "release-attempt", updateId: U, attemptId: A, outcome })),
      );
    }
    const outcomeOf = (outcome: (typeof RELEASE_OUTCOMES)[number]) =>
      releaseLeaseSettlement(child, { updateId: U, attemptId: A, outcome }).outcome;
    expect(RELEASE_OUTCOMES.map(outcomeOf)).toEqual([
      "committed",
      "contained",
      "contained",
      "committed",
      "committed",
      "committed",
    ]);
  });
});
