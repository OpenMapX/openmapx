import type { ResponseOptions } from "@openmapx/integration-framework";
import { fakeHttpClient, httpStatus } from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { type CachedStation, fetchCurve, fetchHilo, isoTimeFromKartverket } from "../index.js";

// Kartverket Sehavnivå returns tide data as XML with values in centimetres
// (referenced to chart datum) and timestamps carrying a UTC offset. These tests
// pin the offset-preserving timestamp parse, the `<waterlevel>` XML extraction,
// the flag→type mapping, and the centimetres→feet conversion (`CM_TO_FT`).

const STATION: CachedStation = {
  code: "TRG",
  name: "Tromsø",
  lat: 69.6489,
  lng: 18.9551,
};

function xmlAnswer(xml: string) {
  return fakeHttpClient(() => ({ status: 200, headers: {}, body: xml }));
}

describe("isoTimeFromKartverket", () => {
  it("keeps the UTC offset", () => {
    expect(isoTimeFromKartverket("2026-05-18T05:24:00+01:00")).toBe("2026-05-18T05:24:00+01:00");
  });

  it("keeps a Z marker", () => {
    expect(isoTimeFromKartverket("2026-05-18T05:24:00Z")).toBe("2026-05-18T05:24:00Z");
  });

  it("handles a minute-only stamp with offset", () => {
    expect(isoTimeFromKartverket("2026-05-18T05:24+0100")).toBe("2026-05-18T05:24+0100");
  });

  it("returns the input unchanged when it carries no zone marker", () => {
    expect(isoTimeFromKartverket("2026-05-18T05:24:00")).toBe("2026-05-18T05:24:00");
  });
});

describe("fetchHilo", () => {
  it("maps high/low flags to H/L and converts centimetres to feet", async () => {
    const http = xmlAnswer(
      `<tide>
        <locationdata>
          <waterlevel value="250.0" time="2026-05-18T05:24:00+01:00" flag="high"/>
          <waterlevel value="14.3" time="2026-05-18T11:38:00+01:00" flag="low"/>
          <waterlevel value="248.0" time="2026-05-18T17:51:00+01:00" flag="high"/>
        </locationdata>
      </tide>`,
    );

    const events = await fetchHilo(http, STATION);

    expect(events).toEqual([
      { time: "2026-05-18T05:24:00+01:00", type: "H", valueFt: 8.2 },
      { time: "2026-05-18T11:38:00+01:00", type: "L", valueFt: 0.47 },
      { time: "2026-05-18T17:51:00+01:00", type: "H", valueFt: 8.14 },
    ]);
    expect(http.calls[0]?.method).toBe("getText");
    expect(http.calls[0]?.url).toContain("tide_request=locationdata");
    expect((http.calls[0]?.options as ResponseOptions).contentTypes).toEqual([
      "text/xml",
      "application/xml",
    ]);
  });

  it("asks in UTC for yesterday to tomorrow", async () => {
    vi.useFakeTimers({ now: new Date("2026-05-18T17:42:10Z") });
    const http = xmlAnswer("<tide/>");
    await fetchHilo(http, STATION).finally(() => vi.useRealTimers());
    const query = new URL(String(http.calls[0]?.url)).searchParams;
    expect(query.get("fromtime")).toBe("2026-05-17T00:00");
    expect(query.get("totime")).toBe("2026-05-21T00:00");
    expect(query.get("tzone")).toBe("0");
  });

  it("handles negative levels (below chart datum)", async () => {
    const http = xmlAnswer(
      `<waterlevel value="-50.0" time="2026-05-18T11:38:00+01:00" flag="low"/>`,
    );

    const events = await fetchHilo(http, STATION);

    expect(events).toEqual([{ time: "2026-05-18T11:38:00+01:00", type: "L", valueFt: -1.64 }]);
  });

  it("rejects when the upstream request fails", async () => {
    await expect(
      fetchHilo(
        fakeHttpClient(() => httpStatus(503)),
        STATION,
      ),
    ).rejects.toThrow("503");
    const thrown = fakeHttpClient(() => {
      throw new Error("integration HTTP response too large");
    });
    await expect(fetchHilo(thrown, STATION)).rejects.toThrow("too large");
  });

  it("ignores curve (flag=pre) entries when reading high/low events", async () => {
    const http = xmlAnswer(
      `<waterlevel value="100.0" time="2026-05-18T00:00:00+01:00" flag="pre"/>`,
    );
    expect(await fetchHilo(http, STATION)).toEqual([]);
  });
});

describe("fetchCurve", () => {
  it("reads only flag=pre samples and converts centimetres to feet", async () => {
    const http = xmlAnswer(
      `<tide>
        <waterlevel value="100.0" time="2026-05-18T00:00:00+01:00" flag="pre"/>
        <waterlevel value="120.0" time="2026-05-18T00:30:00+01:00" flag="pre"/>
        <waterlevel value="250.0" time="2026-05-18T05:24:00+01:00" flag="high"/>
      </tide>`,
    );

    const curve = await fetchCurve(http, STATION);

    expect(curve).toEqual([
      { time: "2026-05-18T00:00:00+01:00", valueFt: 3.28 },
      { time: "2026-05-18T00:30:00+01:00", valueFt: 3.94 },
    ]);
  });

  it("rejects when the upstream request fails", async () => {
    await expect(
      fetchCurve(
        fakeHttpClient(() => httpStatus(500)),
        STATION,
      ),
    ).rejects.toThrow("500");
  });
});

it.each([fetchHilo, fetchCurve])(
  "rejects an error Kartverket answers with HTTP 200",
  async (fetch) => {
    const http = xmlAnswer('<?xml version="1.0"?>\n<error>Service unavailable</error>\n');
    await expect(fetch(http, STATION)).rejects.toThrow("Service unavailable");
  },
);
