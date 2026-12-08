/**
 * Readers that tolerate fields a later release added, built from the strict
 * schema a writer of this release uses.
 */
import z from "zod/v4";

type Shaped = { _zod: { def: { type: string; [key: string]: unknown } } };

/** The value with only the keys `schema` declares, at every depth. */
export function knownFields(schema: z.ZodType, value: unknown): unknown {
  return pick(schema as unknown as Shaped, value);
}

function pick(schema: Shaped, value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const def = schema._zod.def;
  switch (def.type) {
    case "object": {
      const shape = def.shape as Record<string, Shaped>;
      const record = value as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(shape)
          .filter(([key]) => record[key] !== undefined)
          .map(([key, inner]) => [key, pick(inner, record[key])]),
      );
    }
    case "array":
      return (value as unknown[]).map((entry) => pick(def.element as Shaped, entry));
    case "nullable":
    case "optional":
    case "readonly":
      return pick(def.innerType as Shaped, value);
    case "pipe":
      return pick(def.in as Shaped, value);
    case "lazy":
      return pick((def.getter as () => Shaped)(), value);
    case "union":
      // The first option that accepts the value once its unknown keys are gone.
      for (const option of def.options as Shaped[]) {
        const candidate = pick(option, value);
        if ((option as unknown as z.ZodType).safeParse(candidate).success) return candidate;
      }
      return value;
    default:
      return value;
  }
}

/**
 * `schema` with every object, at every depth, accepting and keeping keys it
 * does not declare. Values keep their types and enums stay closed; the
 * refinements of objects and the bounds of arrays are not carried over, so a
 * caller that acts on the value parses its known fields with `schema` again.
 */
export function looseCopy(schema: z.ZodType): z.ZodType {
  const def = (schema as unknown as Shaped)._zod.def;
  switch (def.type) {
    case "object":
      return z.looseObject(
        Object.fromEntries(
          Object.entries(def.shape as Record<string, z.ZodType>).map(([key, inner]) => [
            key,
            looseCopy(inner),
          ]),
        ),
      );
    case "array":
      return z.array(looseCopy(def.element as z.ZodType));
    case "nullable":
      return looseCopy(def.innerType as z.ZodType).nullable();
    case "optional":
      return looseCopy(def.innerType as z.ZodType).optional();
    case "union":
      return z.union((def.options as z.ZodType[]).map(looseCopy) as [z.ZodType, ...z.ZodType[]]);
    case "lazy":
      return z.lazy(() => looseCopy((def.getter as () => z.ZodType)()));
    default:
      return schema;
  }
}
