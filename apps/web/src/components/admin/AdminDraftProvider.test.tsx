import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

import { allowAdminDocumentExit } from "@/lib/admin/adminDocumentExit";
import {
  useAdminDraftAuthority,
  useAdminDraftCount,
  useAdminDraftExit,
} from "@/lib/admin/adminDraftContext";
import { useAdminDraft } from "@/lib/admin/useAdminDraft";
import { AdminDraftProvider } from "./AdminDraftProvider";
import { AdminDraftSummary } from "./AdminDraftSummary";

const baseline = { label: "saved", password: "never" };
function Form({
  resumeHref = "/admin/settings/email?field=email.fromAddress",
}: {
  resumeHref?: string;
}) {
  const draft = useAdminDraft({
    id: "sample",
    resumeLinks: { label: resumeHref },
    baseline,
    editableKeys: ["label"],
    signature: "v1",
  });
  return (
    <>
      <input
        aria-label="Label"
        value={String(draft.values.label)}
        onChange={(e) => draft.setValues({ ...draft.values, label: e.target.value })}
      />
      <button type="button" onClick={() => draft.discard()}>
        Discard
      </button>
    </>
  );
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const exit = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
it("retains only ordinary allowlisted values across tab and soft map navigation", () => {
  const view = (show: boolean) => (
    <AdminDraftProvider>{show ? <Form /> : <div>Map</div>}</AdminDraftProvider>
  );
  const { rerender } = render(view(true));
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: "draft" } });
  rerender(view(false));
  expect(exit()).toBe(true);
  rerender(view(true));
  expect(screen.getByLabelText("Label")).toHaveValue("draft");
  fireEvent.click(screen.getByText("Discard"));
  expect(exit()).toBe(false);
});
it("can discard an orphaned draft from the shell after its form disappears", async () => {
  function Summary() {
    const count = useAdminDraftCount();
    const discard = useAdminDraftExit();
    return (
      <button type="button" onClick={() => void discard("Discard all drafts")}>
        {count} drafts
      </button>
    );
  }
  const view = (show: boolean) => (
    <AdminDraftProvider>
      <Summary />
      {show && <Form />}
    </AdminDraftProvider>
  );
  const { rerender } = render(view(true));
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: "orphaned edit" } });
  rerender(view(false));
  fireEvent.click(screen.getByRole("button", { name: "1 drafts" }));
  fireEvent.click(screen.getByRole("button", { name: "Stay" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(exit()).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "1 drafts" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard and continue" }));
  expect(await screen.findByRole("button", { name: "0 drafts" })).toBeInTheDocument();
  expect(exit()).toBe(false);
});
it("bypasses only the immediate download and restores warning for later real exits", () => {
  render(
    <AdminDraftProvider>
      <Form />
    </AdminDraftProvider>,
  );
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: "draft" } });
  allowAdminDocumentExit("download");
  expect(exit()).toBe(false);
  expect(exit()).toBe(true);
  const reset = allowAdminDocumentExit("download");
  reset();
  expect(exit()).toBe(true);
  vi.useFakeTimers();
  allowAdminDocumentExit("download");
  vi.advanceTimersByTime(1100);
  expect(exit()).toBe(true);
});

function ManyForm({ id }: { id: string }) {
  const draft = useAdminDraft({
    id,
    baseline: { label: "saved" },
    editableKeys: ["label"],
    signature: "v1",
  });
  return (
    <input
      aria-label={id}
      value={String(draft.values.label)}
      onChange={(event) =>
        draft.setValues((previous) => ({ ...previous, label: event.target.value }))
      }
    />
  );
}
it("still accepts an edit after an old clean entry is evicted from the cache", () => {
  render(
    <AdminDraftProvider>
      {Array.from({ length: 40 }, (_, id) => `form-${id}`).map((id) => (
        <ManyForm key={id} id={id} />
      ))}
    </AdminDraftProvider>,
  );
  fireEvent.change(screen.getByLabelText("form-0"), { target: { value: "edited after eviction" } });
  expect(screen.getByLabelText("form-0")).toHaveValue("edited after eviction");
  expect(exit()).toBe(true);
});

function OptionalField() {
  const draft = useAdminDraft({
    id: "optional",
    baseline: { x: undefined },
    editableKeys: ["x"],
    signature: "v1",
  });
  return (
    <input
      aria-label="Optional"
      value={String(draft.values.x ?? "")}
      onChange={(event) => draft.setValues({ x: event.target.value })}
    />
  );
}
it("retains an edited optional field whose baseline was undefined", () => {
  render(
    <AdminDraftProvider>
      <OptionalField />
    </AdminDraftProvider>,
  );
  fireEvent.change(screen.getByLabelText("Optional"), { target: { value: "a" } });
  expect(screen.getByLabelText("Optional")).toHaveValue("a");
  expect(exit()).toBe(true);
});

it("does not notify authority consumers for ordinary keystrokes", () => {
  let renders = 0;
  function Authority() {
    useAdminDraftAuthority();
    renders++;
    return <span>Authority</span>;
  }
  render(
    <AdminDraftProvider>
      <Form />
      <Authority />
    </AdminDraftProvider>,
  );
  const before = renders;
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: "ordinary edit" } });
  expect(renders).toBe(before);
});

it("does not turn a non-admin draft destination into a link", async () => {
  render(
    <AdminDraftProvider>
      <AdminDraftSummary />
      <Form resumeHref="https://example.test/admin/settings/email" />
    </AdminDraftProvider>,
  );
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: "edited" } });
  fireEvent.click(screen.getByRole("button", { name: "1 draft" }));
  const unavailable = await screen.findByRole("menuitem", { name: "Editor unavailable" });
  expect(unavailable).toHaveAttribute("aria-disabled", "true");
  expect(unavailable).not.toHaveAttribute("href");
});

it("reviews a draft without exposing its value or requesting discard until explicitly chosen", async () => {
  render(
    <AdminDraftProvider>
      <AdminDraftSummary />
      <Form />
    </AdminDraftProvider>,
  );
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: "local value" } });
  fireEvent.click(screen.getByRole("button", { name: "1 draft" }));
  expect(await screen.findByRole("menuitem", { name: "Email" })).toHaveAttribute(
    "href",
    "/admin/settings/email?field=email.fromAddress",
  );
  expect(screen.getByRole("menu")).not.toHaveTextContent("local value");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: /Discard all drafts/ }));
  expect(await screen.findByRole("dialog")).toBeVisible();
  expect(screen.getByDisplayValue("local value")).toBeInTheDocument();
});
