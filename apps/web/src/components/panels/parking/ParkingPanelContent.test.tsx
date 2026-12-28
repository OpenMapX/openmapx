import { useDirectionsStore, useParkingStore, useSidebarStore } from "@openmapx/core";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, render, screen, userEvent, waitFor, within } from "@/test";
import { enterDateTime } from "@/test/dateTimeField";

const state = vi.hoisted(() => ({
  parked: [] as unknown[],
  vehicles: [] as unknown[],
  update: vi.fn(),
  clear: vi.fn(),
  reverse: vi.fn(),
}));

const share = vi.hoisted(() => ({ url: vi.fn(async () => "copied" as const) }));
vi.mock("@/lib/deepLink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deepLink")>()),
  shareUrl: share.url,
}));

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useParkedLocations: () => ({ data: state.parked }),
  useVehicles: () => ({ data: state.vehicles }),
  useUpdateParkedLocation: () => ({ mutate: state.update, isPending: false }),
  useClearParkedLocation: () => ({ mutate: state.clear, isPending: false }),
  useReverseGeocoding: state.reverse,
}));

vi.mock("next-intl", async () => {
  const mocked = (await import("@/test/intl")).mockNextIntl();
  return {
    ...mocked,
    useTranslations: (namespace?: string) => {
      const t = mocked.useTranslations(namespace);
      return Object.assign(
        (key: string, values?: { name?: string; duration?: string }) =>
          namespace === "parking" && key === "timeLeft"
            ? t(key) + ":" + values?.duration
            : namespace === "parking" && key === "forVehicle"
              ? t(key) + ":" + values?.name
              : t(key),
        t,
      );
    },
  };
});

import { ParkingPanelContent } from "./ParkingPanelContent";

