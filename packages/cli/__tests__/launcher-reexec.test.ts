import type { services } from "@openmapx/core/server";
import { describe, expect, it, vi } from "vitest";
import {
  LAUNCHER_INTERFACE_VERSIONS,
  type LauncherContext,
  launcherContext,
  launcherRunArgs,
  reexecInRelease,
  runningRelease,
} from "../src/lib/launcher-reexec";

const hex = (c: string) => c.repeat(64);
const IMG = `ghcr.io/openmapx/ops-agent@sha256:${hex("d")}`;

function ctx(overrides: Partial<LauncherContext> = {}): LauncherContext {
  return {
    version: 1,
    image: `ghcr.io/openmapx/ops-agent@sha256:${hex("a")}`,
    release: null,
    rootDir: "/srv/openmapx",
    cwd: "/srv/openmapx",
    user: "1000:1000",
    dockerGid: 999,
    tty: false,
    ...overrides,
  };
}

const host = { user: "1000:1000", dockerGid: 999, tty: false };

describe("the launcher's context", () => {
  it("supports interface version 1", () => {
    expect(LAUNCHER_INTERFACE_VERSIONS).toEqual([1]);
  });

  it("is null outside the launcher", () => {
    expect(launcherContext({}, host)).toBeNull();
  });

  it("reads the launcher's variables", () => {
    expect(
      launcherContext(
        {
          OPENMAPX_LAUNCHER_VERSION: "1",
          OPENMAPX_LAUNCHER_IMAGE: IMG,
          OPENMAPX_LAUNCHER_RELEASE: `sha256:${hex("e")}`,
          OPENMAPX_ROOT_DIR: "/srv/openmapx",
          INIT_CWD: "/home/op",
        },
        { ...host, tty: true },
      ),
    ).toEqual({
      version: 1,
      image: IMG,
      release: `sha256:${hex("e")}`,
      rootDir: "/srv/openmapx",
      cwd: "/home/op",
      user: "1000:1000",
      dockerGid: 999,
      tty: true,
    });
  });

  it("has no working directory when the launcher passed no INIT_CWD", () => {
    expect(
      launcherContext(
        {
          OPENMAPX_LAUNCHER_VERSION: "1",
          OPENMAPX_LAUNCHER_IMAGE: IMG,
          OPENMAPX_ROOT_DIR: "/srv/openmapx",
        },
        host,
      )?.cwd,
    ).toBeNull();
  });

  it("refuses a launcher version it does not support and names launcher install", () => {
    expect(() =>
      launcherContext(
        { OPENMAPX_LAUNCHER_VERSION: "2", OPENMAPX_LAUNCHER_IMAGE: IMG, OPENMAPX_ROOT_DIR: "/srv" },
        host,
      ),
    ).toThrow(/launcher install/);
  });

  it("refuses a launcher image without a digest", () => {
    expect(() =>
      launcherContext(
        {
          OPENMAPX_LAUNCHER_VERSION: "1",
          OPENMAPX_LAUNCHER_IMAGE: "ghcr.io/openmapx/ops-agent:main",
          OPENMAPX_ROOT_DIR: "/srv/openmapx",
        },
        host,
      ),
    ).toThrow(/OPENMAPX_LAUNCHER_IMAGE/);
  });
});

