import { describe, expect, it } from "vitest";
import { readContainerBindMounts } from "../container-mounts";

const A = "a".repeat(64);
const B = "b".repeat(64);

/** A runner whose `docker inspect` fails without Docker's output when a container is gone. */
function host(existing: Record<string, string>, listed = Object.keys(existing)) {
  return async (args: string[]): Promise<string> => {
    if (args[0] === "ps") {
      const filter = args.find((value) => value.startsWith("id="));
      if (!filter) return listed.join("\n");
      return Object.keys(existing)
        .filter((id) => id === filter.slice(3))
        .join("\n");
    }
    if (args[0] === "inspect") {
      const ids = args.slice(3);
      if (ids.some((id) => existing[id] === undefined)) throw Error("docker failed");
      return `${ids.map((id) => existing[id]).join("\n")}\n`;
    }
    throw Error(`Unexpected docker ${args.join(" ")}`);
  };
}

describe("readContainerBindMounts", () => {
  it("reads every container's bind sources", async () => {
    await expect(
      readContainerBindMounts(host({ [A]: "/openmapx-api\t/srv/a", [B]: "/openmapx-web" })),
    ).resolves.toEqual([
      { name: "openmapx-api", sources: ["/srv/a"] },
      { name: "openmapx-web", sources: [] },
    ]);
  });

  it("leaves out a container removed after the listing instead of answering it can't tell", async () => {
    await expect(
      readContainerBindMounts(host({ [A]: "/openmapx-api\t/srv/a" }, [A, B])),
    ).resolves.toEqual([{ name: "openmapx-api", sources: ["/srv/a"] }]);
  });

  it("can't tell when a container that still exists cannot be inspected", async () => {
    const docker = host({ [A]: "/openmapx-api\t/srv/a" }, [A, B]);
    await expect(
      readContainerBindMounts(async (args) =>
        args[0] === "ps" && args.includes(`id=${B}`) ? B : docker(args),
      ),
    ).resolves.toBeUndefined();
  });
});
