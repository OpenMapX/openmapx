import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withLoopbackServer } from "../../__tests__/helpers/loopback-server.js";
import {
  fetchCoveredWayIds,
  parseConditionsWayIds,
  parseCoveredWayIds,
  parseProfileWayIds,
} from "../jobs/traffic/covered-ways.js";

describe("parseCoveredWayIds", () => {
  const HEADER = "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape";

  it("extracts the way_id column, collapsing directions to unique way ids", () => {
    const csv = [
      HEADER,
      "100118219,f,45,59.4,heavy,0,1,",
      "100118219,b,50,59.4,heavy,0,1,",
      "1021132485,f,101,75,free_flow,0,1,",
    ].join("\n");
    expect(parseCoveredWayIds(csv)).toEqual(new Set([100118219, 1021132485]));
  });

  it("ignores the header, blank lines, and a trailing newline", () => {
    const csv = `${HEADER}\n\n100118219,f,45,59.4,heavy,0,1,\n\n1021132485,f,101,75,free_flow,0,1,\n`;
    expect(parseCoveredWayIds(csv)).toEqual(new Set([100118219, 1021132485]));
  });

  it("returns an empty set for a header-only feed", () => {
    expect(parseCoveredWayIds(`${HEADER}\n`)).toEqual(new Set());
  });

  it("skips rows whose way_id is not an integer", () => {
    const csv = [
      HEADER,
      ",f,45,59.4,heavy,0,1,",
      "abc,f,45,59.4,heavy,0,1,",
      "42,f,45,59.4,heavy,0,1,",
    ].join("\n");
    expect(parseCoveredWayIds(csv)).toEqual(new Set([42]));
  });
});

describe("parseProfileWayIds", () => {
  it("collects way ids, collapsing directions", () => {
    const json = JSON.stringify([
      { way_id: "100118219", dir: "f", free_flow_kph: 100, constrained_kph: 90, hourly: [] },
      { way_id: "100118219", dir: "b", free_flow_kph: 100, constrained_kph: 90, hourly: [] },
      { way_id: "1021132485", dir: "f", free_flow_kph: 120, constrained_kph: 110, hourly: [] },
    ]);
    expect(parseProfileWayIds(json)).toEqual(new Set([100118219, 1021132485]));
  });

  it("skips entries whose way_id is not an integer", () => {
    const json = JSON.stringify([
      { way_id: "not-a-number", dir: "f" },
      { way_id: "", dir: "f" },
      { way_id: "42", dir: "f" },
    ]);
    expect(parseProfileWayIds(json)).toEqual(new Set([42]));
  });

  it("returns an empty set for an empty feed", () => {
    expect(parseProfileWayIds("[]")).toEqual(new Set());
  });

  it("returns an empty set rather than throwing on malformed JSON", () => {
    expect(parseProfileWayIds("{not json")).toEqual(new Set());
  });
});

describe("parseConditionsWayIds", () => {
  it("collects way ids from every segment span", () => {
    const document = {
      conditions: [
        {
          id: "a",
          segments: [
            { way_id: 10, dir: "f" },
            { way_id: 11, dir: "f" },
          ],
        },
        { id: "b", segments: [{ way_id: 10, dir: "b" }] },
      ],
    };
    expect(parseConditionsWayIds(document)).toEqual(new Set([10, 11]));
  });

  it("tolerates a document without a conditions array", () => {
    expect(parseConditionsWayIds(null)).toEqual(new Set());
    expect(parseConditionsWayIds({ conditions: "no" })).toEqual(new Set());
  });

  it("tolerates a condition without segments and a non-integer way id", () => {
    const document = {
      conditions: [{ id: "a" }, { id: "b", segments: [{ way_id: "nope" }, { way_id: "42" }] }],
    };
    expect(parseConditionsWayIds(document)).toEqual(new Set([42]));
  });
});

