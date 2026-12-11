import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  anonymousRegistryDirectory,
  ensureImages,
  ImagePullError,
  imageNeeds,
  type PullRunner,
  prepareAnonymousRegistry,
  presentImages,
  pullCredentialsFor,
  pullImage,
} from "../image-pull";
import type { LoadedService } from "../types";

const roots: string[] = [];
/** An instance directory whose agent state directory a render has prepared. */
const directory = () => {
  const root = mkdtempSync(join(tmpdir(), "omx-image-pull-"));
  roots.push(root);
  mkdirSync(join(root, "state", "ops-agent"), { recursive: true, mode: 0o700 });
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("image acquisition", () => {
  it("isolates community credentials while preserving the host environment and platform", async () => {
    const infraDir = directory();
    const env = {
      DOCKER_CONFIG: "/host/docker",
      DOCKER_AUTH_CONFIG: '{"auths":{"registry.example":{"auth":"host-credential"}}}',
      DOCKER_HOST: "unix:///socket",
    };
    const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const run: PullRunner = async (args, options) => {
      calls.push({ args, env: options.env });
      return { exitCode: 0, stderr: "" };
    };
    await pullImage("registry.example/demo@sha256:abc", "anonymous", {
      run,
      infraDir,
      env,
      extensionId: "demo",
    });
    await pullImage("registry.example/api:1", "host", {
      run,
      infraDir,
      env,
      platform: "linux/amd64",
    });
    expect(calls).toEqual([
      {
        args: ["image", "pull", "registry.example/demo@sha256:abc"],
        env: {
          DOCKER_CONFIG: join(infraDir, "state/ops-agent/registry-anonymous"),
          DOCKER_HOST: "unix:///socket",
        },
      },
      { args: ["image", "pull", "--platform", "linux/amd64", "registry.example/api:1"], env },
    ]);
    expect(calls[1]?.env).toBe(env);
    expect(calls[0]?.env).not.toHaveProperty("DOCKER_AUTH_CONFIG");
    expect(calls[1]?.env.DOCKER_AUTH_CONFIG).toBe(
      '{"auths":{"registry.example":{"auth":"host-credential"}}}',
    );
    expect(env.DOCKER_CONFIG).toBe("/host/docker");
    expect(readFileSync(join(anonymousRegistryDirectory(infraDir), "config.json"), "utf8")).toBe(
      "{}",
    );
  });

  it("repairs an anonymous config and modes without rewriting an already empty config", () => {
    const infraDir = directory();
    const path = prepareAnonymousRegistry(infraDir);
    const config = join(path, "config.json");
    const inode = lstatSync(config).ino;
    prepareAnonymousRegistry(infraDir);
    expect(lstatSync(config).ino).toBe(inode);
    writeFileSync(config, '{"credsStore":"desktop"}');
    chmodSync(path, 0o755);
    chmodSync(config, 0o644);
    expect(prepareAnonymousRegistry(infraDir)).toBe(path);
    expect(readFileSync(config, "utf8")).toBe("{}");
    expect(lstatSync(path).mode & 0o777).toBe(0o700);
    expect(lstatSync(config).mode & 0o777).toBe(0o600);
  });

  it("refuses a linked registry directory instead of touching its target", () => {
    const infraDir = directory();
    const path = prepareAnonymousRegistry(infraDir);
    rmSync(path, { recursive: true });
    const target = directory();
    symlinkSync(target, path);
    expect(() => prepareAnonymousRegistry(infraDir)).toThrow();
  });

  it.each(["{}", '{"credsStore":"desktop"}'])(
    "replaces a group-writable anonymous config containing %s with a private empty file",
    (contents) => {
      const infraDir = directory();
      const path = prepareAnonymousRegistry(infraDir);
      const config = join(path, "config.json");
      writeFileSync(config, contents);
      chmodSync(config, 0o664);
      const inode = lstatSync(config).ino;
      expect(prepareAnonymousRegistry(infraDir)).toBe(path);
      expect(readFileSync(config, "utf8")).toBe("{}");
      expect(lstatSync(config).mode & 0o777).toBe(0o600);
      expect(lstatSync(config).ino).not.toBe(inode);
    },
  );

  it("refuses a linked config instead of rewriting its group-writable target", () => {
    const infraDir = directory();
    const config = join(prepareAnonymousRegistry(infraDir), "config.json");
    const target = join(directory(), "config.json");
    writeFileSync(target, '{"credsStore":"desktop"}');
    chmodSync(target, 0o664);
    rmSync(config);
    symlinkSync(target, config);
    expect(() => prepareAnonymousRegistry(infraDir)).toThrow();
    expect(readFileSync(target, "utf8")).toBe('{"credsStore":"desktop"}');
    expect(lstatSync(target).mode & 0o777).toBe(0o664);
  });

  it("reports anonymous refusals with the registry's first line, scrubbed of credentials", async () => {
    const run: PullRunner = async () => ({
      exitCode: 1,
      stderr: "denied: password=private-value\nsecond-secret",
    });
    const error = await pullImage("registry.example/demo:1", "anonymous", {
      run,
      infraDir: directory(),
      env: {},
      extensionId: "demo",
    }).catch((error: unknown) => error);
    expect(error).toMatchObject({
      name: "ImagePullError",
      credentials: "anonymous",
      reference: "registry.example/demo:1",
    });
    const { message } = error as Error;
    expect(message).toMatch(
      /^The image registry\.example\/demo:1 of demo could not be pulled without credentials\. Community images must be publicly pullable\. Docker reported: denied: /,
    );
    expect(message).not.toMatch(/private-value|second-secret/);
    await expect(
      pullImage("registry.example/demo:1", "anonymous", {
        run: async () => ({ exitCode: 1, stderr: "" }),
        infraDir: directory(),
        env: {},
      }),
    ).rejects.toThrow(
      /^The image registry\.example\/demo:1 could not be pulled without credentials\. Community images must be publicly pullable\.$/,
    );
  });

  it("refuses an instance whose agent state directory is missing or another user's", () => {
    const root = mkdtempSync(join(tmpdir(), "omx-image-pull-"));
    roots.push(root);
    expect(() => prepareAnonymousRegistry(root)).toThrow(
      /state directory .* is missing or belongs to another user/,
    );
    expect(lstatSync(join(root, "state"), { throwIfNoEntry: false })).toBeUndefined();
    mkdirSync(join(root, "state"));
    writeFileSync(join(root, "state", "ops-agent"), "");
    expect(() => prepareAnonymousRegistry(root)).toThrow(/missing or belongs to another user/);
  });

  it.each(["", "relative/infra"])(
    "refuses to place the anonymous configuration under the working directory for %j",
    async (infraDir) => {
      expect(() => prepareAnonymousRegistry(infraDir)).toThrow(/absolute instance directory/);
      const run = async () => ({ exitCode: 0, stderr: "" });
      await expect(
        pullImage("registry.example/demo:1", "anonymous", { run, infraDir, env: {} }),
      ).rejects.toThrow(/absolute instance directory/);
    },
  );

  it("scrubs and bounds a host pull's diagnostic to its first line", async () => {
    const run: PullRunner = async () => ({
      exitCode: 1,
      stderr: "denied password=private-value\nsecond-secret",
    });
    const error = await pullImage("registry.example/api:1", "host", {
      run,
      infraDir: directory(),
      env: {},
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ImagePullError);
    expect((error as Error).message).toContain(
      "The image registry.example/api:1 could not be pulled",
    );
    expect((error as Error).message).not.toMatch(/private-value|second-secret/);
  });

  it("keeps an oversized registry error inside the agent diagnostic budget", async () => {
    const run: PullRunner = async () => ({ exitCode: 1, stderr: "é".repeat(8192) });
    const error = await pullImage("registry.example/api:1", "host", {
      run,
      infraDir: directory(),
      env: {},
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ImagePullError);
    expect(Buffer.byteLength((error as Error).message)).toBeLessThanOrEqual(4096);
    expect((error as Error).message).toContain(
      "The image registry.example/api:1 could not be pulled",
    );
  });

  it("inspects references separately so a missing image cannot hide a present one", async () => {
    const calls: string[][] = [];
    const run: PullRunner = async (args) => {
      calls.push([...args]);
      return { exitCode: args.at(-1) === "missing" ? 1 : 0, stderr: "" };
    };
    expect(await presentImages(run, ["missing", "present", "present"], {})).toEqual(
      new Set(["present"]),
    );
    expect(calls).toEqual([
      ["image", "inspect", "missing"],
      ["image", "inspect", "present"],
    ]);
  });

  it("pulls only missing references once, in order, and never tries to pull an image id", async () => {
    const calls: string[][] = [];
    const run: PullRunner = async (args) => {
      calls.push([...args]);
      return { exitCode: args[1] === "inspect" && args.at(-1) !== "present" ? 1 : 0, stderr: "" };
    };
    const options = { run, infraDir: directory(), env: {} };
    expect(
      await ensureImages(
        [
          { image: "present", credentials: "host" },
          { image: "missing", credentials: "anonymous", extensionId: "demo" },
          { image: "missing", credentials: "anonymous", extensionId: "demo" },
        ],
        options,
      ),
    ).toEqual({ pulled: ["missing"] });
    expect(calls).toEqual([
      ["image", "inspect", "present"],
      ["image", "inspect", "missing"],
      ["image", "pull", "missing"],
    ]);
    calls.length = 0;
    const id = `sha256:${"a".repeat(64)}`;
    await expect(ensureImages([{ image: id, credentials: "host" }], options)).rejects.toThrow(
      "an image id cannot be pulled",
    );
    expect(calls).toEqual([["image", "inspect", id]]);
  });

  it("stops before pulling when aborted", async () => {
    const controller = new AbortController();
    let calls = 0;
    const run: PullRunner = async () => {
      calls++;
      controller.abort();
      return { exitCode: 1, stderr: "" };
    };
    await expect(
      ensureImages([{ image: "missing", credentials: "host" }], {
        run,
        infraDir: directory(),
        env: {},
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe("compose image requirements", () => {
  const loaded = [
    { manifest: { id: "api" } },
    { manifest: { id: "demo" }, extension: { id: "demo" } },
    { manifest: { id: "db" } },
  ] as LoadedService[];
  const compose = {
    services: {
      api: { image: "api:1", depends_on: { demo: {} } },
      demo: { image: "demo@sha256:abc", depends_on: ["db"] },
      db: { image: "db:1", depends_on: ["api"] },
    },
  };

  it("follows dependencies transitively, handles cycles and chooses credentials by ownership", () => {
    expect(imageNeeds(compose, ["api"], loaded, { withDependencies: true })).toEqual([
      { image: "api:1", credentials: "host", serviceId: "api" },
      {
        image: "demo@sha256:abc",
        credentials: "anonymous",
        serviceId: "demo",
        extensionId: "demo",
      },
      { image: "db:1", credentials: "host", serviceId: "db" },
    ]);
    expect(imageNeeds(compose, ["api"], loaded, { withDependencies: false })).toEqual([
      { image: "api:1", credentials: "host", serviceId: "api" },
    ]);
    expect(pullCredentialsFor({ extension: { id: "demo", approvedGrants: [] } })).toBe("anonymous");
  });

  it("refuses missing images and unknown ownership, and gives shared community images anonymous credentials", () => {
    expect(() =>
      imageNeeds({ services: { api: {} } }, ["api"], loaded, { withDependencies: false }),
    ).toThrow();
    expect(() => imageNeeds(compose, ["api"], [], { withDependencies: false })).toThrow();
    expect(
      imageNeeds(
        { services: { api: { image: "shared:1" }, demo: { image: "shared:1" } } },
        ["api", "demo"],
        loaded,
        { withDependencies: false },
      ),
    ).toEqual([
      { image: "shared:1", credentials: "anonymous", serviceId: "demo", extensionId: "demo" },
    ]);
  });
});
