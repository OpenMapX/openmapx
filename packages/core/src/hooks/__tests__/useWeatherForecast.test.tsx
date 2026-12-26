import { renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { apiClient } from "../../api/client";
import { createQueryWrapper } from "../../test/queryWrapper";
import { useWeatherForecast } from "../useWeatherForecast";

it("asks for the next day by the hour and the next week by the day", async () => {
  const forecast = { hourly: { source: "a", points: [] }, daily: { source: "a", points: [] } };
  const spy = vi.spyOn(apiClient, "get").mockResolvedValue(forecast as never);

  const { result } = renderHook(() => useWeatherForecast(52.5, 13.4), {
    wrapper: createQueryWrapper(),
  });

  await waitFor(() => expect(result.current.data).toEqual(forecast));
  expect(spy).toHaveBeenCalledWith(
    "/api/integrations/weather/forecast",
    { lat: "52.5", lng: "13.4", hours: "24", days: "7" },
    { signal: expect.any(AbortSignal) },
  );
});
