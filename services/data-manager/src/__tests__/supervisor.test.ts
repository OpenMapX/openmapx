import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

/** Runs until it is killed; a zombie no longer runs. */
function running(pid: number): boolean {
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

it.skipIf(process.platform !== "linux")(
  "ends the tools of a killed worker before it starts another",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "openmapx-supervisor-"));
    const pids = join(dir, "pids");
    const service = fileURLToPath(new URL("../../", import.meta.url));
    symlinkSync(join(service, "node_modules"), join(dir, "node_modules"), "dir");
    await build({
      entryPoints: [join(service, "src/supervisor.ts")],
      outfile: join(dir, "supervisor.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      logLevel: "silent",
    });
    // The worker starts a tool, as jobs do, and records whether the tool of the
    // worker before it is still there.
    writeFileSync(
      join(dir, "index.ts"),
      `import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const tool = spawn("sleep", ["300"], { stdio: "ignore" });
appendFileSync(${JSON.stringify(pids)}, process.pid + " " + tool.pid + "\\n");
setInterval(() => {}, 1000);
`,
    );
    const supervisor = spawn(process.execPath, [join(dir, "supervisor.mjs")], {
      env: { ...process.env, DATA_DIR: dir, TRAFFIC_TAR_PATH: "" },
      stdio: "ignore",
    });
    const workers = () =>
      existsSync(pids)
        ? readFileSync(pids, "utf8")
            .trimEnd()
            .split("\n")
            .map((line) => line.split(" ").map(Number))
        : [];
    try {
      await expect.poll(() => workers().length, { timeout: 20_000 }).toBe(1);
      const [[worker = 0, tool = 0] = []] = workers();
      expect(running(tool)).toBe(true);
      process.kill(worker, "SIGKILL");
      await expect.poll(() => running(tool), { timeout: 4000 }).toBe(false);
      await expect.poll(() => workers().length, { timeout: 20_000 }).toBe(2);
      const [, [second = 0, secondTool = 0] = []] = workers();
      const exited = new Promise((resolve) => supervisor.once("exit", resolve));
      supervisor.kill("SIGTERM");
      await exited;
      await expect.poll(() => running(second) || running(secondTool)).toBe(false);
    } finally {
      supervisor.kill("SIGKILL");
      for (const pid of workers().flat()) if (running(pid)) process.kill(pid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
