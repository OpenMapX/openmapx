import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerExtCommands } from "../src/commands/ext";
import { runsInAgent } from "../src/lib/agent-integrations";
import { dockerCompose } from "../src/lib/docker";

const offline = vi.hoisted(() => ({
  inventory: vi.fn(),
  docker: vi.fn(),
  recorded: vi.fn(),
  lease: vi.fn(),
  guard: vi.fn(),
}));
vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    services: { ...actual.services, loadRecordedCommunityState: offline.recorded },
  };
});
vi.mock("../src/release-helper/plan", () => ({ stackContainers: offline.inventory }));
vi.mock("../src/release-helper/render", () => ({ helperDocker: offline.docker }));
vi.mock("../src/lib/host-effect", () => ({ withHostTargets: offline.lease }));
vi.mock("../src/lib/open-update-guard", () => ({ openUpdateRefusal: offline.guard }));

const database = { serviceId: "postgis", containerId: "a".repeat(64) };
const places = { serviceId: "places-engine", containerId: "b".repeat(64) };
const record = (id: string, owner: string) => ({
  service: { manifest: { id }, extension: { id: owner }, isBuiltIn: false },
});
const response = (...services: string[]) => JSON.stringify({ id: "acme-places", services });

// Without --offline, disable queues through the host transport.
const hostTransport = vi.hoisted(() => ({
  HostExtensionError: class HostExtensionError extends Error {},
  previewHostExtension: vi.fn(),
  installHostExtension: vi.fn(),
  updateHostExtension: vi.fn(),
  changeHostExtension: vi.fn(),
}));
vi.mock("../src/lib/extension-host", () => hostTransport);
vi.mock("../src/lib/agent-integrations", async (original) => ({
  ...(await original<typeof import("../src/lib/agent-integrations")>()),
  runsInAgent: vi.fn(() => false),
}));
vi.mock("execa", () => ({ execa: vi.fn() }));
vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerCompose: vi.fn(),
}));

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

let root: string;
let output: string[];
let savedExitCode: typeof process.exitCode;
let postgisRunning: boolean;
let returnedRows: string;

