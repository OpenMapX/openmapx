import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dockerReleasePlatform,
  inspectReleaseImage,
  type ObservedImage,
  pullReleaseImageFor,
  releaseImageMismatch,
} from "../src/lib/release-image-platform";

vi.mock("execa", () => ({ execa: vi.fn() }));

const REFERENCE = `ghcr.io/openmapx/api@sha256:${"b".repeat(64)}`;
const ID = `sha256:${"1".repeat(64)}`;

/** Docker answers each command with `stdout`, or fails it. */
function docker(answer: (args: string[]) => string) {
  vi.mocked(execa).mockImplementation((async (_file: string, args: string[]) => ({
    stdout: answer(args),
  })) as unknown as typeof execa);
}

afterEach(() => {
  vi.mocked(execa).mockReset();
});

describe("the host's release platform", () => {
  it.each([
    ["linux/x86_64", "linux/amd64"],
    ["linux/aarch64", "linux/arm64"],
    ["linux/arm64", "linux/arm64"],
  ])("reads %s as %s", async (reported, platform) => {
    docker(() => `${reported}\n`);
    expect(await dockerReleasePlatform()).toBe(platform);
    expect(vi.mocked(execa).mock.calls[0]?.[1]).toEqual([
      "info",
      "--format",
      "{{.OSType}}/{{.Architecture}}",
    ]);
  });

  it("refuses a platform no release is built for", async () => {
    docker(() => "linux/s390x\n");
    await expect(dockerReleasePlatform()).rejects.toThrow();
  });
});

describe("a release image on the host", () => {
  it("is read from Docker's description, and absent when Docker has none", async () => {
    docker(() =>
      JSON.stringify({
        Id: ID,
        RepoDigests: [REFERENCE],
        Os: "linux",
        Architecture: "arm64",
        Variant: "v8",
        Config: { Labels: {} },
      }),
    );
    expect(await inspectReleaseImage(REFERENCE)).toEqual({
      id: ID,
      repoDigests: [REFERENCE],
      os: "linux",
      architecture: "arm64",
      variant: "v8",
    });
    expect(vi.mocked(execa).mock.calls[0]?.[1]).toEqual([
      "image",
      "inspect",
      "--format",
      "{{json .}}",
      REFERENCE,
    ]);
    // A loaded image has no repository digests and no variant.
    docker(() => JSON.stringify({ Id: ID, RepoDigests: null, Os: "linux", Architecture: "amd64" }));
    expect(await inspectReleaseImage(REFERENCE)).toMatchObject({ repoDigests: [], variant: null });
    vi.mocked(execa).mockRejectedValue(Error("No such image"));
    expect(await inspectReleaseImage(REFERENCE)).toBeNull();
  });

  const image = (overrides: Partial<ObservedImage> = {}): ObservedImage => ({
    id: ID,
    repoDigests: [REFERENCE],
    os: "linux",
    architecture: "amd64",
    variant: null,
    ...overrides,
  });

  it("is the release's only when built for the host's platform and pulled by the pinned reference", () => {
    expect(releaseImageMismatch(REFERENCE, image(), "linux/amd64")).toBeNull();
    expect(
      releaseImageMismatch(
        REFERENCE,
        image({ architecture: "arm64", variant: "v8" }),
        "linux/arm64",
      ),
    ).toBeNull();
    expect(releaseImageMismatch(REFERENCE, null, "linux/amd64")).toBe("it is not on the host");
    expect(releaseImageMismatch(REFERENCE, image({ architecture: "arm64" }), "linux/amd64")).toBe(
      "it was built for linux/arm64, not this host's linux/amd64",
    );
    expect(
      releaseImageMismatch(REFERENCE, image({ architecture: "arm", variant: "v7" }), "linux/arm64"),
    ).toBe("it was built for linux/arm/v7, not this host's linux/arm64");
    expect(releaseImageMismatch(REFERENCE, image({ variant: "v2" }), "linux/amd64")).toBe(
      "it was built for linux/amd64/v2, not this host's linux/amd64",
    );
    // Found by its digest, but pulled from another repository, or loaded.
    for (const repoDigests of [[`registry.example.test/other/api@sha256:${"b".repeat(64)}`], []])
      expect(releaseImageMismatch(REFERENCE, image({ repoDigests }), "linux/amd64")).toBe(
        "Docker did not record it as pulled by that reference",
      );
  });
});

describe("pulling a release image", () => {
  it("pulls it by its digest for the host's platform, even one the host has", async () => {
    vi.mocked(execa).mockResolvedValue({ exitCode: 0, stderr: "" } as never);
    const stop = new AbortController();
    await pullReleaseImageFor(REFERENCE, "linux/arm64", stop.signal);
    expect(vi.mocked(execa).mock.calls.map((call) => call[1])).toEqual([
      ["image", "pull", "--platform", "linux/arm64", REFERENCE],
    ]);
    // Bounded, and stopped by the apply's signal.
    const options = (vi.mocked(execa).mock.calls[0] as unknown[])[2] as {
      timeout?: number;
      cancelSignal?: AbortSignal;
    };
    expect(options.timeout).toBe(30 * 60_000);
    expect(options.cancelSignal?.aborted).toBe(false);
    stop.abort();
    expect(options.cancelSignal?.aborted).toBe(true);
  });

  it("names the registry's answer when the pull fails", async () => {
    vi.mocked(execa).mockResolvedValue({ exitCode: 1, stderr: "manifest unknown\n" } as never);
    await expect(
      pullReleaseImageFor(REFERENCE, "linux/amd64", new AbortController().signal),
    ).rejects.toThrow(`The image ${REFERENCE} could not be pulled: manifest unknown`);
  });
});
