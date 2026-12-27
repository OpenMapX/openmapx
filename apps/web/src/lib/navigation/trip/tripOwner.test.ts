import { expect, it, vi } from "vitest";

type Lookup = { data: unknown; isPending: boolean; error?: unknown };

const session = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    value: { data: null, isPending: true } as Lookup,
    listeners,
    listen(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  authClient: { $store: { atoms: { session } } },
}));

import { knownOwner } from "./tripOwner";

function answer(value: Lookup) {
  session.value = value;
  for (const listener of [...session.listeners]) listener();
}

it("tells who is signed in with the first answer that names somebody or nobody", async () => {
  const told = vi.fn();
  const first = knownOwner().then(told);
  answer({ data: null, isPending: false, error: { status: 0 } });
  answer({ data: null, isPending: true });
  await Promise.resolve();
  expect(told).not.toHaveBeenCalled();

  answer({ data: { user: { id: "a" } }, isPending: false });
  await first;
  expect(told).toHaveBeenCalledWith("a");
  expect(session.listeners.size).toBe(0);

  answer({ data: null, isPending: false });
  await expect(knownOwner()).resolves.toBeNull();
  expect(session.listeners.size).toBe(0);
});
