import type { ApiClient } from "@openmapx/core";
import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useAdminMutationOwner } from "./useAdminMutationOwner";

const client = {} as ApiClient;

it("retires an owner captured before an A to B to A origin change", () => {
  const view = renderHook(({ identity }) => useAdminMutationOwner(client, identity), {
    initialProps: { identity: "https://admin.example" },
  });
  const first = view.result.current;
  expect(first.active).toBe(true);
  view.rerender({ identity: "https://other.example" });
  expect(first.active).toBe(false);
  view.rerender({ identity: "https://admin.example" });
  // A late acknowledgement captured under the first A must not touch the new A view.
  expect(first.active).toBe(false);
  expect(view.result.current).not.toBe(first);
  expect(view.result.current.active).toBe(true);
});

it("keeps one owner across renders with the same client and origin, and retires it on unmount", () => {
  const view = renderHook(() => useAdminMutationOwner(client, "https://admin.example"));
  const first = view.result.current;
  view.rerender();
  expect(view.result.current).toBe(first);
  view.unmount();
  expect(first.active).toBe(false);
});
