import type { services } from "@openmapx/core/server";
import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withLocalDeadline } from "../src/lib/execution-deadline";
import {
  LAUNCHER_INTERFACE_VERSIONS,
  type LauncherContext,
  launcherContext,
  launcherRunArgs,
  pullReleaseImage,
  reexecInImage,
  reexecInRelease,
  runningRelease,
} from "../src/lib/launcher-reexec";

vi.mock("execa", () => ({ execa: vi.fn() }));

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

describe("the re-executed image", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(execa).mockReset();
  });
  function docker(present: boolean, pulls: boolean) {
    const calls: Array<{ args: string[]; config: string | undefined }> = [];
    vi.mocked(execa).mockImplementation((async (
      _file: string,
      args: string[],
      options: { env?: NodeJS.ProcessEnv },
    ) => {
      calls.push({ args: [...args], config: options.env?.DOCKER_CONFIG });
      if (args[1] === "inspect")
        return present
          ? { exitCode: 0, stdout: "[]", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "No such image" };
      if (args[1] === "pull")
        return pulls
          ? { exitCode: 0, stdout: "", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "manifest unknown" };
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as never);
    return calls;
  }
  function underLauncher() {
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", `ghcr.io/openmapx/ops-agent@sha256:${hex("a")}`);
    vi.stubEnv("OPENMAPX_ROOT_DIR", "/srv/openmapx");
    vi.stubEnv("INIT_CWD", "/srv/openmapx");
  }

  it("is made present before the run, which never pulls", async () => {
    underLauncher();
    const calls = docker(false, true);
    await expect(reexecInImage({ image: IMG, argv: ["check"], host })).resolves.toBe(0);
    expect(calls.map(({ args }) => args.slice(0, 2))).toEqual([
      ["image", "inspect"],
      ["image", "pull"],
      ["run", "--pull=never"],
    ]);
    expect(calls[1]?.args.at(-1)).toBe(IMG);
  });

  it("runs nothing when it cannot be pulled", async () => {
    underLauncher();
    const calls = docker(false, false);
    await expect(reexecInImage({ image: IMG, argv: ["check"], host })).rejects.toThrow(
      `The image ${IMG} could not be pulled: manifest unknown`,
    );
    expect(calls.some(({ args }) => args[0] === "run")).toBe(false);
  });

  /** Records every Docker call; the run waits until its cancel signal aborts, then exits as the candidate did. */
  function stoppableRun(exitCode = 130) {
    const calls: Array<{ args: string[]; options: Record<string, unknown> }> = [];
    vi.mocked(execa).mockImplementation((async (
      _file: string,
      args: string[],
      options: Record<string, unknown>,
    ) => {
      calls.push({ args: [...args], options });
      if (args[0] !== "run") return { exitCode: 0, stdout: "[]", stderr: "" };
      const cancel = options.cancelSignal as AbortSignal | undefined;
      if (cancel && !cancel.aborted)
        await new Promise((resolve) => cancel.addEventListener("abort", resolve, { once: true }));
      return { exitCode, isCanceled: Boolean(cancel?.aborted), stdout: "", stderr: "" };
    }) as never);
    return calls;
  }

  it("refuses a stop requested before the handoff and calls no Docker", async () => {
    underLauncher();
    const calls = stoppableRun();
    const controller = new AbortController();
    controller.abort(new Error("stopped by the operator"));
    await expect(
      reexecInImage({ image: IMG, argv: ["update", "apply"], host, signal: controller.signal }),
    ).rejects.toThrow("stopped by the operator");
    expect(calls).toEqual([]);
  });

  it("passes a stop to the run without a terminal and returns the candidate's exit code", async () => {
    underLauncher();
    const calls = stoppableRun(130);
    const controller = new AbortController();
    const running = reexecInImage({
      image: IMG,
      argv: ["update", "apply"],
      host,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(calls.some(({ args }) => args[0] === "run")).toBe(true));
    const run = calls.find(({ args }) => args[0] === "run");
    expect(run?.options.cancelSignal).toBeInstanceOf(AbortSignal);
    // The docker client proxies the stop and waits for the helper; killing it would orphan the helper.
    expect(run?.options.forceKillAfterDelay).toBe(false);
    controller.abort(new Error("stopped by the operator"));
    await expect(running).resolves.toBe(130);
  });

  it("keeps the deadline's bound and also stops on the caller's signal", async () => {
    underLauncher();
    const calls = stoppableRun(143);
    const controller = new AbortController();
    await withLocalDeadline(60_000, async () => {
      const running = reexecInImage({
        image: IMG,
        argv: ["update", "apply"],
        host,
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(calls.some(({ args }) => args[0] === "run")).toBe(true));
      const options = calls.find(({ args }) => args[0] === "run")?.options;
      expect(options?.forceKillAfterDelay).toBe(2000);
      expect(options?.timeout).toBeGreaterThan(0);
      expect((options?.cancelSignal as AbortSignal).aborted).toBe(false);
      controller.abort(new Error("stopped by the operator"));
      await expect(running).resolves.toBe(143);
    });
  });

  it("does not terminate a run with a terminal, whose docker client would leave the helper running", async () => {
    underLauncher();
    const calls = stoppableRun(0);
    const controller = new AbortController();
    const running = reexecInImage({
      image: IMG,
      argv: ["update", "apply"],
      host: { ...host, tty: true },
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(calls.some(({ args }) => args[0] === "run")).toBe(true));
    expect(calls.find(({ args }) => args[0] === "run")?.options.cancelSignal).toBeUndefined();
    controller.abort();
    await expect(running).resolves.toBe(0);
  });

  it("stops a pull of the image on the caller's signal and runs nothing", async () => {
    underLauncher();
    const controller = new AbortController();
    const calls: string[][] = [];
    vi.mocked(execa).mockImplementation((async (
      _file: string,
      args: string[],
      options: { cancelSignal?: AbortSignal },
    ) => {
      calls.push([...args]);
      if (args[1] === "inspect") return { exitCode: 1, stdout: "", stderr: "No such image" };
      if (args[1] === "pull") {
        expect(options.cancelSignal).toBeInstanceOf(AbortSignal);
        controller.abort(new Error("stopped by the operator"));
        return { exitCode: 1, stdout: "", stderr: "canceled" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as never);
    await expect(
      reexecInImage({ image: IMG, argv: ["update", "apply"], host, signal: controller.signal }),
    ).rejects.toThrow("stopped by the operator");
    expect(calls.some((args) => args[0] === "run")).toBe(false);
  });

  it("is pulled by its digest with the host's configuration", async () => {
    vi.stubEnv("DOCKER_CONFIG", "/operator/docker");
    const calls = docker(false, true);
    await pullReleaseImage(IMG);
    expect(calls).toEqual([{ args: ["image", "pull", IMG], config: "/operator/docker" }]);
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

describe("a stopped re-execution in a release", () => {
  const manifestDigest = `sha256:${hex("c")}`;
  const resolved = {
    manifest: { images: { "ops-agent": IMG } },
    manifestDigest,
    ociDigest: `sha256:${hex("a")}`,
  } as unknown as services.ResolvedReleaseManifest;

  it("resolves, pulls and runs nothing when the stop came first", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stopped by the operator"));
    const resolve = vi.fn(async () => resolved);
    const pull = vi.fn(async () => undefined);
    const run = vi.fn(async () => 0);
    await expect(
      reexecInRelease(`sha256:${hex("a")}`, ["update", "apply"], {
        manifestDigest,
        resolve,
        pull,
        run,
        signal: controller.signal,
      }),
    ).rejects.toThrow("stopped by the operator");
    expect(resolve).not.toHaveBeenCalled();
    expect(pull).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("pulls nothing when stopped while resolving", async () => {
    const controller = new AbortController();
    const pull = vi.fn(async () => undefined);
    const run = vi.fn(async () => 0);
    await expect(
      reexecInRelease(`sha256:${hex("a")}`, ["update", "apply"], {
        manifestDigest,
        resolve: async () => {
          controller.abort(new Error("stopped by the operator"));
          return resolved;
        },
        pull,
        run,
        signal: controller.signal,
      }),
    ).rejects.toThrow("stopped by the operator");
    expect(pull).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("runs nothing when stopped while pulling", async () => {
    const controller = new AbortController();
    const pull = vi.fn(async (_reference: string, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      controller.abort(new Error("stopped by the operator"));
    });
    const run = vi.fn(async () => 0);
    await expect(
      reexecInRelease(`sha256:${hex("a")}`, ["update", "apply"], {
        manifestDigest,
        resolve: async () => resolved,
        pull,
        run,
        signal: controller.signal,
      }),
    ).rejects.toThrow("stopped by the operator");
    expect(run).not.toHaveBeenCalled();
  });

  it("hands the caller's signal to the run", async () => {
    const controller = new AbortController();
    const run = vi.fn(async () => 130);
    await expect(
      reexecInRelease(`sha256:${hex("a")}`, ["update", "apply"], {
        manifestDigest,
        resolve: async () => resolved,
        pull: async () => undefined,
        run,
        signal: controller.signal,
      }),
    ).resolves.toBe(130);
    expect(run).toHaveBeenCalledWith({
      image: IMG,
      release: manifestDigest,
      argv: ["update", "apply"],
      signal: controller.signal,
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
