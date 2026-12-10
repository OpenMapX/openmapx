import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  queries: [] as string[],
  results: [] as unknown[][],
}));

vi.mock("./db/index", () => {
  const sql = (strings: TemplateStringsArray) => {
    state.queries.push(strings.join("?").replace(/\s+/g, " ").trim());
    const next = state.results.shift();
    return next ? Promise.resolve(next) : Promise.reject(new Error("unexpected query"));
  };
  sql.end = vi.fn(async () => {});
  return { sql, openMigrationSession: vi.fn() };
});
vi.mock("./db/migration-runner", () => ({ startMigrations: vi.fn() }));

describe("the one-off migration", () => {
  const listeners = {
    SIGTERM: process.listeners("SIGTERM"),
    SIGINT: process.listeners("SIGINT"),
  };

  afterEach(() => {
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      for (const listener of process.listeners(signal))
        if (!listeners[signal].includes(listener)) process.off(signal, listener);
    vi.restoreAllMocks();
  });

  it("refuses to migrate while a restore awaits its erasure replay", async () => {
    state.results.push([{ present: true }], [{ "?column?": 1 }]);
    const exited = Promise.withResolvers<number | undefined>();
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exited.resolve(code);
    }) as never);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await import("./migrate");

    expect(await exited.promise).toBe(1);
    const { startMigrations } = await import("./db/migration-runner");
    expect(startMigrations).not.toHaveBeenCalled();
    expect(state.queries).toEqual([
      "SELECT to_regclass('public.restore_replay_pending') IS NOT NULL AS present",
      "SELECT 1 FROM public.restore_replay_pending LIMIT 1",
    ]);
  });
});