beforeEach(() => {
  savedExitCode = process.exitCode;
  process.exitCode = 0;
  root = mkdtempSync(join(tmpdir(), "openmapx-ext-disable-"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(root, "infra", "docker"), { recursive: true });
  mkdirSync(join(root, "services", "postgis"), { recursive: true });
  copyFileSync(
    join(REPO_ROOT, "services", "postgis", "service.json"),
    join(root, "services", "postgis", "service.json"),
  );
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  output = [];
  const record = (line: unknown) => {
    output.push(String(line));
  };
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("Unexpected immediate process.exit");
  });
  vi.mocked(runsInAgent).mockReset().mockReturnValue(false);
  hostTransport.changeHostExtension
    .mockReset()
    .mockResolvedValue({ jobId: "0193e4a0-0000-7000-8001-000000000001" });
  postgisRunning = true;
  returnedRows = response();
  offline.lease.mockReset().mockImplementation((_input, run) => run());
  offline.recorded.mockReset().mockReturnValue({ services: [], incompatible: [] });
  offline.guard.mockReset().mockReturnValue(null);
  offline.inventory.mockReset().mockResolvedValue([database]);
  offline.docker.mockReset().mockResolvedValue("");
  vi.mocked(dockerCompose)
    .mockReset()
    .mockImplementation(async (args: string[]) => ({
      exitCode: 0,
      stdout: args[0] === "ps" && postgisRunning ? "postgis\n" : "",
      stderr: "",
    }));
  vi.mocked(execa)
    .mockReset()
    .mockImplementation((async () => ({
      exitCode: 0,
      stdout: returnedRows,
      stderr: "",
    })) as unknown as typeof execa);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  process.exitCode = savedExitCode;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function run(group: string, ...args: string[]) {
  const program = new Command().exitOverride();
  registerExtCommands(program);
  await program.parseAsync([group, ...args], { from: "user" });
}

function psqlCall(): { args: string[]; input: string } {
  const call = vi.mocked(execa).mock.calls.find(([command]) => command === "docker");
  if (!call) throw new Error("psql was not run");
  const [, args, options] = call as unknown as [string, string[], { input: string }];
  return { args, input: options.input };
}

describe("openmapx extensions disable", () => {
  it("disables an extension through the database container without the API", async () => {
    await run("extensions", "disable", "acme-places", "--offline");

    expect(process.exitCode).toBe(0);
    const { args, input } = psqlCall();
    const exec = args.indexOf("exec");
    expect(args.slice(exec)).toEqual([
      "exec",
      "-T",
      "-e",
      expect.stringMatching(/^PGTZ=/),
      "postgis",
      "psql",
      "-U",
      "postgres",
      "-d",
      "openmapx",
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
      "-q",
    ]);
    expect(input).toContain("COPY _openmapx_target (id) FROM STDIN;\nacme-places\n\\.\n");
    expect(input).toContain("UPDATE installed_extension");
    expect(input).toContain("enabled = false");
    expect(input).toContain("installed_extension_component");
    expect(input).toContain("INSERT INTO admin_audit_log");
    expect(input).toContain("'extension.disable'");
    expect(offline.docker).not.toHaveBeenCalled();
    const sql = input.replace("\nacme-places\n", "\n");
    expect(sql).not.toContain("acme-places");
    expect(output.join("\n")).toContain(
      "Disabled acme-places; restart the api service to unload it",
    );
  });

  it("stops only containers confirmed by both the database and this host's records, under lease", async () => {
    returnedRows = response("places-engine", "retired-service");
    offline.recorded.mockReturnValue({
      services: [record("places-engine", "acme-places"), record("neighbour", "other")],
      incompatible: [{ extensionId: "acme-places", serviceIds: ["retired-service"] }],
    });
    offline.inventory.mockResolvedValue([
      database,
      places,
      { serviceId: "neighbour", containerId: "c".repeat(64) },
    ]);
    await run("ext", "disable", "acme-places", "--offline");
    expect(process.exitCode).toBe(0);
    expect(offline.lease).toHaveBeenCalledWith(
      expect.objectContaining({
        targets: expect.arrayContaining(["postgis", "places-engine", "retired-service"]),
      }),
      expect.any(Function),
    );
    expect(offline.lease).toHaveBeenCalledBefore(vi.mocked(execa));
    expect(offline.docker).toHaveBeenCalledExactlyOnceWith([
      "container",
      "stop",
      places.containerId,
    ]);
    expect(execa).toHaveBeenCalledBefore(offline.docker);
    expect(hostTransport.changeHostExtension).not.toHaveBeenCalled();
  });

  it("stops a recorded service started before an interrupted update saved its component row", async () => {
    returnedRows = response();
    offline.recorded.mockReturnValue({
      services: [record(places.serviceId, "acme-places")],
      incompatible: [],
    });
    offline.inventory.mockResolvedValue([database, places]);
    await run("ext", "disable", "acme-places", "--offline");
    expect(process.exitCode).toBe(0);
    expect(offline.docker).toHaveBeenCalledExactlyOnceWith([
      "container",
      "stop",
      places.containerId,
    ]);
  });

  it("reports new ownership outside the lease without stopping the unleased service", async () => {
    returnedRows = response();
    offline.recorded.mockReturnValueOnce({ services: [], incompatible: [] }).mockReturnValue({
      services: [record(places.serviceId, "acme-places")],
      incompatible: [],
    });
    offline.inventory.mockResolvedValue([database, places]);
    await run("ext", "disable", "acme-places", "--offline");
    expect(process.exitCode).toBe(1);
    expect(offline.docker).not.toHaveBeenCalled();
    expect(output.join("\n")).toContain("may still be running");
  });

  it.each(["api", "postgis", "neighbour", "places;stop", "unknown"])(
    "never stops %s on a database claim alone",
    async (name) => {
      returnedRows = response(name);
      offline.recorded.mockReturnValue({
        services: [record("neighbour", "other")],
        incompatible: [],
      });
      offline.inventory.mockResolvedValue(
        name === database.serviceId
          ? [database]
          : [database, { serviceId: name, containerId: "c".repeat(64) }],
      );
      await run("ext", "disable", "acme-places", "--offline");
      expect(process.exitCode).toBe(1);
      expect(offline.docker).not.toHaveBeenCalled();
      expect(output.join("\n")).toMatch(/verify|ownership/);
    },
  );

  it("checks ownership again after acquiring the lease and refuses a service now owned elsewhere", async () => {
    offline.recorded.mockReturnValueOnce({
      services: [record(places.serviceId, "acme-places")],
      incompatible: [],
    });
    offline.recorded.mockReturnValue({
      services: [record(places.serviceId, "other")],
      incompatible: [],
    });
    offline.inventory.mockResolvedValue([database, places]);
    returnedRows = response(places.serviceId);
    await run("ext", "disable", "acme-places", "--offline");
    expect(process.exitCode).toBe(1);
    expect(offline.docker).not.toHaveBeenCalled();
  });

  it("refuses ambiguous database containers before a write", async () => {
    offline.inventory.mockResolvedValue([database, { ...database, containerId: "f".repeat(64) }]);
    await run("ext", "disable", "acme-places", "--offline");
    expect(process.exitCode).toBe(1);
    expect(execa).not.toHaveBeenCalled();
    expect(offline.docker).not.toHaveBeenCalled();
    expect(output.join("\n")).toMatch(/single|more than one/);
  });

  it("checks the update guard again under the lease before changing the database", async () => {
    offline.guard.mockReturnValue("An update is open");
    await run("ext", "disable", "acme-places", "--offline");
    expect(process.exitCode).toBe(1);
    expect(offline.lease).toHaveBeenCalledBefore(offline.guard);
    expect(execa).not.toHaveBeenCalled();
    expect(offline.docker).not.toHaveBeenCalled();
  });

  it("rejects foreign stack containers before the database change", async () => {
    offline.inventory.mockRejectedValue(Error("foreign"));
    await run("ext", "disable", "acme-places", "--offline");
    expect(process.exitCode).toBe(1);
    expect(execa).not.toHaveBeenCalled();
    expect(offline.docker).not.toHaveBeenCalled();
  });

  it("refuses a foreign stack that appears while the database commits", async () => {
    returnedRows = response(places.serviceId);
    offline.recorded.mockReturnValue({
      services: [record(places.serviceId, "acme-places")],
      incompatible: [],
    });
    offline.inventory
      .mockResolvedValueOnce([database, places])
      .mockRejectedValueOnce(new Error("foreign stack"));
    await run("ext", "disable", "acme-places", "--offline");
    expect(process.exitCode).toBe(1);
    expect(execa).toHaveBeenCalledOnce();
    expect(offline.docker).not.toHaveBeenCalled();
    expect(output.join("\n")).toContain("disabled in the database");
  });

  it("distinguishes a committed disable from failure to stop its container", async () => {
    offline.recorded.mockReturnValue({
      services: [record(places.serviceId, "acme-places")],
      incompatible: [],
    });
    offline.inventory.mockResolvedValue([database, places]);
    returnedRows = response(places.serviceId);
    offline.docker.mockRejectedValueOnce(Error("docker"));
    await run("ext", "disable", "acme-places", "--offline");
    expect(process.exitCode).toBe(1);
    expect(offline.docker).toHaveBeenCalledTimes(1);
    expect(output.join("\n")).toMatch(/disabled in the database/i);
    expect(output.join("\n")).toContain("may still be running");
  });

  it("says so when the extension is not installed", async () => {
    returnedRows = "";

    await run("extensions", "disable", "acme-places", "--offline");

    expect(process.exitCode).toBe(1);
    expect(output.join("\n")).toContain("No installed extension acme-places");
  });

  it("points to safe mode when the database is down", async () => {
    postgisRunning = false;

    await run("extensions", "disable", "acme-places", "--offline");

    expect(process.exitCode).toBe(1);
    expect(execa).not.toHaveBeenCalled();
    expect(output.join("\n")).toContain(
      "The database is not running. Recover PostgreSQL before retrying offline disable.",
    );
  });

  it.each([["Acme"], ["acme;drop"], ["-acme"], ["a".repeat(49)], ["acme\nplaces"]])(
    "refuses the id %j before touching the database",
    async (id) => {
      await run("extensions", "disable", "--offline", "--", id);

      expect(process.exitCode).toBe(1);
      expect(execa).not.toHaveBeenCalled();
      expect(dockerCompose).not.toHaveBeenCalled();
    },
  );

  it("fails when psql fails, without claiming the extension is disabled", async () => {
    vi.mocked(execa).mockImplementation((async () => ({
      exitCode: 2,
      stdout: "",
      stderr: "connection refused",
    })) as unknown as typeof execa);

    await run("extensions", "disable", "acme-places", "--offline");

    expect(process.exitCode).toBe(1);
    expect(output.join("\n")).not.toContain("Disabled acme-places");
  });

  it("queues the disable on the host without --offline, never touching the database", async () => {
    await run("extensions", "disable", "acme-places");

    expect(process.exitCode).toBe(0);
    expect(hostTransport.changeHostExtension).toHaveBeenCalledWith({
      action: "disable",
      target: { id: "acme-places" },
    });
    expect(execa).not.toHaveBeenCalled();
    expect(dockerCompose).not.toHaveBeenCalled();
  });

  it("refuses --offline inside the operations agent before it looks at the database", async () => {
    vi.mocked(runsInAgent).mockReturnValue(true);
    vi.mocked(process.exit).mockImplementation((code) => {
      throw new Error(`exit:${code ?? 0}`);
    });

    await expect(run("extensions", "disable", "acme-places", "--offline")).rejects.toThrow(
      "exit:1",
    );

    expect(output.join("\n")).toContain(
      "openmapx ext disable runs on the host only, never in the operations agent.",
    );
    expect(dockerCompose).not.toHaveBeenCalled();
    expect(execa).not.toHaveBeenCalled();
    expect(hostTransport.changeHostExtension).not.toHaveBeenCalled();
  });

  it("keeps ext as an alias of extensions", async () => {
    await run("ext", "disable", "acme-places", "--offline");

    expect(process.exitCode).toBe(0);
    expect(psqlCall().input).toContain("acme-places");
    const program = new Command();
    registerExtCommands(program);
    const group = program.commands.find((command) => command.name() === "extensions");
    expect(group?.aliases()).toEqual(["ext"]);
  });
});
