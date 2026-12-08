import { describe, expect, it } from "vitest";
import { inspectListedContainers, isNoSuchContainerError } from "../container-inspection";

/** A failed Docker call as execa and execFile report it. */
function dockerFailure(stderr: string): Error {
  return Object.assign(
    Error(`Command failed with exit code 1: docker container inspect\n${stderr}`),
    {
      stderr,
      exitCode: 1,
    },
  );
}

/** `docker container inspect` over `existing`: Docker fails the whole call for one missing id. */
function engine(existing: Set<string>) {
  const calls: string[][] = [];
  const inspect = async (ids: readonly string[]) => {
    calls.push([...ids]);
    const missing = ids.filter((id) => !existing.has(id));
    if (missing.length > 0)
      throw dockerFailure(
        missing.map((id) => `Error response from daemon: No such container: ${id}`).join("\n"),
      );
    return `${ids.map((id) => `{"id":"${id}"}`).join("\n")}\n`;
  };
  return { calls, inspect };
}

describe("inspectListedContainers", () => {
  it("inspects every listed container in one call while all exist", async () => {
    const { calls, inspect } = engine(new Set(["a", "b"]));
    await expect(inspectListedContainers(["a", "b"], inspect)).resolves.toEqual({
      ids: ["a", "b"],
      output: '{"id":"a"}\n{"id":"b"}\n',
    });
    expect(calls).toEqual([["a", "b"]]);
  });

  it("leaves out a container removed after the listing instead of failing", async () => {
    const { calls, inspect } = engine(new Set(["a", "c"]));
    await expect(inspectListedContainers(["a", "b", "c"], inspect)).resolves.toEqual({
      ids: ["a", "c"],
      output: '{"id":"a"}\n{"id":"c"}',
    });
    expect(calls).toEqual([["a", "b", "c"], ["a"], ["b"], ["c"]]);
  });

  it("answers nothing when every listed container is gone, and nothing for no ids", async () => {
    const { inspect } = engine(new Set());
    await expect(inspectListedContainers(["a"], inspect)).resolves.toEqual({ ids: [], output: "" });
    await expect(inspectListedContainers([], inspect)).resolves.toEqual({ ids: [], output: "" });
  });

  it("throws any other failure of a container", async () => {
    const template = dockerFailure(
      'template parsing error: template: :1:39: executing "" at <.State.Health>: map has no entry for key "Health"',
    );
    await expect(
      inspectListedContainers(["a", "b"], async () => {
        throw template;
      }),
    ).rejects.toBe(template);
    const daemon = Error("Cannot connect to the Docker daemon");
    await expect(
      inspectListedContainers(["a", "b"], async (ids) => {
        if (ids.length > 1) throw dockerFailure("Error: No such container: b");
        throw daemon;
      }),
    ).rejects.toBe(daemon);
  });

  it("asks exists about a container whose failure does not say why, for a runner without Docker's errors", async () => {
    const existing = new Set(["a"]);
    const inspect = async (ids: readonly string[]) => {
      if (ids.some((id) => !existing.has(id))) throw Error("Contained process failed");
      return ids.map((id) => `{"id":"${id}"}`).join("\n");
    };
    const asked: string[] = [];
    const exists = async (id: string) => {
      asked.push(id);
      return existing.has(id);
    };
    await expect(inspectListedContainers(["a", "b"], inspect, exists)).resolves.toEqual({
      ids: ["a"],
      output: '{"id":"a"}',
    });
    expect(asked).toEqual(["b"]);
    await expect(inspectListedContainers(["a", "b"], inspect)).rejects.toThrow(
      "Contained process failed",
    );
    const broken = Error("Contained process failed");
    await expect(
      inspectListedContainers(
        ["a"],
        async () => {
          throw broken;
        },
        exists,
      ),
    ).rejects.toBe(broken);
  });
});

describe("isNoSuchContainerError", () => {
  it("reads Docker's missing-container messages from stderr or the message", () => {
    expect(isNoSuchContainerError(dockerFailure("Error: No such container: abc"))).toBe(true);
    expect(isNoSuchContainerError(Error("Error: No such object: openmapx-api"))).toBe(true);
    expect(isNoSuchContainerError(dockerFailure("Error: No such image: abc"))).toBe(false);
    expect(isNoSuchContainerError("No such container: abc")).toBe(false);
    expect(isNoSuchContainerError(null)).toBe(false);
  });
});
