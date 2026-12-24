import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { useDateInput } from "./useDateInput";

function setup() {
  const onAccept = vi.fn();
  function Harness() {
    const [date, setDate] = useState("2026-12-12");
    const input = useDateInput({
      value: date,
      min: "2026-12-10",
      max: "2027-12-31",
      onAccept: (next) => {
        setDate(next);
        onAccept(next);
      },
    });
    return (
      <>
        <input type="date" aria-label="Date" {...input} />
        <button type="button" onClick={() => setDate("2026-12-20")}>
          20th
        </button>
      </>
    );
  }
  render(<Harness />);
  return { onAccept, input: screen.getByLabelText("Date") };
}

const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

it("keeps a date out of bounds while it is typed and accepts the one within them", () => {
  const { onAccept, input } = setup();
  type(input, "2026-12-02");
  expect(input).toHaveValue("2026-12-02");
  type(input, "2028-12-02");
  expect(input).toHaveValue("2028-12-02");
  type(input, "20270-12-02");
  expect(onAccept).not.toHaveBeenCalled();
  type(input, "2026-12-25");
  expect(onAccept.mock.calls).toEqual([["2026-12-25"]]);
});

it("shows the accepted date again when the field is left with none", () => {
  const { onAccept, input } = setup();
  type(input, "");
  expect(input).toHaveValue("");
  fireEvent.blur(input);
  expect(input).toHaveValue("2026-12-12");
  type(input, "2026-12-02");
  fireEvent.blur(input);
  expect(input).toHaveValue("2026-12-12");
  expect(onAccept).not.toHaveBeenCalled();
});

it("follows a date set from elsewhere", () => {
  const { input } = setup();
  type(input, "2026-12-02");
  fireEvent.click(screen.getByRole("button"));
  expect(input).toHaveValue("2026-12-20");
});
