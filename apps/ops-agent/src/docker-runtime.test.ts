import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testExecution } from "./__fixtures__/execution";
import {
  createDockerRuntime as createRuntime,
  runContainedLogProcess,
  runContainedProcess,
  runContainedStreamingProcess,
} from "./docker-runtime";
import { dispatchOpsOperation } from "./runtime";

const preparedRoots: string[] = [];
const preparedServices = new Map<string, services.LoadedService[]>();
function createDockerRuntime(options: Parameters<typeof createRuntime>[0]) {
  return createRuntime({
    ...options,
    loadServices:
      options.loadServices ?? (async () => preparedServices.get(options.stack.infraDir) ?? []),
  });
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of preparedRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  preparedServices.clear();
});

const ownedSnapshot = (serviceId = "redis") => ({
  serviceId,
  containerId: "a".repeat(64),
  state: "running" as const,
  configHash: null,
  provenance: {
    project: "openmapx",
    composeWorkingDirectory: "/trusted",
    composeConfigFiles: ["/trusted/compose.yml"],
    imageId: `sha256:${"b".repeat(64)}`,
  },
});
const ownedServices = {
  inspectOwnedServices: async () => ["redis", "motis", "postgis"].map(ownedSnapshot),
};
const context = (serviceId = "redis") => ({
  execution: testExecution(),
  signal: new AbortController().signal,
  emitLog: () => undefined,
  claim: {
    fingerprint: "f".repeat(64),
    operation: { kind: "docker.status" } as const,
    source: "registry" as const,
    capability: {
      revisionId: "registry-v1",
      values: { ownedService: JSON.stringify(ownedSnapshot(serviceId)) },
    },
  },
});

