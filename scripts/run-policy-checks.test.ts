import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { POLICY_CHECKS, runPolicyChecks, TIMED_CHECKS } from "./run-policy-checks.mjs";

const rootPackage = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { scripts: Record<string, string> };

describe("policy check runner", () => {
  it("runs from check:policy and names only existing root scripts, once each", () => {
    expect(rootPackage.scripts["check:policy"]).toBe("node scripts/run-policy-checks.mjs");
    expect(new Set(POLICY_CHECKS).size).toBe(POLICY_CHECKS.length);
    for (const name of POLICY_CHECKS) expect(rootPackage.scripts, name).toHaveProperty(name);
    expect(POLICY_CHECKS).toEqual(expect.arrayContaining(TIMED_CHECKS));
  });

  it("runs every check after a failure and reports each failed one in list order", async () => {
    const ran: string[] = [];
    const failed = await runPolicyChecks(
      async (name) => {
        ran.push(name);
        // The first check ends last.
        if (name === "first") await new Promise((resolve) => setTimeout(resolve, 20));
        return name === "first" || name === "third" ? 1 : 0;
      },
      { checks: ["first", "second", "third", "fourth"], timed: [], concurrency: 4 },
    );
    expect(ran.sort()).toEqual(["first", "fourth", "second", "third"]);
    expect(failed).toEqual(["first", "third"]);
  });

  it("runs a timed check alone and never more checks at once than allowed", async () => {
    const running = new Set<string>();
    const together: string[][] = [];
    await runPolicyChecks(
      async (name) => {
        running.add(name);
        together.push([...running]);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running.delete(name);
        return 0;
      },
      { checks: ["first", "timed", "second", "third"], timed: ["timed"], concurrency: 2 },
    );
    expect(together[0]).toEqual(["timed"]);
    expect(together.slice(1).flat()).not.toContain("timed");
    expect(Math.max(...together.map((names) => names.length))).toBe(2);
  });

  it("reports nothing when every check passes", async () => {
    expect(
      await runPolicyChecks(() => 0, { checks: ["first", "second"], timed: [], concurrency: 1 }),
    ).toEqual([]);
  });
});
