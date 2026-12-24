import { useSettingsStore } from "@openmapx/core";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { enterDateTime } from "@/test/dateTimeField";
import { DateTimeField } from "./DateTimeField";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

function Harness({
  initial = "",
  clearable = false,
  onChange,
}: {
  initial?: string;
  clearable?: boolean;
  onChange: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <DateTimeField
      label="Pickup"
      value={value}
      clearable={clearable}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

const group = () => screen.getByRole("group", { name: "Pickup" });
const dateInput = () => group().querySelector('input[type="date"]') as HTMLInputElement;

describe("DateTimeField", () => {
  afterEach(() => {
    useSettingsStore.setState({ timeFormat: "auto" });
    vi.useRealTimers();
  });

  it("shows a local date-time value in its two fields", () => {
    useSettingsStore.setState({ timeFormat: "24h" });
    render(<Harness initial="2026-07-04T09:30" onChange={vi.fn()} />);
    expect(dateInput().value).toBe("2026-07-04");
    expect(screen.getByDisplayValue("09:30")).toBeTruthy();
  });

  it("gives a local date-time value from the date and the picker", async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await enterDateTime(group(), "2026-07-04T18:05");
    expect(onChange).toHaveBeenLastCalledWith("2026-07-04T18:05");
  });

  it("starts a date picked before any time from the next five minutes", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 6, 4, 9, 31));
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.change(dateInput(), { target: { value: "2026-07-05" } });
    expect(onChange).toHaveBeenLastCalledWith("2026-07-05T09:35");
  });

  it("places a time picked before any date on today", async () => {
    useSettingsStore.setState({ timeFormat: "24h" });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 6, 4, 9, 31));
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await userEvent.click(screen.getByRole("textbox", { name: "timePicker.choose" }));
    await userEvent.click(screen.getByRole("button", { name: "timePicker.ok" }));
    expect(onChange).toHaveBeenLastCalledWith("2026-07-04T09:35");
  });

  it("keeps a time picked before any date in the future", async () => {
    useSettingsStore.setState({ timeFormat: "24h" });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 6, 4, 23, 57));
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    // The picker starts from midnight, which is the start of the next day.
    await userEvent.click(screen.getByRole("textbox", { name: "timePicker.choose" }));
    await userEvent.click(screen.getByRole("button", { name: "timePicker.ok" }));
    expect(onChange).toHaveBeenLastCalledWith("2026-07-05T00:00");
  });

  it.each([
    ["2026-07-04", "2026-07-04T23:59"],
    ["2026-07-05", "2026-07-05T00:00"],
  ])("starts %s from a time still to come just before midnight", (date, expected) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 6, 4, 23, 57));
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.change(dateInput(), { target: { value: date } });
    expect(onChange).toHaveBeenLastCalledWith(expected);
  });

  it("clears when clearable", async () => {
    const onChange = vi.fn();
    render(<Harness initial="2026-07-04T09:30" clearable onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: "common.clear" }));
    expect(onChange).toHaveBeenLastCalledWith("");
    expect(screen.queryByRole("button", { name: "common.clear" })).toBeNull();
  });

  it("keeps its value while part of the date is being typed again", () => {
    const onChange = vi.fn();
    render(<Harness initial="2026-07-04T18:05" clearable onChange={onChange} />);
    // The browser empties a date with a missing part and calls it bad input.
    const incomplete = vi.spyOn(dateInput().validity, "badInput", "get").mockReturnValue(true);
    fireEvent.change(dateInput(), { target: { value: "" } });
    fireEvent.blur(dateInput());
    expect(onChange).not.toHaveBeenCalled();
    expect(dateInput().value).toBe("2026-07-04");

    fireEvent.change(dateInput(), { target: { value: "" } });
    incomplete.mockReturnValue(false);
    fireEvent.change(dateInput(), { target: { value: "2026-07-05" } });
    expect(onChange.mock.calls).toEqual([["2026-07-05T18:05"]]);
  });

  it("clears once the date is left with every part removed", () => {
    const onChange = vi.fn();
    render(<Harness initial="2026-07-04T18:05" clearable onChange={onChange} />);
    const incomplete = vi.spyOn(dateInput().validity, "badInput", "get").mockReturnValue(true);
    fireEvent.change(dateInput(), { target: { value: "" } });
    // The value was empty already, so removing the last part reports no change.
    incomplete.mockReturnValue(false);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(dateInput());
    expect(onChange.mock.calls).toEqual([[""]]);
  });

  it("clears at once when the browser empties the whole date", () => {
    const onChange = vi.fn();
    render(<Harness initial="2026-07-04T18:05" clearable onChange={onChange} />);
    fireEvent.change(dateInput(), { target: { value: "" } });
    fireEvent.blur(dateInput());
    expect(onChange.mock.calls).toEqual([[""]]);
  });

  it("waits for all four digits of a year without any bounds", () => {
    const onChange = vi.fn();
    render(<Harness initial="2026-07-04T18:05" onChange={onChange} />);
    for (const typed of ["0002-07-04", "0020-07-04", "0202-07-04"]) {
      fireEvent.change(dateInput(), { target: { value: typed } });
      expect(dateInput().value).toBe(typed);
    }
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(dateInput(), { target: { value: "2027-07-04" } });
    expect(onChange.mock.calls).toEqual([["2027-07-04T18:05"]]);
  });

  it("keeps its value when the date is emptied and it is not clearable", () => {
    const onChange = vi.fn();
    render(<Harness initial="2026-07-04T09:30" onChange={onChange} />);
    fireEvent.change(dateInput(), { target: { value: "" } });
    expect(onChange).not.toHaveBeenCalled();
  });
});

it("gives only dates within its bounds, whatever is typed on the way", () => {
  const onChange = vi.fn();
  render(
    <DateTimeField
      label="Pickup"
      value="2026-12-12T09:30"
      onChange={onChange}
      minDate="2026-12-10"
      maxDate="2027-01-08"
    />,
  );
  expect(dateInput().min).toBe("2026-12-10");
  expect(dateInput().max).toBe("2027-01-08");
  for (const typed of ["2026-12-02", "0002-12-02", "2027-01-09"]) {
    fireEvent.change(dateInput(), { target: { value: typed } });
    expect(dateInput().value).toBe(typed);
  }
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(dateInput(), { target: { value: "2027-01-08" } });
  expect(onChange.mock.calls).toEqual([["2027-01-08T09:30"]]);
});
