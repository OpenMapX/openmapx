import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const services = join(import.meta.dirname, "../../../../../services");
const config = (path: string) => parse(readFileSync(join(services, path), "utf8"));

// What a traffic tile shows can be taken back at any moment: a denied source, an erased record.
describe("the traffic-flow tiles", () => {
  it("are kept by no cache of the tile server", () => {
    const { postgres } = config("martin/config/martin.yaml");
    expect(postgres.functions.segment_flow.cache).toBe("disable");
  });

  it("are neither shared nor used again without asking, and are asked for again by an open map", () => {
    const { exposure } = JSON.parse(readFileSync(join(services, "martin/service.json"), "utf8"));
    const route = exposure.proxy.additionalRoutes.find(
      ({ pathPrefix }: { pathPrefix: string }) => pathPrefix === "/martin/segment_flow",
    );
    const middleware = route.middleware
      .find((name: string) => name.endsWith("@file"))
      .replace("@file", "");
    const { http } = config("traefik/config/dynamic/middlewares.yml");
    const header: string =
      http.middlewares[middleware].headers.customResponseHeaders["Cache-Control"];
    const directives = header.split(",").map((directive) => directive.trim());
    expect(directives).toEqual(expect.arrayContaining(["private", "no-cache"]));
    expect(directives).not.toContain("public");
    // MapLibre reads from it when to ask again for the tiles on screen.
    const seconds = Number(/max-age=(\d+)/.exec(header)?.[1]);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(120);
  });
});
