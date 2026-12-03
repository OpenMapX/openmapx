import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@/test";
import { PurgeExtensionDataDialog, UninstallExtensionDialog } from "./UninstallExtensionDialog";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

afterEach(cleanup);

const confirmButton = (name: RegExp) => screen.getByRole("button", { name });

describe("UninstallExtensionDialog", () => {
  it("has no default choice and sends the chosen one", () => {
    const onConfirm = vi.fn();
    render(
      <UninstallExtensionDialog
        open
        name="Maps"
        pendingErasures={0}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );
    const keep = screen.getByRole("radio", { name: /^Keep data/ });
    const remove = screen.getByRole("radio", { name: /^Remove data/ });
    expect(
      screen.getByText(/Only an extension with the same id can use them again\./),
    ).toBeInTheDocument();
    expect(keep).not.toBeChecked();
    expect(remove).not.toBeChecked();
    expect(confirmButton(/^Uninstall/)).toBeDisabled();

    fireEvent.click(remove);
    expect(confirmButton(/^Uninstall and delete data/)).toBeDisabled();
    fireEvent.click(
      screen.getByRole("checkbox", { name: /I understand that this data is deleted/ }),
    );
    fireEvent.click(confirmButton(/^Uninstall and delete data/));
    expect(onConfirm).toHaveBeenCalledWith("remove");
  });

  it("keeps the data without asking for the deletion acknowledgement", () => {
    const onConfirm = vi.fn();
    render(
      <UninstallExtensionDialog
        open
        name="Maps"
        pendingErasures={0}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: /^Keep data/ }));
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(confirmButton(/^Uninstall$/));
    expect(onConfirm).toHaveBeenCalledWith("keep");
  });

  it("says exactly what removing deletes and what stays", () => {
    render(
      <UninstallExtensionDialog
        open
        name="Maps"
        pendingErasures={0}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: /^Remove data/ }));
    expect(
      screen.getByText(
        "Deleted: its containers, its database roles and schemas with its own tables, its volumes, its settings and its generated secrets.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Not deleted: backups made before now, and the audit trail."),
    ).toBeInTheDocument();
  });

  it("drops the acknowledgement when the choice changes back and forth", () => {
    const onConfirm = vi.fn();
    render(
      <UninstallExtensionDialog
        open
        name="Maps"
        pendingErasures={0}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: /^Remove data/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /I understand/ }));
    fireEvent.click(screen.getByRole("radio", { name: /^Keep data/ }));
    fireEvent.click(screen.getByRole("radio", { name: /^Remove data/ }));
    expect(screen.getByRole("checkbox", { name: /I understand/ })).not.toBeChecked();
    expect(confirmButton(/^Uninstall and delete data/)).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("starts without a choice each time it opens", async () => {
    const dialog = (open: boolean) => (
      <UninstallExtensionDialog
        open={open}
        name="Maps"
        pendingErasures={0}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />
    );
    const { rerender } = render(dialog(true));
    fireEvent.click(screen.getByRole("radio", { name: /^Remove data/ }));
    rerender(dialog(false));
    rerender(dialog(true));
    expect(await screen.findByRole("radio", { name: /^Remove data/ })).not.toBeChecked();
  });

  it("blocks keep-data while erasures are pending", () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <UninstallExtensionDialog
        open
        name="Maps"
        pendingErasures={2}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("radio", { name: /Keep data/ })).toBeDisabled();
    expect(
      screen.getByText(
        /2 erasure requests for this extension's data have not been carried out yet/,
      ),
    ).toBeInTheDocument();
  });

  it("sends nothing while a request is on its way", () => {
    const onConfirm = vi.fn();
    render(
      <UninstallExtensionDialog
        open
        busy
        name="Maps"
        pendingErasures={0}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: /^Keep data/ }));
    expect(confirmButton(/^Uninstall$/)).toBeDisabled();
  });
});

describe("PurgeExtensionDataDialog", () => {
  it("asks for the same acknowledgement before deleting kept data", () => {
    const onConfirm = vi.fn();
    render(<PurgeExtensionDataDialog open name="maps" onConfirm={onConfirm} onClose={vi.fn()} />);
    expect(
      screen.getByText(
        "Deleted: its database roles and schemas with its own tables, its volumes, its settings and its generated secrets.",
      ),
    ).toBeInTheDocument();
    const confirm = screen.getByRole("button", { name: "Delete data" });
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: /I understand/ }));
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
