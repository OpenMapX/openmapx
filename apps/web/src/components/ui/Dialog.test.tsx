// @vitest-environment jsdom

import { HISTORY_STATE_KEY } from "@openmapx/core";
import { act, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetBackNavigationForTests } from "@/lib/backNavigation";
import { settleHistory } from "@/test/history";
import Dialog from "./Dialog";

function depth(): number {
  return window.history.state?.[HISTORY_STATE_KEY]?.depth ?? 0;
}

async function settled(): Promise<void> {
  await act(settleHistory);
}

function Harness({ onClose }: { onClose?: (reason: string) => void }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(false)}>
        done
      </button>
      <Dialog
        open={open}
        onClose={(_event, reason) => {
          onClose?.(reason);
          setOpen(false);
        }}
      >
        <p>content</p>
      </Dialog>
    </>
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  resetBackNavigationForTests();
});

describe("Dialog", () => {
  it("closes on Back the way Escape closes it", async () => {
    const onClose = vi.fn();
    const view = render(<Harness onClose={onClose} />);
    expect(depth()).toBe(1);

    await act(async () => {
      window.history.back();
    });
    await settled();

    expect(onClose).toHaveBeenCalledWith("escapeKeyDown");
    await waitFor(() => expect(view.queryByText("content")).toBeNull());
    expect(depth()).toBe(0);
  });

  it("leaves history alone when closed by its own controls, and the next Back steps past it", async () => {
    window.history.pushState(null, "", "/elsewhere");
    window.history.pushState(null, "", "/");
    resetBackNavigationForTests();
    const view = render(<Harness />);
    expect(depth()).toBe(1);

    act(() => view.getByText("done").click());
    await settled();
    // No traversal of its own: one could cancel a page navigation in flight.
    expect(depth()).toBe(1);

    window.history.back();
    await settled();
    expect(window.location.pathname).toBe("/elsewhere");
  });

  it("adds no entry for a dialog nobody can close", () => {
    render(
      <Dialog open>
        <p>content</p>
      </Dialog>,
    );
    expect(depth()).toBe(0);
  });

  it("lets nothing through while it is busy, and closes on Back afterwards", async () => {
    const onClose = vi.fn();
    const view = (busy: boolean) => (
      <Dialog open onClose={onClose} busy={busy}>
        <p>content</p>
      </Dialog>
    );
    const { rerender } = render(view(true));
    for (let press = 0; press < 2; press += 1) {
      await act(async () => {
        window.history.back();
      });
      await settled();
      expect(onClose).not.toHaveBeenCalled();
      // The entry is back, so the next Back does not reach what is underneath.
      expect(depth()).toBe(1);
    }
    rerender(view(false));
    await act(async () => {
      window.history.back();
    });
    await settled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("asks again on every Back when the answer is to keep going", async () => {
    function Editor() {
      const [asking, setAsking] = useState(false);
      return (
        <Dialog open onClose={() => setAsking(true)} asking={asking}>
          <p>draft</p>
          <Dialog open={asking} onClose={() => setAsking(false)}>
            <button type="button" onClick={() => setAsking(false)}>
              keep editing
            </button>
          </Dialog>
        </Dialog>
      );
    }
    const view = render(<Editor />);
    for (let round = 0; round < 2; round += 1) {
      await act(async () => {
        window.history.back();
      });
      await settled();
      act(() => view.getByText("keep editing").click());
      await waitFor(() => expect(view.queryByText("keep editing")).toBeNull());
      await settled();
      expect(view.getByText("draft")).toBeInTheDocument();
    }
  });
});
