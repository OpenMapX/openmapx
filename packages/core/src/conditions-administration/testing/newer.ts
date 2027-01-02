import document from "../schema/admin.openapi.json" with { type: "json" };

/** What a value starts with that no release knows yet, in place of one the document lists. */
export const NEWER = "something_newer";

interface Shape {
  $ref?: string;
  type?: string;
  enum?: readonly unknown[];
  properties?: Readonly<Record<string, Shape>>;
  items?: Shape;
  additionalProperties?: Shape | boolean;
  anyOf?: readonly Shape[];
}
const shapes = document.components.schemas as unknown as Readonly<Record<string, Shape>>;
export type AnswerName = keyof typeof document.components.schemas;
const named = (shape: Shape): Shape =>
  shape.$ref ? named(shapes[shape.$ref.split("/").at(-1) ?? ""] ?? {}) : shape;

/** Every list of values in an answer, by its name, as `InstanceStatus.feeds.adoption`, with the values. */
export function answerLists(): [list: string, values: string[]][] {
  const found = new Map<string, string[]>();
  const walk = (shape: Shape, where: string): void => {
    if (shape.$ref) return;
    if (shape.enum) found.set(where, shape.enum.map(String));
    for (const [name, field] of Object.entries(shape.properties ?? {}))
      walk(field, `${where}.${name}`);
    for (const form of shape.anyOf ?? []) walk(form, where);
    if (shape.items) walk(shape.items, where);
    if (typeof shape.additionalProperties === "object") walk(shape.additionalProperties, where);
  };
  for (const [name, shape] of Object.entries(shapes)) walk(shape, name);
  return [...found];
}

/**
 * An answer as a newer service could give it: every value of a closed list is
 * one this release does not know. `kept` names the lists, as
 * `Decision.outcome`, whose value stays.
 */
export function newer<T>(answer: T, name: AnswerName, kept: readonly string[] = []): T {
  let values = 0;
  const walk = (value: unknown, given: Shape, where: string): unknown => {
    const ref = given.$ref?.split("/").at(-1);
    const { enum: list, properties, items, additionalProperties, anyOf } = named(given);
    const at = ref ?? where;
    if (list && typeof value === "string")
      return kept.includes(at) ? value : `${NEWER}_${++values}`;
    if (anyOf) {
      const form = anyOf.find(({ type }) => (type === "null") === (value === null));
      return form ? walk(value, form, at) : value;
    }
    if (Array.isArray(value)) return items ? value.map((entry) => walk(entry, items, at)) : value;
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => {
        const field = properties?.[key];
        if (field) return [key, walk(entry, field, `${at}.${key}`)];
        return [
          key,
          typeof additionalProperties === "object" ? walk(entry, additionalProperties, at) : entry,
        ];
      }),
    );
  };
  const given = walk(answer, { $ref: `#/components/schemas/${name}` }, "") as T;
  if (values === 0) throw new Error(`${name} has no list of values here`);
  return given;
}
