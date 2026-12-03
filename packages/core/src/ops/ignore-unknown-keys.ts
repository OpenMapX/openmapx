import type z from "zod/v4";

type AnySchema = z.ZodType & {
  _zod: { def: Record<string, unknown> };
  clone(def?: Record<string, unknown>): z.ZodType;
};

const WRAPPERS = new Set([
  "optional",
  "nullable",
  "default",
  "prefault",
  "readonly",
  "catch",
  "nonoptional",
]);

/**
 * The same schema with every object, at any depth, stripping keys it does not
 * declare instead of refusing them. Everything else is kept: types, bounds,
 * refinements, defaults and closed enums. A key the schema does not know is
 * dropped from the parsed value, so nothing downstream can read it.
 */
export function ignoringUnknownKeys<T extends z.ZodType>(schema: T): T {
  return rebuild(schema as unknown as AnySchema, new Map()) as unknown as T;
}

function rebuild(schema: AnySchema, done: Map<AnySchema, AnySchema>): AnySchema {
  const known = done.get(schema);
  if (known) return known;
  const def = schema._zod.def;
  const type = def.type as string;
  const child = (value: unknown) => rebuild(value as AnySchema, done);
  let next: AnySchema;
  if (type === "object") {
    const shape = Object.fromEntries(
      Object.entries(def.shape as Record<string, AnySchema>).map(([key, value]) => [
        key,
        child(value),
      ]),
    );
    const catchall = def.catchall as AnySchema | undefined;
    next = withDef(schema, {
      shape,
      catchall: catchall && catchall._zod.def.type !== "never" ? child(catchall) : undefined,
    });
  } else if (type === "array") {
    next = withDef(schema, { element: child(def.element) });
  } else if (WRAPPERS.has(type)) {
    next = withDef(schema, { innerType: child(def.innerType) });
  } else if (type === "union") {
    next = withDef(schema, { options: (def.options as AnySchema[]).map(child) });
  } else if (type === "intersection") {
    next = withDef(schema, { left: child(def.left), right: child(def.right) });
  } else if (type === "record") {
    next = withDef(schema, { valueType: child(def.valueType) });
  } else if (type === "tuple") {
    next = withDef(schema, {
      items: (def.items as AnySchema[]).map(child),
      rest: def.rest ? child(def.rest) : def.rest,
    });
  } else if (type === "pipe") {
    next = withDef(schema, { in: child(def.in), out: child(def.out) });
  } else if (type === "lazy") {
    const getter = def.getter as () => AnySchema;
    let inner: AnySchema | undefined;
    next = withDef(schema, {
      getter: () => {
        inner ??= child(getter());
        return inner;
      },
    });
  } else {
    next = schema;
  }
  done.set(schema, next);
  return next;
}

// Copies the definition with its accessors, so a default that builds a fresh
// value on each read keeps doing so.
function withDef(schema: AnySchema, changes: Record<string, unknown>): AnySchema {
  const def = Object.defineProperties({}, Object.getOwnPropertyDescriptors(schema._zod.def));
  for (const [key, value] of Object.entries(changes)) {
    Object.defineProperty(def, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return schema.clone(def) as AnySchema;
}
