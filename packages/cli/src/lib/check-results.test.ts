import { diagnosticCheckSchema } from "@openmapx/core/ops";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseLogDrivers } from "./check-facts";
import { type CheckFacts, checkExitCode, collectChecks, printCheckReport } from "./check-results";

const base: CheckFacts = {
  envProblem: null,
  envPermissionWarning: null,
  stateErrors: [],
  serviceFileReport: [],
  integrationWarnings: [],
  userProblems: [],
  rows: [],
  probes: new Map(),
  storage: null,
  logDrivers: new Map(),
  containerLoggingValue: null,
};

const criticalStorage: CheckFacts["storage"] = {
  measuredAt: "2026-11-25T10:00:00Z",
  filesystems: [
    {
      id: "data",
      totalBytes: 100e9,
      freeBytes: 2e9,
      totalInodes: 1e6,
      freeInodes: 5e5,
      sharedWith: ["backups"],
      level: "critical",
    },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("collectChecks", () => {
  it("names every check by an id the agent accepts", () => {
    const checks = collectChecks({
      ...base,
      rows: [
        { Service: "valhalla", State: "running", Health: "unhealthy" },
        { Service: "web", State: "running", Health: "" },
      ],
      probes: new Map([["web", { status: "fail", detail: "HTTP 502" }]]),
      storage: criticalStorage,
      logDrivers: new Map([
        ["valhalla", { driver: "json-file", maxSize: null }],
        ["web", { driver: "local", maxSize: null }],
      ]),
    });
    expect(checks.map((c) => [c.id, c.status])).toEqual(
      expect.arrayContaining([
        ["service.state:valhalla", "pass"],
        ["service.health:valhalla", "fail"],
        ["service.health:web", "pass"],
        ["service.probe:web", "fail"],
        ["storage:data", "fail"],
        ["logging:valhalla", "warn"],
        ["logging:web", "pass"],
      ]),
    );
    for (const check of checks) expect(diagnosticCheckSchema.safeParse(check).success).toBe(true);
    expect(checks.find((c) => c.id === "storage:data")?.message).toBe(
      "1.86 GB free of 93.13 GB (2 %), inodes 500000",
    );
    expect(checks.find((c) => c.id === "service.probe:web")).toEqual({
      id: "service.probe:web",
      service: "web",
      status: "fail",
      message: "HTTP 502",
    });
  });

  it("fails the command for a service problem only", () => {
    expect(
      checkExitCode(
        collectChecks({ ...base, userProblems: ["uid mismatch"], stateErrors: ["bad state"] }),
      ),
    ).toBe(0);
    expect(
      checkExitCode(collectChecks({ ...base, rows: [{ Service: "api", State: "restarting" }] })),
    ).toBe(1);
    const stopped = collectChecks({
      ...base,
      rows: [{ Service: "api", State: "exited", Health: "unhealthy" }],
    });
    expect(checkExitCode(stopped)).toBe(1);
    expect(stopped.find((entry) => entry.id === "service.health:api")).toMatchObject({
      status: "pass",
      message: "not running",
    });
    expect(
      checkExitCode(
        collectChecks({
          ...base,
          envProblem: "not the operator's",
          serviceFileReport: [{ level: "err", message: "a render refuses" }],
          storage: criticalStorage,
        }),
      ),
    ).toBe(0);
  });

  it("exits nonzero on missing Tachyon coverage but keeps historical reload failures advisory", () => {
    for (const status of ["fail", "warn"] as const) {
      const checks = collectChecks({
        ...base,
        rows: [{ Service: "tachyon", State: "running", Health: "healthy" }],
        probes: new Map([["tachyon", { status, detail: "Tachyon coverage" }]]),
      });
      expect(checkExitCode(checks)).toBe(status === "fail" ? 1 : 0);
    }
  });

  it("bounds messages", () => {
    const checks = collectChecks({ ...base, stateErrors: [`bad state ${"x".repeat(900)}`] });
    const check = checks.find((c) => c.id === "deployment.state");
    expect(check?.status).toBe("fail");
    expect(check?.message.length).toBeLessThanOrEqual(500);
  });

  it("reports the first state error with the count, and the worst service-file level", () => {
    const checks = collectChecks({
      ...base,
      envProblem: ".env is writable by others",
      envPermissionWarning: null,
      stateErrors: ["first", "second"],
      serviceFileReport: [
        { level: "info", message: "Overrides in use." },
        { level: "warn", message: "An override is ignored." },
      ],
      integrationWarnings: ['Integration "x" is not loaded: changed'],
    });
    const byId = new Map(checks.map((c) => [c.id, c]));
    expect(byId.get("env.owner")).toMatchObject({
      status: "fail",
      message: ".env is writable by others",
    });
    expect(byId.get("env.mode")?.status).toBe("pass");
    expect(byId.get("deployment.state")?.message).toBe("first (2 problems)");
    expect(byId.get("service-files")).toMatchObject({
      status: "warn",
      message: "Overrides in use. An override is ignored.",
    });
    expect(byId.get("integrations.unloaded")?.status).toBe("warn");
    expect(byId.get("deployment.user")?.status).toBe("pass");
  });

  it("fails a stopped service without a reason and leaves out a row without a service id", () => {
    const checks = collectChecks({
      ...base,
      rows: [
        { Service: "api", State: "running", Health: "starting" },
        { Service: "osrm", State: "exited" },
        { Service: "motis-staging", State: "exited", stoppedReason: "runs only when needed" },
        { State: "running" },
      ],
    });
    expect(checks.filter((c) => c.id.startsWith("service.")).map((c) => [c.id, c.status])).toEqual([
      ["service.state:api", "pass"],
      ["service.health:api", "warn"],
      ["service.state:osrm", "fail"],
      ["service.health:osrm", "pass"],
      ["service.state:motis-staging", "pass"],
      ["service.health:motis-staging", "pass"],
    ]);
    expect(checks.find((c) => c.id === "service.state:motis-staging")?.message).toBe(
      "exited (runs only when needed)",
    );
  });

  it("warns about a logging value this release does not know", () => {
    expect(
      collectChecks({ ...base, containerLoggingValue: "journald" }).find(
        (c) => c.id === "logging.mode",
      ),
    ).toMatchObject({
      status: "warn",
      message:
        "OPENMAPX_CONTAINER_LOGGING=journald is not known to this release; Docker's daemon default applies",
    });
    expect(
      collectChecks({ ...base, containerLoggingValue: null }).find((c) => c.id === "logging.mode")
        ?.status,
    ).toBe("pass");
    expect(
      collectChecks({ ...base, containerLoggingValue: "daemon" }).find(
        (c) => c.id === "logging.mode",
      )?.status,
    ).toBe("pass");
    const passing = collectChecks(base).find((c) => c.id === "logging.mode");
    expect(diagnosticCheckSchema.safeParse(passing).success).toBe(true);
  });
});

describe("parseLogDrivers", () => {
  it("reads Docker's inspect lines by service, with or without max-size", () => {
    const drivers = parseLogDrivers(
      [
        "/openmapx-api json-file 10m",
        "/openmapx-web json-file ",
        "/openmapx-osrm local <no value>",
        "/gone x",
      ].join("\n"),
      new Map([
        ["openmapx-api", "api"],
        ["openmapx-web", "web"],
        ["openmapx-osrm", "osrm"],
      ]),
    );
    expect([...drivers]).toEqual([
      ["api", { driver: "json-file", maxSize: "10m" }],
      ["web", { driver: "json-file", maxSize: null }],
      ["osrm", { driver: "local", maxSize: null }],
    ]);
  });
});

describe("printCheckReport", () => {
  it("names the services that are down and not those that may be stopped", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const facts: CheckFacts = {
      ...base,
      rows: [
        { Service: "api", State: "running", Health: "healthy" },
        { Service: "motis-staging", State: "exited", stoppedReason: "runs only when needed" },
      ],
    };
    printCheckReport(facts, collectChecks(facts), { probe: false });
    expect(errors).not.toHaveBeenCalled();
    expect(output.mock.calls.flat().join("\n")).toContain("All running services look healthy.");

    facts.rows.push({ Service: "web", State: "exited" }, { Service: "osrm", State: "not created" });
    output.mockClear();
    printCheckReport(facts, collectChecks(facts), { probe: false });
    expect(errors.mock.calls.flat().join("\n")).toContain("Not running: web, osrm.");
    expect(output.mock.calls.flat().join("\n")).not.toContain("look healthy");
  });

  it("prints storage and logging problems as warnings, never with ✗", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const facts: CheckFacts = {
      ...base,
      rows: [{ Service: "api", State: "running", Health: "healthy" }],
      storage: criticalStorage,
      logDrivers: new Map([["api", { driver: "json-file", maxSize: null }]]),
      containerLoggingValue: "journald",
    };
    printCheckReport(facts, collectChecks(facts), { probe: false });
    const printed = errors.mock.calls.flat().map(String).join("\n");
    expect(printed).toContain("Storage data: 1.86 GB free of 93.13 GB (2 %)");
    expect(printed).toContain("Logging api: json-file without max-size");
    expect(printed).toContain("OPENMAPX_CONTAINER_LOGGING=journald is not known to this release");
    expect(printed).not.toContain("✗");
  });
});
