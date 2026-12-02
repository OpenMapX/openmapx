/** How deeply a message file's objects may nest; the top-level object is level 1. */
export const MESSAGE_FILE_MAX_DEPTH = 8;

/**
 * Names that reach an object's prototype chain when a key path is walked or
 * merged, so they could never be read as messages.
 */
const RESERVED_MESSAGE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface IntegrationMessages {
  [key: string]: string | IntegrationMessages;
}

export type IntegrationMessagesCheck =
  | { ok: true; messages: IntegrationMessages }
  | { ok: false; reason: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks a parsed `messages/<locale>.json`: an object whose leaves are
 * strings, nested at most {@link MESSAGE_FILE_MAX_DEPTH} levels. A dot in a
 * key would be read as a nesting step, so such a key is refused, as are the
 * names that reach the prototype. The file's byte size is the caller's check,
 * against `INTEGRATION_ARCHIVE_LIMITS.messageBytes`, before parsing.
 *
 * The walk is iterative, so a hostile file cannot exhaust the stack.
 */
export function checkIntegrationMessages(parsed: unknown): IntegrationMessagesCheck {
  if (!isObject(parsed)) return { ok: false, reason: "not a JSON object" };
  const pending: Array<{ value: Record<string, unknown>; depth: number; path: string }> = [
    { value: parsed, depth: 1, path: "" },
  ];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (next.depth > MESSAGE_FILE_MAX_DEPTH) {
      return { ok: false, reason: `nested deeper than ${MESSAGE_FILE_MAX_DEPTH} levels` };
    }
    for (const [key, value] of Object.entries(next.value)) {
      const path = next.path ? `${next.path}.${key}` : key;
      if (key.includes(".")) return { ok: false, reason: `the key "${path}" contains a dot` };
      if (RESERVED_MESSAGE_KEYS.has(key)) {
        return { ok: false, reason: `the key "${path}" is reserved` };
      }
      if (isObject(value)) pending.push({ value, depth: next.depth + 1, path });
      else if (typeof value !== "string") {
        return { ok: false, reason: `the value at "${path}" is not a string` };
      }
    }
  }
  return { ok: true, messages: parsed as IntegrationMessages };
}
