import {
  INTAKE_CHUNK_BYTES,
  INTAKE_ERROR_CODES,
  INTAKE_TTL_MS,
  type IntakeChunk,
  type IntakeErrorCode,
  type IntakeItem,
  intakeChunkSchema,
  intakeIdSchema,
  intakeItemSchema,
  MAX_INTAKE_FILE_BYTES,
  MAX_INTAKE_INBOX_BYTES,
  MAX_INTAKE_ITEMS,
} from "@openmapx/core/navigation";
import { requireOptionalNativeModule } from "expo";
import { z } from "zod";

const MAX_ERRORS = 2;
// Both native stores generate lowercase UUIDv4 IDs. Refuse aliases before
// opening or removing a path on a case-insensitive filesystem.
const ownedId = intakeIdSchema.refine((id) => id[14] === "4" && id === id.toLowerCase());

/** Check the same display labels the two native inboxes write. Never repair
 * unexpected paths, provider metadata or mismatched extensions for the page. */
function validLabel(item: IntakeItem): boolean {
  if (item.kind === "text") return item.name === "Shared location";
  if (item.kind === "error") return item.name === "OpenMapX";
  const { name, format } = item;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || name.slice(dot + 1).toLowerCase() !== format || name.trim() !== name)
    return false;
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (
      char === "/" ||
      char === "\\" ||
      code < 32 ||
      code === 0xfeff ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      (code >= 0xd800 && code <= 0xdfff)
    )
      return false;
  }
  return true;
}

const listing = z
  .strictObject({
    items: z.array(intakeItemSchema).max(MAX_INTAKE_ITEMS + MAX_ERRORS),
  })
  .refine(({ items }) => {
    const now = Date.now();
    const ids = new Set<string>();
    let errors = 0;
    let bytes = 0;
    for (const item of items) {
      if (
        !ownedId.safeParse(item.id).success ||
        ids.has(item.id) ||
        !validLabel(item) ||
        item.createdAtMs > now ||
        now - item.createdAtMs >= INTAKE_TTL_MS
      )
        return false;
      ids.add(item.id);
      if (item.kind === "error") errors++;
      bytes += item.byteLength;
    }
    return (
      errors <= MAX_ERRORS &&
      items.length - errors <= MAX_INTAKE_ITEMS &&
      bytes <= MAX_INTAKE_INBOX_BYTES
    );
  });

function validChunk(chunk: IntakeChunk): boolean {
  // The wire schema already checks base64 syntax and padding. Native read
  // returns a full block except for the final, non-empty block.
  const padding = chunk.data.endsWith("==") ? 2 : chunk.data.endsWith("=") ? 1 : 0;
  const decoded = (chunk.data.length / 4) * 3 - padding;
  const end = chunk.offset + chunk.byteLength;
  return (
    decoded === chunk.byteLength &&
    decoded > 0 &&
    end <= MAX_INTAKE_FILE_BYTES &&
    (chunk.eof || (decoded === INTAKE_CHUNK_BYTES && end < MAX_INTAKE_FILE_BYTES))
  );
}

interface NativeIntake {
  isAvailableAsync(): Promise<boolean>;
  listAsync(): Promise<unknown>;
  readChunkAsync(id: string, offset: number): Promise<unknown>;
  completeAsync(id: string): Promise<unknown>;
  addListener(name: "onInboxChanged", listener: () => void): { remove(): void };
}
export class NativeIntakeError extends Error {
  constructor(readonly code: IntakeErrorCode | "navigation-unavailable") {
    super(code);
  }
}
export interface NativeIntakePort {
  available(): Promise<boolean>;
  list(): Promise<IntakeItem[]>;
  read(id: string, offset: number): Promise<IntakeChunk>;
  complete(id: string): Promise<void>;
  listen(listener: () => void): () => void;
}
export function createNativeIntakePort(): NativeIntakePort {
  let native: NativeIntake | null;
  try {
    native = requireOptionalNativeModule<NativeIntake>("OpenMapXIntake");
  } catch {
    native = null;
  }
  async function invoke(work: (module: NativeIntake) => Promise<unknown>): Promise<unknown> {
    if (!native) throw new NativeIntakeError("unavailable");
    let result: unknown;
    try {
      result = await work(native);
    } catch {
      throw new NativeIntakeError("unavailable");
    }
    if (result && typeof result === "object" && "errorCode" in result) {
      const code = (result as { errorCode?: unknown }).errorCode;
      throw new NativeIntakeError(
        typeof code === "string" && (INTAKE_ERROR_CODES as readonly string[]).includes(code)
          ? (code as IntakeErrorCode)
          : "unavailable",
      );
    }
    return result;
  }
  function validId(id: string): void {
    if (!ownedId.safeParse(id).success) throw new NativeIntakeError("invalid-data");
  }
  return {
    async available() {
      try {
        return (await native?.isAvailableAsync()) === true;
      } catch {
        return false;
      }
    },
    async list() {
      const parsed = listing.safeParse(await invoke((m) => m.listAsync()));
      if (!parsed.success) throw new NativeIntakeError("invalid-data");
      return parsed.data.items;
    },
    async read(id, offset) {
      validId(id);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > MAX_INTAKE_FILE_BYTES ||
        offset % INTAKE_CHUNK_BYTES !== 0
      )
        throw new NativeIntakeError("invalid-data");
      const parsed = intakeChunkSchema.safeParse(await invoke((m) => m.readChunkAsync(id, offset)));
      if (
        !parsed.success ||
        parsed.data.id !== id ||
        parsed.data.offset !== offset ||
        !validChunk(parsed.data)
      )
        throw new NativeIntakeError("invalid-data");
      return parsed.data;
    },
    async complete(id) {
      validId(id);
      const result = await invoke((m) => m.completeAsync(id));
      if (
        !z
          .object({ ok: z.literal(true) })
          .strict()
          .safeParse(result).success
      )
        throw new NativeIntakeError("invalid-data");
    },
    listen(listener) {
      if (!native) return () => undefined;
      try {
        const subscription = native.addListener("onInboxChanged", listener);
        return () => subscription.remove();
      } catch {
        return () => undefined;
      }
    },
  };
}
