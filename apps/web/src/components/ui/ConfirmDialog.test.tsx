// @vitest-environment jsdom

import en from "@openmapx/i18n/locales/en.json";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithIntl } from "@/test/intl";
import { ConfirmDialog } from "./ConfirmDialog";

function show(props: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  return renderWithIntl(
    <ConfirmDialog
      open
      title="Delete “Summer trip”?"
      message="This cannot be undone."
      confirmLabel="Delete"
      confirmColor="error"
      onConfirm={onConfirm}
      onCancel={onCancel}
      {...props}
    />,
    { messages: { common: en.common } },
  ).then(() => ({ onConfirm, onCancel }));
}

describe("ConfirmDialog", () => {
  it("is named after the item and starts on Cancel, before the action", async () => {
    await show();
    const dialog = screen.getByRole("dialog", { name: "Delete “Summer trip”?" });
    expect(dialog).toHaveAccessibleDescription("This cannot be undone.");
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Cancel",
      "Delete",
    ]);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("stays open and refuses input while the action runs", async () => {
    const { onCancel } = await show({ loading: true });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
  });

  it("shows why the action failed", async () => {
    await show({ error: "The list could not be deleted." });
    expect(screen.getByRole("alert")).toHaveTextContent("The list could not be deleted.");
  });
});
