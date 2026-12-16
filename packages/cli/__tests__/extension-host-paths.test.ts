import { describe, expect, it } from "vitest";
import { dockerHostPathProbe } from "../src/lib/extension-resources";

describe("the host directory probe", () => {
  const image = `sha256:${"e".repeat(64)}`;
  function probe(existing: string[], control = "/opt/openmapx/infra/docker") {
    const seen: Array<readonly string[]> = [];
    const exists = dockerHostPathProbe(async (_file, args) => {
      seen.push(args);
      if (args[1] === "inspect") return { stdout: `${image}\n`, stderr: "" };
      if (args[1] === "rm" || args[1] === "ls") return { stdout: "", stderr: "" };
      const mount = args[args.indexOf("--mount") + 1] ?? "";
      const source = /source=([^,]+)/.exec(mount)?.[1] ?? "";
      if (!existing.includes(source)) throw new Error("Contained process failed");
      return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
    }, control);
    return { exists, seen };
  }
  const signal = () => new AbortController().signal;

  it("asks Docker to bind the directory without starting anything, and removes the probe", async () => {
    const { exists, seen } = probe(["/opt/openmapx/infra/docker", "/srv/present"]);
    await expect(exists("/srv/present", signal())).resolves.toBe(true);
    await expect(exists("/srv/missing", signal())).resolves.toBe(false);
    const creates = seen.filter((args) => args[1] === "create");
    expect(creates.every((args) => args[2] === "--pull=never")).toBe(true);
    expect(creates.every((args) => args.includes("none") && args.includes("true"))).toBe(true);
    expect(creates.map((args) => args[args.indexOf("--mount") + 1])).toContain(
      "type=bind,source=/srv/present,target=/openmapx-probe,readonly",
    );
    expect(seen.filter((args) => args[1] === "rm")).toHaveLength(3);
    expect(seen.some((args) => args[0] === "run" || args[1] === "start")).toBe(false);
  });

  it("decides nothing when Docker cannot bind a directory the host has", async () => {
    const { exists } = probe([]);
    await expect(exists("/srv/present", signal())).rejects.toThrow(
      "Docker cannot check host directories",
    );
  });

  it("labels each probe container, so a leftover is recognisable", async () => {
    const { exists, seen } = probe(["/opt/openmapx/infra/docker", "/srv/present"]);
    await exists("/srv/present", signal());
    const creates = seen.filter((args) => args[1] === "create");
    expect(
      creates.every((args) => args[args.indexOf("--label") + 1] === "org.openmapx.probe=host-path"),
    ).toBe(true);
  });

  it("removes the probe container by its label when the check is aborted", async () => {
    const controller = new AbortController();
    const calls: Array<{ args: readonly string[]; aborted: boolean }> = [];
    const leftover = "a".repeat(64);
    const exists = dockerHostPathProbe(async (_file, args, options) => {
      calls.push({ args, aborted: options.signal.aborted });
      if (args[1] === "inspect") return { stdout: `${image}\n`, stderr: "" };
      if (args[1] === "ls") return { stdout: `${leftover}\n`, stderr: "" };
      if (args[1] === "rm") return { stdout: "", stderr: "" };
      const mount = args[args.indexOf("--mount") + 1] ?? "";
      if (mount.includes("/srv/slow")) {
        // Docker created the container, but the caller gave up first.
        controller.abort();
        throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
      }
      return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
    }, "/opt/openmapx/infra/docker");
    await expect(exists("/srv/slow", controller.signal)).rejects.toThrow();
    const labels = calls
      .filter(({ args }) => args[1] === "create")
      .map(({ args }) => args.find((a) => a.startsWith("org.openmapx.probe-id=")));
    expect(labels[1]).toBeDefined();
    expect(labels[1]).not.toBe(labels[0]);
    const cleanup = calls.filter(({ args }) => args[1] === "ls" || args[1] === "rm");
    expect(cleanup.map(({ args }) => args)).toContainEqual([
      "container",
      "ls",
      "--all",
      "--quiet",
      "--no-trunc",
      "--filter",
      `label=${labels[1]}`,
    ]);
    expect(cleanup.map(({ args }) => args)).toContainEqual(["container", "rm", "-f", leftover]);
    expect(cleanup.every(({ aborted }) => !aborted)).toBe(true);
  });

  it("treats an answer that is not a container id as a failure and removes by label", async () => {
    const seen: Array<readonly string[]> = [];
    const exists = dockerHostPathProbe(async (_file, args) => {
      seen.push(args);
      if (args[1] === "inspect") return { stdout: `${image}\n`, stderr: "" };
      if (args[1] === "ls" || args[1] === "rm") return { stdout: "", stderr: "" };
      return { stdout: "WARNING: something unexpected\n", stderr: "" };
    }, "/opt/openmapx/infra/docker");
    await expect(exists("/srv/present", signal())).rejects.toThrow(
      "Docker cannot check host directories",
    );
    expect(seen.some((args) => args[1] === "ls")).toBe(true);
  });

  it("refuses a source outside the host path grammar without asking Docker", async () => {
    const { exists, seen } = probe(["/opt/openmapx/infra/docker"]);
    await expect(exists("/srv/a,b", signal())).resolves.toBe(false);
    expect(seen).toEqual([]);
  });
});
