import { useDirectionsStore } from "@openmapx/core";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useGlobalKeybindings } from "./useGlobalKeybindings";

function Page() {
  useGlobalKeybindings({ commands: [], isShortcutsDialogOpen: false });
  return (
    <>
      <button type="button" onKeyDown={(event) => event.preventDefault()}>
        Held stop
      </button>
      <button type="button">Other</button>
    </>
  );
}

const initial = useDirectionsStore.getState();
afterEach(() => {
  useDirectionsStore.setState(initial, true);
  vi.unstubAllGlobals();
});

it("closes the open panel with Escape unless a control already used the key", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  useDirectionsStore.setState({ isOpen: true });
  render(<Page />);

  fireEvent.keyDown(screen.getByText("Held stop"), { key: "Escape" });
  expect(useDirectionsStore.getState().isOpen).toBe(true);

  fireEvent.keyDown(screen.getByText("Other"), { key: "Escape" });
  expect(useDirectionsStore.getState().isOpen).toBe(false);
});
