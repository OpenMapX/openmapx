import { writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../__fixtures__/release-provenance";
import {
  parseReleaseManifest,
  RELEASE_STATE_EPOCH,
  ReleaseChannelDisabledError,
  ReleaseStateEpochError,
  releaseManifestDigest,
  STABLE_RELEASE_UNPUBLISHED_MESSAGE,
  StableReleaseUnpublishedError,
} from "../release-manifest";
import { type ReleaseResolutionDocker, resolveReleaseManifest } from "../release-resolution";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const manifestObject = (prefix = "ghcr.io/openmapx", extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  release: "v1.2.0",
  images: {
    api: `${prefix}/api@${digest("a")}`,
    web: `${prefix}/web@${digest("b")}`,
    "data-manager": `${prefix}/data-manager@${digest("c")}`,
    cli: `${prefix}/cli@${digest("d")}`,
    "transitous-runner": `${prefix}/transitous-runner@${digest("e")}`,
  },
  ...releaseProvenance(),
  product: {
    migrationLockSha256: "f".repeat(64),
    migrationCount: 2,
    upgradeOrigins: [],
    upgradeHistory: [],
    version: "1.2.0",
  },
  ...extra,
});

/** A registry and daemon that serve one manifest image whose registry digest is `1…`. */
function registry(manifest: unknown, ociDigest = digest("1")) {
  const calls: string[][] = [];
  const docker: ReleaseResolutionDocker = vi.fn(async (args: readonly string[]) => {
    calls.push([...args]);
    if (args[0] === "image" && args[1] === "pull")
      return { stdout: `Digest: ${ociDigest}\n`, stderr: "" };
    if (args[0] === "image") return { stdout: `${digest("2")}\n`, stderr: "" };
    if (args[0] === "create") return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
    if (args[0] === "cp") {
      writeFileSync(String(args[2]), JSON.stringify(manifest), { mode: 0o600 });
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "rm") return { stdout: "", stderr: "" };
    throw Error(`Unexpected Docker command: ${JSON.stringify(args)}`);
  });
  return { docker, calls };
}

