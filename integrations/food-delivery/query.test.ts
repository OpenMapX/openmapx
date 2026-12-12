import { expect, it } from "vitest";
import { parseDeliveryQuery } from "./query.js";

it("drops malformed coordinate refinements independently without losing zero", () => {
  expect(parseDeliveryQuery({ name: "Place", lat: "52oops", lng: "0" })).toMatchObject({
    ok: true,
    query: { lat: undefined, lng: 0 },
  });
});