describe("fixed Docker runtime adapters", () => {
  it("owns the capacity path", async () => {
    const calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: {
        infraDir: "/trusted",
        composePath: "/trusted/compose.yml",
      },
      fileExists: () => false,
      ownedServices,
      execFile: async (_file, args) => {
        calls.push([...args]);
        return {
          stdout:
            "Filesystem 1024-blocks Used Available Capacity Mounted on\n" +
            "/dev/vdb 100000 20000 80000 20% /var/lib/postgresql",
          stderr: "",
        };
      },
    });

    await expect(
      dispatchOpsOperation(runtime, { kind: "postgis.capacity.inspect" }, context()),
    ).resolves.toEqual({ availableBytes: 81_920_000 });
    // Capacity owns its fixed path.
    expect(calls).toEqual([["exec", "openmapx-postgis", "df", "-Pk", "/var/lib/postgresql"]]);
  });

  describe("stack.status", () => {
    const stackStatus = (stdout: string) =>
      dispatchOpsOperation(
        createDockerRuntime({
          stack: {
            infraDir: "/trusted",
            composePath: "/trusted/compose.yml",
          },
          fileExists: () => false,
          execFile: async (_file, args) => {
            expect(args).toEqual([
              "compose",
              "-f",
              "/trusted/compose.yml",
              "ps",
              "--format",
              "json",
            ]);
            return { stdout, stderr: "" };
          },
        }),
        { kind: "stack.status" },
        context(),
      );
    // Real `docker compose ps --format json` output; see the README beside it.
    const captured = (name: string) =>
      readFileSync(
        new URL(
          `../../../packages/core/src/services/__tests__/__fixtures__/compose-ps/${name}`,
          import.meta.url,
        ),
        "utf8",
      );

    it.each([["compose-5.6.1.stdout"], ["compose-2.21.0.stdout"], ["compose-2.20.3.stdout"]])(
      "reports every service in %s",
      async (name) => {
        await expect(stackStatus(captured(name))).resolves.toEqual({
          services: [
            { serviceId: "crashloop", state: "restarting", health: "none" },
            { serviceId: "web", state: "running", health: "none" },
            { serviceId: "worker", state: "paused", health: "none" },
          ],
        });
      },
    );

    it.each([["compose-5.6.1-empty.stdout"], ["compose-2.20.3-empty.stdout"]])(
      "reports no services for the empty stack in %s",
      async (name) => {
        await expect(stackStatus(captured(name))).resolves.toEqual({ services: [] });
      },
    );

    it("keeps the first 256 services", async () => {
      const lines = Array.from(
        { length: 300 },
        (_, index) => `{"Service":"service-${index}","State":"running"}`,
      );
      const result = await stackStatus(`${lines.join("\n")}\n`);
      expect(result.services).toHaveLength(256);
      expect(result.services.at(-1)).toEqual({
        serviceId: "service-255",
        state: "running",
        health: "unknown",
      });
    });

    it.each([
      ["healthy", "healthy"],
      ["unhealthy", "unhealthy"],
      ["starting", "starting"],
      ["none", "none"],
      ["unknown", "unknown"],
      ["", "none"],
      ["unexpected", "unknown"],
      [null, "unknown"],
      [undefined, "unknown"],
    ])("preserves Docker health %j as %s for readiness", async (health, expected) => {
      await expect(
        stackStatus(JSON.stringify({ Service: "data-manager", State: "running", Health: health })),
      ).resolves.toEqual({
        services: [{ serviceId: "data-manager", state: "running", health: expected }],
      });
    });

    it.each([
      ['{"Service":"web","State":"running"}\nnot json\n'],
      ['[\n  {"Service":"web","State":"running"}\n]\n'],
      ['"web"\n'],
    ])("refuses output that is not Compose's: %j", async (stdout) => {
      await expect(stackStatus(stdout)).rejects.toThrow("Contained process failed");
    });
  });

  it("follows one fixed service with a bounded duration and typed event emitter", async () => {
    const emitted: Array<{ stream: "stdout" | "stderr"; message: string }> = [];
    const followLogs = vi.fn(async (_file, args, options) => {
      expect(args).toEqual(["logs", "--follow", "--tail=20", "a".repeat(64)]);
      expect(options.timeout).toBe(3_000);
      options.onLine("stdout", "ready");
      options.onLine("stderr", "bounded warning");
      return { lines: 2, truncated: false };
    });
    const runtime = createDockerRuntime({
      stack: {
        infraDir: "/trusted",
        composePath: "/trusted/compose.yml",
      },
      fileExists: () => false,
      ownedServices,
      execFile: async () => ({ stdout: "", stderr: "" }),
      followLogs,
    });

    await expect(
      dispatchOpsOperation(
        runtime,
        {
          kind: "service.logs.follow",
          serviceId: "redis",
          tail: 20,
          maxDurationSeconds: 3,
        },
        {
          ...context(),
          emitLog: (stream, message) => emitted.push({ stream, message }),
        },
      ),
    ).resolves.toEqual({ lines: 2, truncated: false });
    expect(emitted).toEqual([
      { stream: "stdout", message: "ready" },
      { stream: "stderr", message: "bounded warning" },
    ]);
  });

  it.each(["credentials", "encoded-budget"])(
    "bounds snapshot %s through the production adapter",
    async (kind) => {
      const stdout =
        kind === "credentials"
          ? "Authorization: Be\rar\rer\rsnapshot-secret-value\nready\n"
          : Array.from({ length: 1000 }, () => `newest-${'"'.repeat(900)}\n`).join("");
      expect(Buffer.byteLength(stdout)).toBeLessThan(1024 * 1024);
      const runtime = createDockerRuntime({
        stack: {
          infraDir: "/trusted",
          composePath: "/trusted/compose.yml",
        },
        fileExists: () => false,
        ownedServices,
        execFile: async () => ({ stdout, stderr: "" }),
      });
      const result = await dispatchOpsOperation(
        runtime,
        { kind: "service.logs", serviceId: "redis", tail: 1000 },
        context(),
      );
      expect(JSON.stringify(result)).not.toContain("snapshot-secret-value");
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024 * 1024);
      expect(result.lines.length).toBeLessThanOrEqual(1000);
      if (kind === "credentials") expect(result.lines).toContain("ready");
      else expect(result.truncated).toBe(true);
    },
  );

  it("bounds snapshot log lines in UTF-8 bytes and reports truncation", async () => {
    const runtime = createDockerRuntime({
      stack: {
        infraDir: "/trusted",
        composePath: "/trusted/compose.yml",
      },
      fileExists: () => false,
      ownedServices,
      execFile: async () => ({ stdout: `${"😀".repeat(1_500)}\nsecond\nthird\n`, stderr: "" }),
    });
    const result = await dispatchOpsOperation(
      runtime,
      { kind: "service.logs", serviceId: "redis", tail: 2 },
      context(),
    );
    expect(result.truncated).toBe(true);
    expect(result.lines).toHaveLength(2);
    expect(Buffer.byteLength(result.lines[0] ?? "", "utf8")).toBeLessThanOrEqual(4_096);
  });

  it("decodes split UTF-8 follow chunks and contains callback failures", async () => {
    const messages: string[] = [];
    await expect(
      runContainedLogProcess(
        process.execPath,
        [
          "-e",
          "process.stdout.write(Buffer.from([0xf0,0x9f])); setTimeout(()=>process.stdout.end(Buffer.from([0x98,0x80,0x0a])),10)",
        ],
        {
          signal: new AbortController().signal,
          timeout: 1_000,
          maxBuffer: 1_024,
          onLine: (_stream, message) => messages.push(message),
        },
      ),
    ).resolves.toEqual({ lines: 1, truncated: false });
    expect(messages).toEqual(["😀"]);

    await expect(
      runContainedLogProcess(process.execPath, ["-e", "console.log('line')"], {
        signal: new AbortController().signal,
        timeout: 1_000,
        maxBuffer: 1_024,
        onLine: () => {
          throw new Error("sink secret");
        },
      }),
    ).rejects.toThrow("Contained log process failed");
  });

  it("caps newline-flood event work and reports self-limit truncation", async () => {
    let emitted = 0;
    await expect(
      runContainedLogProcess(
        process.execPath,
        ["-e", "process.stdout.write('x\\n'.repeat(600000)); setInterval(()=>{},1000)"],
        {
          signal: new AbortController().signal,
          timeout: 10_000,
          maxBuffer: 1024 * 1024,
          onLine: () => {
            emitted += 1;
          },
        },
      ),
    ).resolves.toEqual({ lines: 2_000, truncated: true });
    expect(emitted).toBe(2_000);
  });

  it.each([
    ["nonzero", "process.stdout.write('x'.repeat(5000)+'\\n'); process.exit(7)"],
    ["signal", "process.stdout.write('x'.repeat(5000)+'\\n'); process.kill(process.pid,'SIGTERM')"],
  ])("does not hide a real child %s after content truncation", async (_label, script) => {
    await expect(
      runContainedLogProcess(process.execPath, ["-e", script], {
        signal: new AbortController().signal,
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
        onLine: () => undefined,
      }),
    ).rejects.toThrow("Contained log process failed");
  });

  it("terminates a signal-ignoring child and bounds captured output", async () => {
    const controller = new AbortController();
    const root = mkdtempSync(join(tmpdir(), "openmapx-contained-child-"));
    const ready = join(root, "ready");
    const startedAt = Date.now();
    const hung = runContainedProcess(
      process.execPath,
      [
        "-e",
        "require('node:fs').writeFileSync(process.argv[1],'ready'); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)",
        ready,
      ],
      { signal: controller.signal, timeout: 5_000, maxBuffer: 1_024, killGraceMs: 20 },
    );
    for (let attempt = 0; attempt < 100 && !existsSync(ready); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(existsSync(ready)).toBe(true);
    controller.abort();
    await expect(hung).rejects.toThrow("Contained process failed");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    rmSync(root, { recursive: true, force: true });

    await expect(
      runContainedProcess(process.execPath, ["-e", "process.stdout.write('x'.repeat(2048))"], {
        signal: new AbortController().signal,
        timeout: 5_000,
        maxBuffer: 1_024,
        killGraceMs: 20,
      }),
    ).rejects.toThrow("Contained process failed");
  });

  describe("stdin", () => {
    const options = {
      signal: new AbortController().signal,
      timeout: 5_000,
      maxBuffer: 1_024,
      killGraceMs: 20,
    };
    it("writes stdin to the child and closes it", async () => {
      const result = await runContainedProcess("cat", [], { ...options, stdin: "secret-line\n" });
      expect(result.stdout).toBe("secret-line\n");
    });
    it("gives the child no stdin when none is passed", async () => {
      expect((await runContainedProcess("cat", [], options)).stdout).toBe("");
    });
  });

  it("does not pass the agent's store-lock flag or control context to a child it gives its own environment", async () => {
    vi.stubEnv("OPENMAPX_BACKUP_STORE_LOCK_HELD", "1");
    vi.stubEnv("OPENMAPX_CONTROL_CHILD", "1");
    vi.stubEnv("OPENMAPX_CHILD_ENV_PROBE", "kept");
    const script =
      "process.stdout.write(JSON.stringify([process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD ?? null, process.env.OPENMAPX_CONTROL_CHILD ?? null, process.env.OPENMAPX_CHILD_ENV_PROBE ?? null]))";
    const { stdout } = await runContainedProcess(process.execPath, ["-e", script], {
      signal: new AbortController().signal,
      timeout: 5_000,
      maxBuffer: 1_024,
      killGraceMs: 20,
    });
    expect(JSON.parse(stdout)).toEqual([null, null, "kept"]);
  });

  it("cancels an extended lifecycle command and contains its process group", async () => {
    const controller = new AbortController();
    const root = mkdtempSync(join(tmpdir(), "openmapx-lifecycle-cancel-"));
    const ready = join(root, "ready");
    const marker = join(root, "late-side-effect");
    const script = `
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => {});
      const descendant = [
        'const { writeFileSync } = require("node:fs")',
        'process.on("SIGTERM", () => {})',
        'writeFileSync(process.argv[1], "ready")',
        'setTimeout(() => writeFileSync(process.argv[2], "late"), 5_000)',
        'setInterval(() => {}, 1000)',
      ].join(";");
      spawn(process.execPath, ["-e", descendant, process.argv[1], process.argv[2]], {
        stdio: "ignore",
      });
      setInterval(() => {}, 1000);
    `;
    const operation = runContainedProcess(process.execPath, ["-e", script, ready, marker], {
      signal: controller.signal,
      timeout: 10000,
      maxBuffer: 1024,
      killGraceMs: 20,
    });
    const rejected = expect(operation).rejects.toThrow("Contained process failed");
    try {
      const readyDeadline = Date.now() + 4_000;
      while (!existsSync(ready) && Date.now() < readyDeadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(existsSync(ready)).toBe(true);
      controller.abort();
      await rejected;
      await new Promise((resolve) => setTimeout(resolve, 5_500));
      expect(existsSync(marker)).toBe(false);
    } finally {
      controller.abort();
      await rejected;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["action", "follow", "stream"] as const)(
    "contains a residual TERM-ignoring descendant for %s authority",
    async (kind) => {
      const root = mkdtempSync(join(tmpdir(), "openmapx-contained-group-"));
      const marker = join(root, "late-side-effect");
      const grandchildScript = [
        'const { writeFileSync } = require("node:fs")',
        'process.on("SIGTERM", () => {})',
        `setTimeout(() => writeFileSync(${JSON.stringify(marker)}, "late"), 2_400)`,
        "setInterval(() => {}, 1000)",
      ].join(";");
      const parentScript = [
        'const { spawn } = require("node:child_process")',
        `spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore" })`,
        "setTimeout(() => process.exit(0), 50)",
      ].join(";");

      const operation =
        kind === "action"
          ? runContainedProcess(process.execPath, ["-e", parentScript], {
              signal: new AbortController().signal,
              timeout: 5_000,
              maxBuffer: 1_024,
              killGraceMs: 20,
            })
          : kind === "stream"
            ? runContainedStreamingProcess(process.execPath, ["-e", parentScript], {
                signal: new AbortController().signal,
                timeout: 5000,
                killGraceMs: 20,
                onLine: () => undefined,
                redact: (x) => x,
              })
            : runContainedLogProcess(process.execPath, ["-e", parentScript], {
                signal: new AbortController().signal,
                timeout: 5_000,
                maxBuffer: 1_024,
                onLine: () => undefined,
              });

      await expect(operation).rejects.toThrow(/Contained .*process failed|Operation failed/);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(existsSync(marker)).toBe(false);
      rmSync(root, { recursive: true, force: true });
    },
    12_000,
  );
});

describe("streaming process stdout capture", () => {
  it("returns stdout as written across chunks without emitting or redacting it", async () => {
    const lines: Array<[string, string]> = [];
    // Written in pieces, as a pipe delivers a long line, with a split UTF-8 character.
    const script = [
      "const out = (text) => new Promise((done) => process.stdout.write(text, () => setTimeout(done, 20)))",
      "(async () => {",
      "  console.error('progress on stderr')",
      "  await out('note\\n{\"checks\":')",
      "  await out(Buffer.from([0x5b, 0x22, 0xc3]))",
      "  await out(Buffer.from([0xa9, 0x22, 0x5d]))",
      "  await out('} token=abc\\n')",
      "})()",
    ].join(";");
    const result = await runContainedStreamingProcess(process.execPath, ["-e", script], {
      signal: new AbortController().signal,
      timeout: 5000,
      onLine: (stream, message) => lines.push([stream, message]),
      redact: (message) => message.replace("abc", "[redacted]"),
      captureStdout: { maxBytes: 1024 },
    });
    expect(result.stdout).toBe('note\n{"checks":["é"]} token=abc\n');
    expect(lines.every(([stream]) => stream === "stderr")).toBe(true);
    expect(result.tail).toEqual([{ stream: "stderr", message: "progress on stderr" }]);
  });

  it("stops a child that writes more than the bound and fails with runtime", async () => {
    const completion = runContainedStreamingProcess(
      process.execPath,
      ["-e", "setInterval(() => process.stdout.write('x'.repeat(512)), 5)"],
      {
        signal: new AbortController().signal,
        timeout: 10_000,
        killGraceMs: 20,
        onLine: () => undefined,
        redact: (x) => x,
        captureStdout: { maxBytes: 4096 },
      },
    );
    await expect(completion).rejects.toMatchObject({
      name: "OpsExecutionFailure",
      errorClass: "runtime",
    });
  });

  it("returns no stdout when nothing asks for it", async () => {
    const result = await runContainedStreamingProcess(
      process.execPath,
      ["-e", "console.log('shown')"],
      {
        signal: new AbortController().signal,
        timeout: 5000,
        onLine: () => undefined,
        redact: (x) => x,
      },
    );
    expect(result.stdout).toBeUndefined();
    expect(result.tail).toEqual([{ stream: "stdout", message: "shown" }]);
  });
});

describe("durable streaming process containment", () => {
  it("does not kill a noisy successful child when projection fails", async () => {
    const diagnostics = await runContainedStreamingProcess(
      process.execPath,
      [
        "-e",
        "for(let i=0;i<2048;i++) console.log('x'.repeat(1024));console.error('last-diagnostic');",
      ],
      {
        signal: new AbortController().signal,
        timeout: 5000,
        onLine: () => {
          throw Error("projection failed");
        },
        redact: (x) => x,
      },
    );
    expect(diagnostics).toMatchObject({
      truncated: true,
      tail: expect.arrayContaining([{ stream: "stderr", message: "last-diagnostic" }]),
    });
    expect(Buffer.byteLength(JSON.stringify(diagnostics))).toBeLessThanOrEqual(16 * 1024);
  });
  it.each(["abort", "deadline"] as const)(
    "contains descendants on explicit %s with short safe errors",
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), "openmapx-stream-containment-"));
      const ready = join(root, "ready");
      const marker = join(root, "marker");
      const script = `const {spawn}=require('node:child_process');process.on('SIGTERM',()=>{});spawn(process.execPath,['-e', ${JSON.stringify("process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],'ready');setTimeout(()=>require('node:fs').writeFileSync(process.argv[2],'late'),5000);setInterval(()=>{},1000)")},process.argv[1],process.argv[2]],{stdio:'ignore'});console.error('password=private');setInterval(()=>{},1000);`;
      const controller = new AbortController();
      const completion = runContainedStreamingProcess(
        process.execPath,
        ["-e", script, ready, marker],
        {
          signal: controller.signal,
          timeout: mode === "deadline" ? 3500 : 10_000,
          killGraceMs: 20,
          onLine: () => undefined,
          redact: (x) => x,
        },
      );
      const rejected = expect(completion).rejects.toMatchObject({
        name: "OpsExecutionFailure",
        errorClass: mode === "deadline" ? "timeout" : "runtime",
      });
      try {
        await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 3000 });
        if (mode === "abort") controller.abort();
        await rejected;
        const failure = await completion.catch((x) => x);
        expect(JSON.stringify(failure.failureResult)).not.toContain("private");
        await new Promise((resolve) => setTimeout(resolve, 5100));
        expect(existsSync(marker)).toBe(false);
      } finally {
        controller.abort();
        await rejected;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

it("streams the actual default fixed Docker human output without the JSON collector limit", async () => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-fixed-docker-"));
  const ready = join(root, "ready");
  const release = join(root, "release");
  writeFileSync(
    join(root, "docker"),
    `#!${process.execPath}\nconst{writeFileSync,existsSync}=require('node:fs');console.log('phase-one');writeFileSync(${JSON.stringify(ready)},'ready');const timer=setInterval(()=>{if(existsSync(${JSON.stringify(release)})){clearInterval(timer);process.stdout.write('x'.repeat(2*1024*1024)+'\\nlast-diagnostic\\n');}},5);`,
    { mode: 0o644 },
  );
  chmodSync(join(root, "docker"), 0o700);
  vi.stubEnv("PATH", root + delimiter + process.env.PATH);
  const seen: string[] = [];
  const completion = runContainedStreamingProcess("docker", [], {
    signal: AbortSignal.timeout(10000),
    timeout: 10000,
    onLine: (_s, line) => {
      seen.push(line);
    },
    redact: (x) => x,
  });
  void completion.catch(() => undefined);
  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 2000 });
    await vi.waitFor(() => expect(seen).toContain("phase-one"), { timeout: 2000 });
    writeFileSync(release, "go", { mode: 0o644 });
    await completion;
    expect(seen).toContain("last-diagnostic");
  } finally {
    writeFileSync(release, "go", { mode: 0o644 });
    await completion.catch(() => undefined);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
