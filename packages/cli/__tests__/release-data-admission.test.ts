import { beforeEach, describe, expect, it, vi } from "vitest";
import { releaseDataAdmission, restoreInterruptedPostgis } from "../src/lib/release-data-admission";

const mocks = vi.hoisted(() => ({
  inventory: vi.fn(),
  current: vi.fn(),
  docker: vi.fn(),
}));
vi.mock("../src/release-helper/plan", () => ({ stackContainers: mocks.inventory }));
vi.mock("../src/release-helper/render", () => ({ helperDocker: mocks.docker }));
vi.mock("../src/lib/host-release-fence", () => ({ hostReleaseFence: {} }));
vi.mock("../src/lib/host-apply-staging", () => ({}));
vi.mock("@openmapx/core/server", () => ({
  services: {
    CORE_SERVICE_ID: { postgis: "postgis" },
    currentConfigurationGeneration: mocks.current,
    configurationGenerationComposeFile: (dir: string, generation: string) =>
      `${dir}/${generation}/compose.yml`,
    stackComposeArgs: ({ composePath }: { composePath: string }) => ["compose", "-f", composePath],
  },
}));

describe("interrupted PostGIS replacement", () => {
  const instance = { serviceId: "postgis", containerId: "c".repeat(64), revisionId: "old" };
  const recover = (signal = new AbortController().signal) =>
    restoreInterruptedPostgis("/infra", "old", "new", signal, () => {});
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.current.mockReturnValue("new");
    mocks.inventory.mockResolvedValue([]);
    mocks.docker.mockResolvedValue("");
  });
  it.each(["missing", "exited", "created"] as const)(
    "starts only a %s PostGIS from the recorded generation, without pulling or replacing",
    async (status) => {
      if (status !== "missing") {
        mocks.inventory.mockResolvedValue([instance]);
        mocks.docker.mockResolvedValueOnce(status);
      }
      await recover();
      expect(mocks.docker).toHaveBeenLastCalledWith([
        "compose",
        "-f",
        "/infra/new/compose.yml",
        "up",
        "-d",
        "--no-deps",
        "--no-recreate",
        "--pull",
        "never",
        "--wait",
        "--wait-timeout",
        "90",
        "postgis",
      ]);
    },
  );
  it("leaves a running database alone, including one that will refuse fence verification", async () => {
    mocks.inventory.mockResolvedValue([instance]);
    mocks.docker.mockResolvedValueOnce("running");
    await recover();
    expect(mocks.docker).toHaveBeenCalledOnce();
    expect(mocks.docker.mock.calls[0]?.[0]).toContain("inspect");
  });
  it("refuses ambiguous or foreign containers without a database command", async () => {
    mocks.inventory
      .mockResolvedValueOnce([instance, instance])
      .mockRejectedValueOnce(Error("another installation"));
    await expect(recover()).rejects.toThrow("more than one");
    await expect(recover()).rejects.toThrow("another installation");
    // At most a read of the containers it names.
    for (const [args] of mocks.docker.mock.calls)
      expect((args as string[]).slice(0, 2)).toEqual(["container", "inspect"]);
  });
  const leftover = { serviceId: "postgis", containerId: "a".repeat(64), revisionId: "old" };
  const replacement = { serviceId: "postgis", containerId: "b".repeat(64), revisionId: "new" };
  const named = `Found more than one PostGIS container: aaaaaaaaaaaa aaaaaaaaaaaa_openmapx-postgis-1 (exited, configuration old), bbbbbbbbbbbb openmapx-postgis-1 (created, configuration new). Check each container's Compose project, configuration and database volume with docker container inspect. Retry only after confirming that a single container owns this installation's database.`;
  it("names each PostGIS container, its state and its configuration when there are several", async () => {
    mocks.inventory.mockResolvedValue([leftover, replacement]);
    mocks.docker.mockResolvedValue(
      `${"a".repeat(64)} /aaaaaaaaaaaa_openmapx-postgis-1 exited\n${"b".repeat(64)} /openmapx-postgis-1 created\n`,
    );
    await expect(recover()).rejects.toThrow(named);
    await expect(
      releaseDataAdmission.verify({ rootDir: "/root", updateId: "u", manifestDigest: "d" }),
    ).rejects.toThrow(named);
    expect(mocks.inventory).toHaveBeenLastCalledWith("/root/infra/docker");
    expect(mocks.docker).toHaveBeenCalledWith([
      "container",
      "inspect",
      "--format",
      "{{.Id}} {{.Name}} {{.State.Status}}",
      "a".repeat(64),
      "b".repeat(64),
    ]);
    for (const [args] of mocks.docker.mock.calls)
      expect((args as string[]).slice(0, 2)).toEqual(["container", "inspect"]);
  });
  it("still names the PostGIS containers when Docker cannot inspect them", async () => {
    mocks.inventory.mockResolvedValue([leftover, replacement]);
    mocks.docker.mockRejectedValue(Error("daemon gone"));
    await expect(recover()).rejects.toThrow(
      "Found more than one PostGIS container: aaaaaaaaaaaa (configuration old), bbbbbbbbbbbb (configuration new).",
    );
  });
  it("refuses a generation from another update or cancellation before starting PostGIS", async () => {
    mocks.current.mockReturnValueOnce("other");
    await expect(recover()).rejects.toThrow("generation");
    await expect(recover(AbortSignal.abort())).rejects.toThrow();
    expect(mocks.docker).not.toHaveBeenCalled();
  });
  it("rechecks the generation after looking up the containers", async () => {
    mocks.current.mockReturnValueOnce("new").mockReturnValueOnce("old");
    await expect(recover()).rejects.toThrow("generation changed");
    expect(mocks.docker).not.toHaveBeenCalled();
  });
  it.each(["paused", "restarting", "dead", ""])(
    "leaves a container with status %j alone",
    async (status) => {
      mocks.inventory.mockResolvedValue([instance]);
      mocks.docker.mockResolvedValueOnce(status);
      await expect(recover()).rejects.toThrow("unexpected state");
      expect(mocks.docker).toHaveBeenCalledOnce();
      expect(mocks.docker.mock.calls[0]?.[0]).toContain("inspect");
    },
  );
});
