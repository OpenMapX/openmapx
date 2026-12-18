import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

const image = process.env.OPENMAPX_TEST_CLI_IMAGE ?? "";
it.skipIf(!image)("ships the host CLI without an exposed listener", () => {
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" });
  const config = JSON.parse(docker("image", "inspect", "--format", "{{json .Config}}", image));
  expect(config.ExposedPorts ?? {}).toEqual({});
  expect(config.Cmd).toEqual(["node", "dist/cli.mjs"]);
  expect(
    docker("run", "--rm", "--network", "none", image, "node", "dist/cli.mjs", "--help"),
  ).toContain("openmapx");
});
