import { expect, it } from "vitest";
import { calendarFile } from "./calendar-event";

const event = {
  uid: "journey@openmapx",
  start: new Date("2026-12-28T08:12:00+01:00"),
  end: new Date("2026-12-28T09:05:00+01:00"),
  summary: "Aachen Hbf – Köln Hbf",
};
const now = new Date("2026-12-24T12:00:00.123Z");

it("writes one event in UTC with escaped text", () => {
  const file = calendarFile(
    {
      ...event,
      location: "Bahnhofplatz 2, Aachen; west",
      description: "RE 1\nPl. 3 \\ 4",
      url: "https://openmapx.example/?mode=transit",
    },
    now,
  );
  expect(file).toBe(
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//OpenMapX//OpenMapX//EN",
      "BEGIN:VEVENT",
      "UID:journey@openmapx",
      "DTSTAMP:20261224T120000Z",
      "DTSTART:20261228T071200Z",
      "DTEND:20261228T080500Z",
      "SUMMARY:Aachen Hbf – Köln Hbf",
      "LOCATION:Bahnhofplatz 2\\, Aachen\\; west",
      "DESCRIPTION:RE 1\\nPl. 3 \\\\ 4",
      "URL:https://openmapx.example/?mode=transit",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n"),
  );
});

it("folds long lines at 75 octets without splitting a character", () => {
  const description = "Zürich – Genève 🚆 ".repeat(20).trim();
  const file = calendarFile({ ...event, description }, now);
  for (const line of file.split("\r\n"))
    expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
  expect(file.replaceAll("\r\n ", "")).toContain(`DESCRIPTION:${description}\r\n`);
});
