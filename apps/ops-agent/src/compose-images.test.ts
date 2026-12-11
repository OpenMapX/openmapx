import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { services } from "@openmapx/core/server";
import { expect, it } from "vitest";
import { composeImageNeeds, imageNeedForReference } from "./compose-images";

it("reads only service ids after up, skipping the values of its options", () => {
  const directory = mkdtempSync(join(tmpdir(), "omx-compose-images-"));
  try {
    const file = join(directory, "compose.yml");
    writeFileSync(
      file,
      "services:\n  motis:\n    image: example/motis:1\n  web:\n    image: example/web:1\n",
    );
    const needs = composeImageNeeds(
      [
        ...["compose", "-f", file, "up", "-d", "--no-deps", "--pull", "never", "-t", "10"],
        ...["--scale", "web=1", "--wait-timeout", "60", "--timeout=5", "motis"],
      ],
      [service("motis", "example/motis"), service("web", "example/web")],
    );
    expect(needs.map((need) => need.image)).toEqual(["example/motis:1"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const service = (id: string, image: string, extension?: string): services.LoadedService => ({
  manifest: { id, name: id, version: "1.0.0", quality: "built-in", container: { image, tag: "1" } },
  directory: "/unused",
  enabled: true,
  isBuiltIn: !extension,
  ...(extension ? { extension: { id: extension, approvedGrants: [] } } : {}),
});

it("keeps community and retired image references anonymous during release acquisition", () => {
  const loaded = [service("api", "registry.test/api"), service("demo", "example/demo", "demo")];
  expect(imageNeedForReference("registry.test/api:old", loaded)).toMatchObject({
    credentials: "host",
    serviceId: "api",
  });
  expect(
    imageNeedForReference(`docker.io/example/demo@sha256:${"a".repeat(64)}`, loaded),
  ).toMatchObject({ credentials: "anonymous", extensionId: "demo" });
  expect(imageNeedForReference("retired.example/demo:old", loaded)).toEqual({
    image: "retired.example/demo:old",
    credentials: "anonymous",
  });
  expect(imageNeedForReference(`sha256:${"a".repeat(64)}`, loaded)).toEqual({
    image: `sha256:${"a".repeat(64)}`,
    credentials: "host",
  });
  expect(
    imageNeedForReference("registry.test/api:old", [
      ...loaded,
      service("shared", "registry.test/api", "shared"),
    ]),
  ).toMatchObject({ credentials: "anonymous", extensionId: "shared" });
});