const RECORD = {
  id: "p1",
  vehicleId: null,
  lat: 51.55,
  lng: 6.6,
  address: "Am Kuhteich 42",
  note: null,
  expiresAt: null,
  source: "manual",
  accuracyMeters: 8,
  savedAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

beforeEach(() => {
  state.reverse.mockClear();
  state.parked = [RECORD];
  state.vehicles = [];
  state.update.mockReset();
  state.clear.mockReset();
  share.url.mockClear();
  share.url.mockResolvedValue("copied" as const);
  useParkingStore.getState().reset();
  useSidebarStore.setState({ activeSidebarId: "parking", activeDetailId: null });
});

describe("ParkingPanelContent", () => {
  it("opens a fresh walk from the current location to the selected device pin", async () => {
    state.parked = [RECORD, { ...RECORD, id: "p2", lng: 6.7, note: "Private bay", address: null }];
    useParkingStore.setState({ selectedParkedId: "p2" });
    const directions = useDirectionsStore.getState();
    directions.openJourney({
      mode: "driving",
      avoidTolls: true,
      waypoints: [
        { coords: [8, 50], label: "Old start" },
        { coords: [9, 50], label: "Old stop" },
        { coords: [10, 50], label: "Old destination" },
      ],
    });
    render(<ParkingPanelContent />);
    await userEvent.click(screen.getByRole("button", { name: /parking.returnToVehicle/ }));
    expect(useSidebarStore.getState().activeSidebarId).toBe("directions");
    expect(useDirectionsStore.getState()).toMatchObject({
      isOpen: true,
      mode: "walking",
      avoidTolls: false,
      waypoints: [
        { coords: null, label: "" },
        { coords: [6.7, 51.55], label: "parking.title" },
      ],
    });
    directions.close();
  });

  it("closes instead of offering a different vehicle when the selected pin disappears", async () => {
    function Sidebar() {
      const active = useSidebarStore((s) => s.activeSidebarId);
      return active === "parking" ? <ParkingPanelContent /> : null;
    }
    state.parked = [RECORD, { ...RECORD, id: "p2", address: "Second garage" }];
    useParkingStore.getState().select("p2");
    const { rerender } = render(<Sidebar />);
    expect(screen.getByText("Second garage")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /parking.returnToVehicle/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /parking.changeLocation/ }));

    state.parked = [RECORD];
    rerender(<Sidebar />);
    expect(screen.queryByRole("button", { name: /parking.returnToVehicle/ })).toBeNull();
    expect(screen.queryByText("Am Kuhteich 42")).toBeNull();
    expect(useSidebarStore.getState().activeSidebarId).toBeNull();
    expect(useParkingStore.getState().picking).toBe(false);
  });

  it("shows the captured address and when it was saved", () => {
    render(<ParkingPanelContent />);
    expect(screen.getByText("Am Kuhteich 42")).toBeInTheDocument();
    expect(screen.getByText(/parking.savedWhen/)).toBeInTheDocument();
  });

  it("closes the sidebar when there is nothing to show", async () => {
    state.parked = [];
    render(<ParkingPanelContent />);
    await waitFor(() => expect(useSidebarStore.getState().activeSidebarId).toBeNull());
  });

  it("clears the record and closes", async () => {
    render(<ParkingPanelContent />);
    await userEvent.click(screen.getByRole("button", { name: /parking.clear/ }));
    expect(state.clear).toHaveBeenCalledWith("p1");
    expect(useSidebarStore.getState().activeSidebarId).toBeNull();
  });

  it("arms the map picker for Change location", async () => {
    render(<ParkingPanelContent />);
    await userEvent.click(screen.getByRole("button", { name: /parking.changeLocation/ }));
    expect(useParkingStore.getState().picking).toBe(true);
  });

  it("commits a picked coordinate and disarms", async () => {
    render(<ParkingPanelContent />);
    useParkingStore.getState().setPickedCoords([6.7, 51.6]);
    await waitFor(() =>
      expect(state.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: "p1", lat: 51.6, lng: 6.7, address: null }),
      ),
    );
    await waitFor(() => expect(useParkingStore.getState().pickedCoords).toBeNull());
  });

  it("does not request an address for a saved pin", () => {
    state.parked = [{ ...RECORD, address: null }];
    render(<ParkingPanelContent />);
    expect(state.reverse).not.toHaveBeenCalled();
  });

  it("marks an elapsed expiry as expired", () => {
    state.parked = [{ ...RECORD, expiresAt: new Date(Date.now() - 60_000).toISOString() }];
    render(<ParkingPanelContent />);
    expect(screen.getByText("parking.expired")).toBeInTheDocument();
  });

  it("uses localized units and floors the remaining minutes", () => {
    state.parked = [{ ...RECORD, expiresAt: new Date(Date.now() + 3_690_000).toISOString() }];
    render(<ParkingPanelContent />);
    const unit = (unit: string) =>
      new Intl.NumberFormat("en", { style: "unit", unit, unitDisplay: "short" }).format(1);
    expect(screen.getByText(/parking.timeLeft/)).toHaveTextContent(
      `${unit("hour")} ${unit("minute")}`,
    );
  });

  it("sets and clears the expiry from the date and time fields", async () => {
    vi.useFakeTimers({ now: new Date(2026, 6, 4, 9, 0), toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    render(<ParkingPanelContent />);
    await enterDateTime(screen.getByRole("group", { name: "parking.expires" }), "2026-07-04T18:05");
    expect(state.update).toHaveBeenLastCalledWith({
      id: "p1",
      expiresAt: new Date(2026, 6, 4, 18, 5).toISOString(),
    });

    state.parked = [{ ...RECORD, expiresAt: new Date(2026, 6, 4, 18, 5).toISOString() }];
    render(<ParkingPanelContent />);
    const [, withExpiry] = screen.getAllByRole("group", { name: "parking.expires" });
    if (!withExpiry) throw new Error("expected the second panel's expiry");
    await userEvent.click(within(withExpiry).getByRole("button", { name: "common.clear" }));
    expect(state.update).toHaveBeenLastCalledWith({ id: "p1", expiresAt: null });
  });

  it("names the vehicle when the record has one", () => {
    state.vehicles = [{ id: "v1", name: "Blue Golf", isDefault: true }];
    state.parked = [{ ...RECORD, vehicleId: "v1" }];
    render(<ParkingPanelContent />);
    expect(screen.getByText("parking.forVehicle:Blue Golf")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("lets a person with several vehicles say which one is parked", async () => {
    state.vehicles = [
      { id: "v1", name: "Blue Golf", isDefault: true },
      { id: "v2", name: "Motorcycle", isDefault: false },
    ];
    state.parked = [{ ...RECORD, vehicleId: "v1" }];
    render(<ParkingPanelContent />);
    const choice = screen.getByRole("combobox", { name: "parking.vehicle" });
    expect(choice).toHaveTextContent("Blue Golf");
    await userEvent.click(choice);
    await userEvent.click(screen.getByRole("option", { name: "Motorcycle" }));
    expect(state.update.mock.lastCall?.[0]).toEqual({ id: "p1", vehicleId: "v2" });
  });

  it("asks before a vehicle's other pin is replaced, and again when a pin changed meanwhile", async () => {
    state.vehicles = [
      { id: "v1", name: "Blue Golf", isDefault: true },
      { id: "v2", name: "Motorcycle", isDefault: false },
    ];
    state.parked = [RECORD];
    let asked = [RECORD, { ...RECORD, id: "p2" }];
    state.update.mockImplementation(({ agreed }, options) =>
      options.onSuccess(agreed === asked ? { ok: true } : { ok: false, asked }),
    );
    render(<ParkingPanelContent />);
    const question = () => screen.findByRole("dialog", { name: "parking.replaceTitle" });
    const choose = async () => {
      await userEvent.click(screen.getByRole("combobox", { name: "parking.vehicle" }));
      await userEvent.click(screen.getByRole("option", { name: "Motorcycle" }));
      return question();
    };
    const agree = async (dialog: HTMLElement) =>
      userEvent.click(within(dialog).getByRole("button", { name: "parking.replace" }));
    const agreed = () => state.update.mock.calls.map(([{ agreed }]) => agreed);

    await userEvent.click(within(await choose()).getByRole("button", { name: "common.cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(agreed()).toEqual([undefined]);

    const dialog = await choose();
    // Another tab moves the vehicle's spot before the answer.
    const seen = asked;
    asked = [RECORD, { ...RECORD, id: "p2", lat: 52 }];
    await agree(dialog);
    await agree(await question());
    expect(agreed()).toEqual([undefined, undefined, seen, asked]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says the link was copied when sharing falls back to the clipboard", async () => {
    render(<ParkingPanelContent />);
    await userEvent.click(screen.getByRole("button", { name: /parking.share/ }));
    expect(share.url).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("mapContextMenu.linkCopied")).toBeInTheDocument();
  });

  it("says sharing failed when neither share nor clipboard is available", async () => {
    share.url.mockResolvedValue("unavailable" as never);
    render(<ParkingPanelContent />);
    await userEvent.click(screen.getByRole("button", { name: /parking.share/ }));
    expect(await screen.findByText("mapContextMenu.shareFailed")).toBeInTheDocument();
  });

  describe("note", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const typeNote = (value: string) =>
      fireEvent.change(screen.getByRole("textbox", { name: "parking.note" }), {
        target: { value },
      });

    it("saves a note after the typing pause", () => {
      render(<ParkingPanelContent />);

      typeNote("Level 3, row F");
      expect(state.update).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(600);
      });

      expect(state.update).toHaveBeenCalledTimes(1);
      expect(state.update).toHaveBeenCalledWith({ id: "p1", note: "Level 3, row F" });
    });

    it("saves a note typed just before the panel closes", () => {
      const { unmount } = render(<ParkingPanelContent />);

      typeNote("Level 3, row F");
      act(() => {
        vi.advanceTimersByTime(599);
      });
      unmount();

      expect(state.update).toHaveBeenCalledTimes(1);
      expect(state.update).toHaveBeenCalledWith({ id: "p1", note: "Level 3, row F" });
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(state.update).toHaveBeenCalledTimes(1);
    });

    it("saves only the last text when several edits precede closing", () => {
      const { unmount } = render(<ParkingPanelContent />);

      typeNote("Lev");
      typeNote("Level 3");
      unmount();

      expect(state.update).toHaveBeenCalledTimes(1);
      expect(state.update).toHaveBeenCalledWith({ id: "p1", note: "Level 3" });
    });

    it("does not save the note again when closing after it was saved", () => {
      const { unmount } = render(<ParkingPanelContent />);
      typeNote("Level 3");
      act(() => {
        vi.advanceTimersByTime(600);
      });

      unmount();

      expect(state.update).toHaveBeenCalledTimes(1);
    });

    it("sends nothing when closing without typing", () => {
      const { unmount } = render(<ParkingPanelContent />);

      unmount();

      expect(state.update).not.toHaveBeenCalled();
    });

    it("stores an emptied note as none", () => {
      state.parked = [{ ...RECORD, note: "Level 3" }];
      const { unmount } = render(<ParkingPanelContent />);

      typeNote("  ");
      unmount();

      expect(state.update).toHaveBeenCalledWith({ id: "p1", note: null });
    });

    it("drops the waiting note when the record is cleared", () => {
      const { unmount } = render(<ParkingPanelContent />);
      typeNote("Level 3");

      fireEvent.click(screen.getByRole("button", { name: /parking.clear/ }));
      unmount();
      act(() => {
        vi.advanceTimersByTime(5_000);
      });

      expect(state.clear).toHaveBeenCalledWith("p1");
      expect(state.update).not.toHaveBeenCalled();
    });

    const noteField = () => screen.getByRole<HTMLInputElement>("textbox", { name: "parking.note" });
    const storedNoteChanges = (rerender: (ui: ReactElement) => void, note: string | null) =>
      act(() => {
        state.parked = [{ ...RECORD, note }];
        rerender(<ParkingPanelContent />);
      });

    it("keeps typing that continues while an earlier save is echoed back", () => {
      const { rerender } = render(<ParkingPanelContent />);
      act(() => noteField().focus());

      typeNote("a");
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(state.update).toHaveBeenLastCalledWith({ id: "p1", note: "a" });
      typeNote("ab"); // typed before the "a" refetch lands
      storedNoteChanges(rerender, "a");
      expect(noteField().value).toBe("ab");

      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(state.update).toHaveBeenLastCalledWith({ id: "p1", note: "ab" });
      typeNote("abc");
      storedNoteChanges(rerender, "ab");
      expect(noteField().value).toBe("abc");
    });

    it("keeps the focused field when a stale echo arrives after the last save", () => {
      const { rerender } = render(<ParkingPanelContent />);
      act(() => noteField().focus());

      typeNote("a");
      act(() => {
        vi.advanceTimersByTime(600);
      });
      typeNote("ab");
      act(() => {
        vi.advanceTimersByTime(600);
      }); // both sent, nothing queued
      storedNoteChanges(rerender, "a"); // late refetch of the first save
      expect(noteField().value).toBe("ab");
    });

    it("shows a note changed elsewhere while the field is not being edited", () => {
      const { rerender } = render(<ParkingPanelContent />);
      storedNoteChanges(rerender, "Level 3");
      expect(noteField().value).toBe("Level 3");
      storedNoteChanges(rerender, null); // cleared in another tab
      expect(noteField().value).toBe("");
    });

    it("loads the other record's note when the selection changes", () => {
      state.parked = [
        { ...RECORD, note: "Level 3" },
        { ...RECORD, id: "p2", note: "Street, blue sign" },
      ];
      const { rerender } = render(<ParkingPanelContent />);
      act(() => noteField().focus());
      typeNote("Level 3, row F");

      act(() => {
        useParkingStore.getState().select("p2");
        rerender(<ParkingPanelContent />);
      });
      expect(noteField().value).toBe("Street, blue sign");
    });
  });
});

describe("expiry date range", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    process.env.TZ = zone;
  });
  it("offers only days whose every minute is within the limit, across a clock change", async () => {
    process.env.TZ = "Europe/Berlin";
    const { expiryDateRange } = await import("./ParkingPanelContent");
    // 26 September 00:30 CEST; thirty days later is 25 October 23:30 CET.
    expect(expiryDateRange(Date.parse("2026-09-25T22:30:00Z"))).toEqual({
      minDate: "2026-09-26",
      maxDate: "2026-10-24",
    });
    // Just before midnight the thirtieth day ends within the limit.
    expect(expiryDateRange(Date.parse("2026-11-10T22:59:30Z")).maxDate).toBe("2026-12-10");
  });
});
