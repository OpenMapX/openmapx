import { beforeEach, expect, it, vi } from "vitest";
import { PROBE_IMAGE, probeRunningServices } from "../src/lib/check-facts";
import { dockerRun } from "../src/lib/docker";

vi.mock("../src/lib/docker", () => ({ dockerCompose: vi.fn(), dockerRun: vi.fn() }));

const order: string[] = [];
beforeEach(() => {
  order.length = 0;
  vi.mocked(dockerRun)
    .mockReset()
    .mockImplementation(async (args) => {
      order.push(`run ${args[args.indexOf(PROBE_IMAGE) + 4]}`);
      return { exitCode: 0, stdout: "ok", stderr: "" };
    });
});

const rows = [
  { Service: "api", State: "running", Health: "healthy" },
  { Service: "postgis", State: "running", Health: "healthy" },
  { Service: "valhalla", State: "running", Health: "" },
  { Service: "web", State: "exited" },
];

it("makes the probe image present once, before the first probe runs", async () => {
  const ensure = vi.fn(async () => {
    order.push("ensure");
  });
  const probes = await probeRunningServices(rows, "openmapx_openmapx", ensure);
  expect(ensure).toHaveBeenCalledOnce();
  expect(order[0]).toBe("ensure");
  expect(order.filter((step) => step.startsWith("run"))).toHaveLength(2);
  expect([...probes.keys()].sort()).toEqual(["api", "valhalla"]);
  expect(vi.mocked(dockerRun).mock.calls.every(([args]) => args.includes(PROBE_IMAGE))).toBe(true);
});

it("fails every probe with the pull's reason and runs none when the image cannot be pulled", async () => {
  const ensure = vi.fn(async () => {
    throw new Error(`The image ${PROBE_IMAGE} could not be pulled: manifest unknown`);
  });
  const probes = await probeRunningServices(rows, "openmapx_openmapx", ensure);
  expect(dockerRun).not.toHaveBeenCalled();
  expect(ensure).toHaveBeenCalledOnce();
  const detail = `probe image unavailable: The image ${PROBE_IMAGE} could not be pulled: manifest unknown`;
  expect(Object.fromEntries(probes)).toEqual({
    api: { status: "fail", detail },
    valhalla: { status: "fail", detail },
  });
});

it("pulls nothing when no running service has a probe", async () => {
  const ensure = vi.fn(async () => {});
  const probes = await probeRunningServices(
    [{ Service: "postgis", State: "running", Health: "healthy" }],
    "openmapx_openmapx",
    ensure,
  );
  expect(ensure).not.toHaveBeenCalled();
  expect(probes.size).toBe(0);
});
