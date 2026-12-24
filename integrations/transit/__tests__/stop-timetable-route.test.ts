import {
  createMockIntegrationContext,
  createRecordingReply,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import { withAttribution } from "@openmapx/mobility-core/result";
import { describe, expect, it, vi } from "vitest";
import type { TransitOrchestrator } from "../orchestrator.js";
import { createStopHandlers } from "../routes/stops.js";

const getStopTimetable = vi.fn(async () => withAttribution([], [], freshnessNow()));

async function timetable(date: string) {
  getStopTimetable.mockClear();
  const { reply, result } = createRecordingReply();
  const handlers = createStopHandlers(createMockIntegrationContext(), {
    getStopTimetable,
  } as unknown as TransitOrchestrator);
  await handlers.timetable(
    { ...routeRequest({ query: { date } }), params: { id: "a:stop" } },
    reply,
  );
  return result;
}

describe("GET /stops/:id/timetable", () => {
  it("asks for the day it was given", async () => {
    expect((await timetable("2028-02-29")).status).toBe(200);
    expect(getStopTimetable).toHaveBeenCalledWith("a:stop", "2028-02-29");
  });

  it.each(["2026-02-30", "2026-13-01", "2026-2-3", "today"])("refuses %s", async (date) => {
    expect((await timetable(date)).status).toBe(400);
    // A provider would count it as its own failure.
    expect(getStopTimetable).not.toHaveBeenCalled();
  });
});