describe("release resolution", () => {
  it("rejects a manifest without a dedicated CLI image", async () => {
    const manifest = manifestObject();
    const { cli, ...images } = manifest.images;
    const { docker } = registry({
      ...manifest,
      images: { ...images, "ops-agent": cli.replace("/cli@", "/ops-agent@") },
    });
    await expect(resolveReleaseManifest("stable", { docker })).rejects.toThrow(
      "Release lockfile images.cli",
    );
  });

  it("pulls the selector's manifest image, copies the manifest out of its frozen image id and returns both digests prefixed", async () => {
    const { docker, calls } = registry(manifestObject());
    const resolved = await resolveReleaseManifest("stable", { docker });
    const parsed = parseReleaseManifest(JSON.stringify(manifestObject()));
    expect(resolved).toEqual({
      manifest: parsed,
      manifestDigest: `sha256:${releaseManifestDigest(parsed)}`,
      ociDigest: digest("1"),
    });
    expect(calls).toEqual([
      ["image", "pull", "ghcr.io/openmapx/release-manifest:stable"],
      [
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        `ghcr.io/openmapx/release-manifest@${digest("1")}`,
      ],
      ["image", "inspect", digest("2")],
      ["create", "--pull=never", digest("2"), "true"],
      ["cp", `${"f".repeat(64)}:/release-manifest.json`, expect.any(String)],
      ["rm", "-f", "f".repeat(64)],
    ]);
  });

  it("selects by registry digest in the given repository and accepts that repository's image prefix", async () => {
    const { docker, calls } = registry(manifestObject("registry.example.org/fork"), digest("9"));
    const resolved = await resolveReleaseManifest(digest("9"), {
      repository: "registry.example.org/fork/release-manifest",
      docker,
    });
    expect(resolved.ociDigest).toBe(digest("9"));
    expect(resolved.manifest.images.api).toMatch(/^registry\.example\.org\/fork\/api@/);
    expect(calls[0]).toEqual([
      "image",
      "pull",
      `registry.example.org/fork/release-manifest@${digest("9")}`,
    ]);
  });

  it("refuses a manifest whose registry digest is not the selected one", async () => {
    const { docker } = registry(manifestObject(), digest("1"));
    await expect(resolveReleaseManifest(digest("9"), { docker })).rejects.toThrow(
      "Resolved manifest digest does not match selection",
    );
  });

  it("refuses a manifest of another version than the selected one", async () => {
    const { docker } = registry(manifestObject());
    await expect(resolveReleaseManifest("v1.3.0", { docker })).rejects.toThrow(
      "Resolved manifest version does not match selection",
    );
  });

  it("refuses a manifest of another state epoch", async () => {
    const { docker } = registry(manifestObject(undefined, { stateEpoch: RELEASE_STATE_EPOCH + 1 }));
    await expect(resolveReleaseManifest("stable", { docker })).rejects.toBeInstanceOf(
      ReleaseStateEpochError,
    );
  });

  it("refuses an oversized manifest and removes the container it created", async () => {
    const { docker, calls } = registry(
      manifestObject(undefined, {
        producer: { ...releaseProvenance().producer, repository: `${"x".repeat(32 * 1024)}/r` },
      }),
    );
    await expect(resolveReleaseManifest("stable", { docker })).rejects.toThrow();
    expect(calls.at(-1)).toEqual(["rm", "-f", "f".repeat(64)]);
  });

  it("says no stable release exists when the registry has no stable manifest", async () => {
    const docker: ReleaseResolutionDocker = vi.fn(async () => {
      throw Object.assign(new Error("docker pull failed"), {
        stderr:
          "Error response from daemon: manifest for ghcr.io/openmapx/release-manifest:stable not found: manifest unknown",
      });
    });
    const refused = await resolveReleaseManifest("stable", { docker }).catch((error) => error);
    expect(refused).toBeInstanceOf(StableReleaseUnpublishedError);
    expect(refused.errorClass).toBe("release_unpublished");
    expect(refused.message).toBe(STABLE_RELEASE_UNPUBLISHED_MESSAGE);
    expect(docker).toHaveBeenCalledTimes(1);
  });

  it("reads a missing manifest from the causes of the pull's error", async () => {
    const docker: ReleaseResolutionDocker = async () => {
      throw new Error("Contained process failed", {
        cause: Object.assign(new Error("exit 1"), { stderr: "manifest unknown" }),
      });
    };
    await expect(resolveReleaseManifest("stable", { docker })).rejects.toBeInstanceOf(
      StableReleaseUnpublishedError,
    );
  });

  it("reports a failed pull for a missing manifest on another channel", async () => {
    const failure = Object.assign(new Error("Contained process failed"), {
      stderr: "Error response from daemon: manifest unknown",
    });
    const docker: ReleaseResolutionDocker = async () => {
      throw failure;
    };
    await expect(resolveReleaseManifest("main", { docker })).rejects.toMatchObject({
      name: "ImagePullError",
      message:
        "The image ghcr.io/openmapx/release-manifest:main could not be pulled: Error response from daemon: manifest unknown",
    });
  });

  it("refuses local and an unknown selector before calling Docker", async () => {
    const docker = vi.fn();
    await expect(resolveReleaseManifest("local", { docker })).rejects.toBeInstanceOf(
      ReleaseChannelDisabledError,
    );
    await expect(resolveReleaseManifest("latest", { docker })).rejects.toThrow(/Unsupported/);
    expect(docker).not.toHaveBeenCalled();
  });

  it("refuses an image id or container id Docker returns malformed", async () => {
    const { docker } = registry(manifestObject());
    const malformed: ReleaseResolutionDocker = async (args) =>
      args[0] === "image" && args[1] === "inspect"
        ? { stdout: "not-an-id", stderr: "" }
        : docker(args);
    await expect(resolveReleaseManifest("stable", { docker: malformed })).rejects.toThrow(
      "Docker returned an invalid release-manifest image id",
    );
  });
});