describe("the launcher's arguments", () => {
  it("rebuilds the launcher's arguments for another image and passes the release", () => {
    expect(
      launcherRunArgs(ctx({ cwd: "/home/op" }), {
        image: `ghcr.io/openmapx/ops-agent@sha256:${hex("d")}`,
        release: `sha256:${hex("e")}`,
        argv: ["update", "revert"],
      }),
    ).toEqual([
      "run",
      "--pull=never",
      "--rm",
      "-i",
      "--network",
      "host",
      "--user",
      "1000:1000",
      "--group-add",
      "999",
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      "-v",
      "/srv/openmapx:/srv/openmapx",
      "-v",
      "/home/op:/home/op",
      "-w",
      "/srv/openmapx",
      "-e",
      "OPENMAPX_ROOT_DIR=/srv/openmapx",
      "-e",
      "OPENMAPX_LAUNCHER_VERSION=1",
      "-e",
      `OPENMAPX_LAUNCHER_IMAGE=ghcr.io/openmapx/ops-agent@sha256:${hex("d")}`,
      "-e",
      "INIT_CWD=/home/op",
      "-e",
      `OPENMAPX_LAUNCHER_RELEASE=sha256:${hex("e")}`,
      "--entrypoint",
      "/sbin/tini",
      `ghcr.io/openmapx/ops-agent@sha256:${hex("d")}`,
      "--",
      "node",
      "/app/apps/ops-agent/dist/cli.mjs",
      "update",
      "revert",
    ]);
  });

  it.each([
    ["/"],
    ["/root"],
    ["/usr/local/bin"],
    ["/app/apps/ops-agent"],
    ["/etc/openmapx"],
    ["/var/run"],
  ])("neither mounts nor passes a working directory of %s", (cwd) => {
    const args = launcherRunArgs(ctx({ cwd }), { image: IMG, release: null, argv: ["check"] });
    expect(args.filter((_arg, index) => args[index - 1] === "-v")).toEqual([
      "/var/run/docker.sock:/var/run/docker.sock",
      "/srv/openmapx:/srv/openmapx",
    ]);
    expect(args[args.indexOf("-w") + 1]).toBe("/srv/openmapx");
    expect(args.some((arg) => arg.startsWith("INIT_CWD="))).toBe(false);
  });

  it("passes no working directory when the launcher passed none", () => {
    const args = launcherRunArgs(ctx({ cwd: null }), { image: IMG, release: null, argv: [] });
    expect(args.some((arg) => arg.startsWith("INIT_CWD="))).toBe(false);
    expect(args[args.indexOf("-w") + 1]).toBe("/srv/openmapx");
  });

  it("refuses / as the instance directory", () => {
    expect(() =>
      launcherRunArgs(ctx({ rootDir: "/", cwd: null }), { image: IMG, release: null, argv: [] }),
    ).toThrow(/instance directory/);
  });

  it("mounts the instance once when the working directory is inside it", () => {
    const args = launcherRunArgs(ctx({ cwd: "/srv/openmapx/infra" }), {
      image: IMG,
      release: null,
      argv: ["check"],
    });
    expect(args.filter((a) => a.startsWith("/srv/openmapx:"))).toEqual([
      "/srv/openmapx:/srv/openmapx",
    ]);
    expect(args).not.toContain("/srv/openmapx/infra:/srv/openmapx/infra");
    expect(args.some((a) => a.startsWith("OPENMAPX_LAUNCHER_RELEASE="))).toBe(false);
  });

  it("mounts a sibling directory whose name only starts like the instance's", () => {
    const args = launcherRunArgs(ctx({ cwd: "/srv/openmapx-old" }), {
      image: IMG,
      release: null,
      argv: [],
    });
    expect(args).toContain("/srv/openmapx-old:/srv/openmapx-old");
  });

  it("allocates a terminal when the launcher had one", () => {
    const args = launcherRunArgs(ctx({ tty: true }), { image: IMG, release: null, argv: [] });
    expect(args.slice(0, 5)).toEqual(["run", "--pull=never", "--rm", "-i", "-t"]);
  });

  it("refuses an image without a digest and a release that is not a digest", () => {
    expect(() =>
      launcherRunArgs(ctx(), { image: "ghcr.io/openmapx/ops-agent:main", release: null, argv: [] }),
    ).toThrow(/digest/);
    expect(() => launcherRunArgs(ctx(), { image: IMG, release: "v1.2.0", argv: [] })).toThrow(
      /release/,
    );
  });
});

describe("re-execution in a release", () => {
  const manifestDigest = `sha256:${hex("c")}`;
  const resolvesTo = (canonical: string) =>
    vi.fn(
      async (_selector: string) =>
        ({
          manifest: { images: { "ops-agent": IMG } },
          manifestDigest: canonical,
          ociDigest: `sha256:${hex("a")}`,
        }) as unknown as services.ResolvedReleaseManifest,
    );

  it("re-executes by registry digest and refuses a manifest whose canonical digest differs", async () => {
    const resolve = resolvesTo(manifestDigest);
    const pull = vi.fn(async () => undefined);
    const run = vi.fn(async () => 0);
    await expect(
      reexecInRelease(`sha256:${hex("a")}`, ["update", "revert"], {
        manifestDigest: `sha256:${hex("b")}`,
        resolve,
        pull,
        run,
      }),
    ).rejects.toThrow(/digest/);
    expect(resolve).toHaveBeenCalledWith(`sha256:${hex("a")}`);
    expect(pull).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("pulls the release's ops-agent image by digest and runs it with the release and the command", async () => {
    const pull = vi.fn(async () => undefined);
    const run = vi.fn(async () => 3);
    await expect(
      reexecInRelease(`sha256:${hex("a")}`, ["update", "finish"], {
        manifestDigest,
        resolve: resolvesTo(manifestDigest),
        pull,
        run,
      }),
    ).resolves.toBe(3);
    expect(pull).toHaveBeenCalledWith(IMG);
    expect(run).toHaveBeenCalledWith({
      image: IMG,
      release: manifestDigest,
      argv: ["update", "finish"],
    });
  });
});

describe("whether the launcher runs a release", () => {
  const update = {
    to: { manifestDigest: `sha256:${hex("c")}`, helperImageId: `sha256:${hex("8")}` },
  } as Parameters<typeof runningRelease>[0];

  it("is true when the launcher names the release", async () => {
    const imageIdOf = vi.fn();
    await expect(
      runningRelease(update, ctx({ release: `sha256:${hex("c")}` }), imageIdOf),
    ).resolves.toBe(true);
    expect(imageIdOf).not.toHaveBeenCalled();
  });

  it("is true when the launcher's image is the release's helper image", async () => {
    await expect(runningRelease(update, ctx(), async () => `sha256:${hex("8")}`)).resolves.toBe(
      true,
    );
  });

  it("is false for another release's image", async () => {
    await expect(
      runningRelease(
        update,
        ctx({ release: `sha256:${hex("9")}` }),
        async () => `sha256:${hex("7")}`,
      ),
    ).resolves.toBe(false);
  });
});
