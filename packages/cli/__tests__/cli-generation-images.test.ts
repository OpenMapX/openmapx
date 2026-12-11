import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localImageIds, pulledImageIds } from "../src/lib/docker";

const id = (digit: string) => `sha256:${digit.repeat(64)}`;
let images: Map<string, string>;
let pullable: Map<string, string>;
let infraDir: string;
const calls: string[][] = [];
const pullConfigs: Array<string | undefined> = [];
vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn(
    async (
      name: string,
      args: string[],
      options: { reject?: boolean; env?: NodeJS.ProcessEnv },
    ) => {
      if (name !== "docker") throw Error("Unexpected external process");
      calls.push(args);
      const reference = args.at(-1) ?? "";
      if (args[0] === "image" && args[1] === "inspect") {
        const found = images.get(reference);
        if (!found) {
          if (options.reject === false) return { stdout: "", stderr: "No such image", exitCode: 1 };
          throw Error("No such image");
        }
        return { stdout: found, exitCode: 0 };
      }
      if (args[0] === "image" && args[1] === "pull") {
        pullConfigs.push(options.env?.DOCKER_CONFIG);
        const pulled = pullable.get(reference);
        if (!pulled) return { stdout: "", stderr: "manifest unknown", exitCode: 1 };
        images.set(reference, pulled);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      throw Error(`Unexpected docker ${args.join(" ")}`);
    },
  ),
}));

beforeEach(() => {
  calls.length = 0;
  pullConfigs.length = 0;
  infraDir = mkdtempSync(join(tmpdir(), "openmapx-generation-images-"));
  // A render prepares the agent's state directory before any anonymous pull.
  mkdirSync(join(infraDir, "state", "ops-agent"), { recursive: true });
  images = new Map([["example/api:1", id("a")]]);
  pullable = new Map([
    ["example/data-manager:1", id("d")],
    ["community/demo:1", id("c")],
  ]);
  vi.stubEnv("DOCKER_CONFIG", "/operator/docker");
  vi.stubEnv("DOCKER_CONTEXT", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(infraDir, { recursive: true, force: true });
});

const references = {
  api: "example/api:1",
  "data-manager": "example/data-manager:1",
  "local-ai": "example/local-ai:dev",
};
const loaded = Object.keys(references).map(
  (serviceId) => ({ manifest: { id: serviceId } }) as services.LoadedService,
);

it("records only the images already on the host without pulling", async () => {
  expect(await localImageIds(references)).toEqual({ api: id("a") });
  expect(calls.some((args) => args.includes("pull"))).toBe(false);
});

it("pulls the images a starting generation lacks and records them; an unpullable one stays out", async () => {
  expect(await pulledImageIds(references, loaded, { infraDir })).toEqual({
    api: id("a"),
    "data-manager": id("d"),
  });
  expect(calls.filter((args) => args[1] === "pull")).toEqual([
    ["image", "pull", "example/data-manager:1"],
    ["image", "pull", "example/local-ai:dev"],
  ]);
  expect(pullConfigs).toEqual(["/operator/docker", "/operator/docker"]);
});

it("pulls a community service's image without the host's Docker configuration", async () => {
  const withCommunity = { ...references, demo: "community/demo:1" };
  const sources = [
    ...loaded,
    { manifest: { id: "demo" }, extension: { id: "demo" } } as services.LoadedService,
  ];
  expect(await pulledImageIds(withCommunity, sources, { infraDir })).toMatchObject({
    demo: id("c"),
  });
  const pulls = calls.filter((args) => args[1] === "pull").map((args) => args.at(-1));
  expect(pullConfigs[pulls.indexOf("community/demo:1")]).toBe(
    services.anonymousRegistryDirectory(infraDir),
  );
  expect(pullConfigs[pulls.indexOf("example/data-manager:1")]).toBe("/operator/docker");
});

it("names each image it could not pull in a warning, a community one by the rule and Docker's reason", async () => {
  pullable.delete("community/demo:1");
  const warnings: string[] = [];
  await pulledImageIds(
    { ...references, demo: "community/demo:1" },
    [...loaded, { manifest: { id: "demo" }, extension: { id: "demo" } } as services.LoadedService],
    { infraDir, warn: (message) => warnings.push(message) },
  );
  expect(warnings).toEqual([
    "The image example/local-ai:dev could not be pulled: manifest unknown",
    "The image community/demo:1 of demo could not be pulled without credentials. Community images must be publicly pullable. Docker reported: manifest unknown",
  ]);
});

it("pulls nothing when every image is present", async () => {
  pullable.clear();
  images.set("example/data-manager:1", id("d"));
  images.set("example/local-ai:dev", id("e"));
  expect(await pulledImageIds(references, loaded, { infraDir })).toEqual({
    api: id("a"),
    "data-manager": id("d"),
    "local-ai": id("e"),
  });
  expect(calls.some((args) => args.includes("pull"))).toBe(false);
});
