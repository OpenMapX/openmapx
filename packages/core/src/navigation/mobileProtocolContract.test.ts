import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import z from "zod/v4";
import { nativeClientOperations } from "../api/contracts/native-client/index";
import type { ApiOperation } from "../api/contracts/operation";
import {
  MOBILE_PROTOCOL_MAX,
  MOBILE_PROTOCOL_MIN,
  nativeToWebSchema,
  webToNativeSchema,
} from "./mobileProtocol";

/**
 * Holds the page, the installed app and the API to the wire format their
 * protocol version was published with. The format is written down one value to a
 * line, under the path it has in the message, with `?` after an optional name.
 */

type JsonSchema = Record<string, unknown> & {
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  prefixItems?: JsonSchema[];
  additionalProperties?: JsonSchema | false;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
};

function describeValue(path: string, value: JsonSchema): string[] {
  const {
    properties = {},
    required = [],
    items,
    prefixItems,
    additionalProperties,
    ...rest
  } = value;
  const { anyOf, oneOf, allOf, $schema: _dialect, description: _text, ...own } = rest;
  // A format has one pattern, and Zod writes it out beside the name.
  if (own.format !== undefined) delete own.pattern;
  // Refuses a field that it does not name, which an addition would be.
  if (additionalProperties === false) own.strict = true;
  const children: [string, JsonSchema][] = [
    ...Object.entries(properties).map(([key, child]): [string, JsonSchema] => [
      required.includes(key) ? key : `${key}?`,
      child,
    ]),
    ...(items ? [["[]", items] as [string, JsonSchema]] : []),
    ...(prefixItems ?? []).map((child, i): [string, JsonSchema] => [`[${i}]`, child]),
    ...(additionalProperties && Object.keys(additionalProperties).length > 0
      ? [["{}", additionalProperties] as [string, JsonSchema]]
      : []),
    ...(anyOf ?? oneOf ?? []).map((child, i): [string, JsonSchema] => [`|${i}`, child]),
    ...(allOf ?? []).map((child, i): [string, JsonSchema] => [`&${i}`, child]),
  ];
  const definition = Object.fromEntries(Object.entries(own).sort(([a], [b]) => (a < b ? -1 : 1)));
  return [
    `${path} ${JSON.stringify(definition)}`,
    ...children.flatMap(([name, child]) => describeValue(`${path}/${name}`, child)),
  ];
}

const describeSchema = (path: string, schema: z.ZodType) =>
  describeValue(
    path,
    z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonSchema,
  );

function describeMessages(
  direction: string,
  { options: [messages, refusedHello] }: typeof webToNativeSchema | typeof nativeToWebSchema,
): string[] {
  return [
    ...messages.options.flatMap(({ shape: { type, payload, ...envelope } }, i) => [
      ...(i === 0 ? describeSchema(`${direction}:envelope`, z.object(envelope)) : []),
      ...describeSchema(`${direction}:${type.value}`, payload),
    ]),
    // How the two sides tell that they have no version in common.
    ...describeSchema(`${direction}:refused-hello`, refusedHello),
  ];
}

function describeOperation(name: string, { method, path, request, responses }: ApiOperation) {
  return [
    `api:${name} ${JSON.stringify(`${method} ${path}`)}`,
    ...Object.entries(request ?? {}).flatMap(([part, schema]) =>
      describeSchema(`api:${name}/${part}`, schema),
    ),
    ...Object.entries(responses).flatMap(([status, response]) =>
      "schema" in response ? describeSchema(`api:${name}/${status}`, response.schema) : [],
    ),
  ];
}

function currentContract(): string {
  const lines = [
    ...describeMessages("web-to-native", webToNativeSchema),
    ...describeMessages("native-to-web", nativeToWebSchema),
    ...Object.entries(nativeClientOperations).flatMap(([name, operation]) =>
      describeOperation(name, operation),
    ),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * The differences that a page and an app of the same version cannot have: all
 * but an optional field where fields may be added, and a message or operation
 * that did not exist, which the other side has to do without.
 */
function breakingDifferences(published: string, current: string): string[] {
  const read = (contract: string) =>
    new Map(
      contract
        .trim()
        .split("\n")
        .map((line): [string, string] => {
          const space = line.indexOf(" ");
          return [line.slice(0, space), line.slice(space + 1)];
        }),
    );
  const before = read(published);
  const after = read(current);
  const changed = [...before].filter(([path, value]) => after.get(path) !== value);
  const added = [...after].filter(([path]) => {
    const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (before.has(path) || !before.has(parent)) return false;
    // What an operation of the API sends is described strictly; the API ignores the rest.
    const strict = before.get(parent)?.includes('"strict":true') && !path.startsWith("api:");
    return strict || !path.endsWith("?");
  });
  return [...changed, ...added].map(([path]) => path);
}

const publishedPath = fileURLToPath(
  new URL(`./__fixtures__/mobile-protocol-${MOBILE_PROTOCOL_MAX}.txt`, import.meta.url),
);

describe("the wire format of the mobile protocol", () => {
  it("only grows within a version", async () => {
    const current = currentContract();
    if (existsSync(publishedPath)) {
      expect(
        breakingDifferences(readFileSync(publishedPath, "utf8"), current),
        "An installed app or an older page cannot read this. Raise MOBILE_PROTOCOL_MIN and MOBILE_PROTOCOL_MAX and replace the published format, or make the addition optional.",
      ).toEqual([]);
    }
    await expect(current).toMatchFileSnapshot(publishedPath);
    expect(MOBILE_PROTOCOL_MIN).toBe(MOBILE_PROTOCOL_MAX);
  });

  it.each<[string, z.ZodType, string[]]>([
    [
      "an optional field",
      z.object({ a: z.string(), b: z.object({ c: z.number() }).optional() }),
      [],
    ],
    ["a required field", z.object({ a: z.string(), b: z.number() }), ["m/b"]],
    ["a field that is gone", z.object({}), ["m/a"]],
    ["a field that became optional", z.object({ a: z.string().optional() }), ["m/a"]],
    ["a changed bound", z.object({ a: z.string().max(3) }), ["m/a"]],
    ["a new kind of value", z.object({ a: z.union([z.string(), z.number()]) }), ["m/a"]],
  ])("tells whether %s is an addition", (_label, schema, breaking) => {
    const lines = (value: z.ZodType) => describeSchema("m", value).join("\n");
    expect(breakingDifferences(lines(z.object({ a: z.string() })), lines(schema))).toEqual(
      breaking,
    );
  });

  it("takes no field for an addition where the receiver refuses what it does not know", () => {
    const lines = (value: z.ZodType) => describeSchema("m", value).join("\n");
    const published = z.strictObject({ a: z.string() });
    expect(
      breakingDifferences(lines(published), lines(published.extend({ b: z.string().optional() }))),
    ).toEqual(["m/b?"]);
  });
});
