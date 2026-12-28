import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shownDate } from "./store";

const current = { startDate: "2018-01-05", defaultDate: "2026-12-27" };
const ended = { startDate: "2000-02-24", defaultDate: "2026-12-02" };

describe("shownDate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-12-27T06:30:00Z");
  });
  afterEach(() => vi.useRealTimers());

  it("starts on the last day the product covers completely", () => {
    expect(shownDate(null, undefined)).toBe("2026-12-26");
    expect(shownDate(null, current)).toBe("2026-12-26");
    expect(shownDate(null, ended)).toBe("2026-12-01");
  });

  it("stays within the days of a product that has only one", () => {
    const single = { startDate: "2026-12-01", defaultDate: "2026-12-01" };
    expect(shownDate(null, single)).toBe("2026-12-01");
    expect(shownDate("2026-12-20", single)).toBe("2026-12-01");
  });

  it("shows the picked day where the product has it", () => {
    expect(shownDate("2026-12-27", current)).toBe("2026-12-27");
    expect(shownDate("2026-12-20", current)).toBe("2026-12-20");
    expect(shownDate("2026-12-20", undefined)).toBe("2026-12-20");
  });

  it("shows the nearest day a product has for a picked day it lacks", () => {
    expect(shownDate("2026-12-20", ended)).toBe("2026-12-01");
    expect(shownDate("2010-06-01", current)).toBe("2018-01-05");
  });
});