describe("fetchCoveredWayIds", () => {
  const SPEED_CSV =
    "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n11,f,50,100,heavy,0,1,\n";
  const profile = (wayId: string) => ({
    way_id: wayId,
    dir: "f",
    free_flow_kph: 80,
    constrained_kph: 60,
    hourly: [],
  });
  const PROFILES = JSON.stringify([profile("22")]);
  const conditionsDocument = (conditions: unknown[]) =>
    JSON.stringify({ schema_version: 2, complete: true, conditions });
  const CONDITIONS = conditionsDocument([{ id: "a", segments: [{ way_id: 33, dir: "f" }] }]);

  type Answer = { status: number; body: string } | "drop";
  const ok = (body: string): Answer => ({ status: 200, body });
  let answers: { inventory: Answer; speed: Answer; profiles: Answer; conditions: Answer };
  let url = "";
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  // The real node:http read runs against this provider.
  const provider = createServer((request, response) => {
    const path = request.url ?? "";
    const answer = path.endsWith("/segments/speed-ways.csv")
      ? answers.inventory
      : path.endsWith("/segments/speed.csv")
        ? answers.speed
        : path.endsWith("/segments/conditions.json")
          ? answers.conditions
          : answers.profiles;
    if (answer === "drop") {
      request.socket.destroy();
      return;
    }
    response.writeHead(answer.status);
    response.end(answer.body);
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  });

  beforeEach(() => {
    warnings.length = 0;
  });

  // Defaults to an empty conditions feed so each case only states the half it exercises.
  const stub = (
    speed: Answer,
    profiles: Answer,
    conditions: Answer = ok(conditionsDocument([])),
  ) => {
    answers = { speed, profiles, conditions, inventory: ok("way_id") };
  };
  const fetchIds = () => fetchCoveredWayIds(url, undefined, warn);

  it("leaves profiles to the bake when it already has a measured snapshot", async () => {
    stub(ok(SPEED_CSV), "drop", ok(CONDITIONS));
    expect(await fetchCoveredWayIds(url, undefined, warn, { skipProfiles: true })).toEqual(
      new Set([11, 33]),
    );
    expect(warnings).toEqual([]);
  });

  it("includes currently quiet roads without duplicating live ones", async () => {
    stub(ok(SPEED_CSV), ok(PROFILES), ok(CONDITIONS));
    answers.inventory = ok("way_id\n11\n40\n45");
    expect(await fetchIds()).toEqual(new Set([11, 22, 33, 40, 45]));
    expect(warnings).toEqual([]);
  });

  it.each([
    "way_id\n40\n1.5",
    "way_id\n40\n0",
    "way_id\n9007199254740992",
    "way_id\n-1",
    "id\n44",
    `way_id\n${"40\n".repeat(250_001)}`,
  ])("rejects a malformed or excessive inventory as a whole (#%#)", async (body) => {
    stub(ok(SPEED_CSV), ok(PROFILES));
    answers.inventory = ok(body);
    expect(await fetchIds()).toEqual(new Set([11, 22]));
    expect(warnings).toHaveLength(1);
  });

  it("returns the union of live-speed and profile ways", async () => {
    stub(ok(SPEED_CSV), ok(PROFILES));
    expect(await fetchIds()).toEqual(new Set([11, 22]));
    expect(warnings).toEqual([]);
  });

  it("keeps measured partial ways in the routing graph lookup", async () => {
    stub(
      ok(
        "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n700,f,30,,heavy,0.25,0.75,5.1225 52.12;5.1275 52.12",
      ),
      ok("[]"),
    );
    expect(await fetchIds()).toEqual(new Set([700]));
  });

  it("de-duplicates a way present in both feeds", async () => {
    stub(ok(SPEED_CSV), ok(JSON.stringify([profile("11")])));
    expect(await fetchIds()).toEqual(new Set([11]));
  });

  it("degrades to the live-speed set when the profiles feed responds non-2xx", async () => {
    stub(ok(SPEED_CSV), { status: 500, body: "nope" });
    expect(await fetchIds()).toEqual(new Set([11]));
    expect(warnings).toEqual([
      "covered-ways: leaving out profile ways; road-conditions-feed from 127.0.0.1: profiles feed responded 500",
    ]);
  });

  it("degrades to the live-speed set when the profiles fetch fails", async () => {
    stub(ok(SPEED_CSV), "drop");
    expect(await fetchIds()).toEqual(new Set([11]));
    expect(warnings).toHaveLength(1);
  });

  it("degrades to the live-speed set when the profiles document is malformed", async () => {
    stub(ok(SPEED_CSV), ok(JSON.stringify([{ way_id: "22", dir: "f" }])));
    expect(await fetchIds()).toEqual(new Set([11]));
    expect(warnings[0]).toMatch(
      /^covered-ways: leaving out profile ways; road-conditions-feed from 127\.0\.0\.1: profiles feed is malformed/,
    );
  });

  it("still throws when the live-speed feed fails", async () => {
    stub({ status: 503, body: "nope" }, ok(PROFILES));
    await expect(fetchIds()).rejects.toThrow(/speed feed responded 503/);
  });

  it("throws when the live-speed feed is not the speed CSV", async () => {
    stub(ok("<html>hello</html>"), ok(PROFILES));
    await expect(fetchIds()).rejects.toThrow("speed feed is malformed");
  });

  it("unions the ways bound conditions sit on so the map covers them too", async () => {
    stub(ok(SPEED_CSV), ok(PROFILES), ok(CONDITIONS));
    expect(await fetchIds()).toEqual(new Set([11, 22, 33]));
  });

  it("degrades to the other feeds when the conditions feed responds non-2xx", async () => {
    stub(ok(SPEED_CSV), ok(PROFILES), { status: 500, body: "nope" });
    expect(await fetchIds()).toEqual(new Set([11, 22]));
  });

  it("degrades to the other feeds when the conditions document is incomplete", async () => {
    stub(
      ok(SPEED_CSV),
      ok(PROFILES),
      ok(JSON.stringify({ conditions: [{ id: "a", segments: [{ way_id: 33 }] }] })),
    );
    expect(await fetchIds()).toEqual(new Set([11, 22]));
    expect(warnings[0]).toContain("conditions feed is malformed");
  });

  it("degrades to the other feeds when the conditions fetch fails", async () => {
    stub(ok(SPEED_CSV), ok(PROFILES), "drop");
    expect(await fetchIds()).toEqual(new Set([11, 22]));
  });
});

describe("a consumed endpoint that redirects", () => {
  it("is never followed, so its token reaches no other address", async () => {
    const reached: Array<string | undefined> = [];
    await withLoopbackServer(
      (request, response) => {
        reached.push(request.headers.authorization);
        response.writeHead(200);
        response.end(
          "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n11,f,50,100,heavy,0,1,\n",
        );
      },
      async (target) =>
        withLoopbackServer(
          (_request, response) => {
            response.writeHead(302, { location: target });
            response.end();
          },
          async (provider) => {
            await expect(
              fetchCoveredWayIds(provider.replace(/\/fixture$/, ""), "operator-token", () => {}),
            ).rejects.toThrow("responded 302");
          },
        ),
    );
    expect(reached).toEqual([]);
  });
});
