import { expectTypeOf } from "vitest";
import type {
  IntegrationContext,
  ParamlessRouteRequest,
  RouteHandler,
  RouteParams,
  RouteRequest,
} from "../context";

const byId = (req: RouteRequest<RouteParams<"/stops/:id">>) => {
  expectTypeOf(req.params.id).toEqualTypeOf<string>();
};
const byIdAndX = (req: RouteRequest<{ id: string; x: string }>) => {
  expectTypeOf(req.params.x).toEqualTypeOf<string>();
};
const anyParams: RouteHandler = () => undefined;

/** Compiled by check-types. No running integration or route registration is needed. */
export function verifyRouteParams(ctx: IntegrationContext): void {
  expectTypeOf<RouteParams<"/stops/:id">>().toEqualTypeOf<{ id: string }>();
  expectTypeOf<RouteParams<"/tiles/:z/:x/:y">>().toEqualTypeOf<{
    z: string;
    x: string;
    y: string;
  }>();

  expectTypeOf<RouteParams<"/tiles/:z/:x/:y.png">>().toEqualTypeOf<{
    z: string;
    x: string;
    y: string;
  }>();
  expectTypeOf<keyof RouteParams<"/tiles/:y.png">>().toEqualTypeOf<"y">();
  expectTypeOf<keyof RouteParams<"/legs/:id-geometry">>().toEqualTypeOf<"id">();

  expectTypeOf<RouteParams<"/stations/:id/detail/*">>().toEqualTypeOf<{
    id: string;
    "*": string;
  }>();
  expectTypeOf<keyof RouteParams<"/files/*">>().toEqualTypeOf<"*">();

  expectTypeOf<RouteParams<"/stops">>().toEqualTypeOf<Record<string, never>>();
  expectTypeOf<ParamlessRouteRequest>().toEqualTypeOf<RouteRequest<RouteParams<"/stops">>>();

  expectTypeOf<RouteParams<string>>().toEqualTypeOf<Record<string, string>>();

  expectTypeOf<keyof RouteParams<"/pair/:a-:b">>().toEqualTypeOf<"a">();

  ctx.registerRoute("GET", "/stops/:id", (req) => {
    expectTypeOf(req.params.id).toEqualTypeOf<string>();
    // @ts-expect-error the path declares no such param
    void req.params.name;
  });
  ctx.registerRoute("GET", "/files/*", (req) => {
    expectTypeOf(req.params["*"]).toEqualTypeOf<string>();
  });

  ctx.registerRoute("GET", "/stops/:id", byId);
  ctx.registerRoute("GET", "/vehicles/:id", byId);

  // @ts-expect-error `/stops` declares no id
  ctx.registerRoute("GET", "/stops", byId);
  // @ts-expect-error `/stops/:id` declares no x
  ctx.registerRoute("GET", "/stops/:id", byIdAndX);
  // @ts-expect-error `/pair/:a-:b` declares only a
  ctx.registerRoute("GET", "/pair/:a-:b", (req: RouteRequest<{ a: string; b: string }>) => {
    void req.params.b;
  });

  ctx.registerRoute("GET", "/stops", anyParams);
  ctx.registerRoute("GET", "/stops/:id", anyParams);

  const path: string = "/stops/:id";
  ctx.registerRoute("GET", path, anyParams);
  ctx.registerRoute("GET", path, (req) => {
    expectTypeOf(req.params).toEqualTypeOf<Record<string, string>>();
  });
  // @ts-expect-error a string path does not promise the id this handler needs
  ctx.registerRoute("GET", path, byId);
}
