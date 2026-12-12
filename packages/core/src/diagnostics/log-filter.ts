import {
  MAX_DIAGNOSTIC_LINE_LENGTH,
  normalizeDiagnosticLine,
  type PersonalDataContext,
  safeProcessDiagnostic,
  scrubPersonalData,
} from "./scrub";

export const PINO_SERVICE_IDS = ["api", "data-manager"] as const;
export const GEOCODER_SERVICE_PATTERN = /^(?:nominatim|photon|tachyon|pelias.*)$/i;
const PRIVATE_SERVICE_PATTERN = /^(?:dawarich(?:-.*)?|local-ai)$/i;
const REQUEST_LINE = new RegExp(
  String.raw`\b(?:${["GET", "POST", "PUT", "DELETE", "HEAD", "PATCH", "OPTIONS"]
    .map((word) => [...word].join(String.raw`\s*`))
    .join("|")})\s+/`,
);
const DATABASE_LINE = new RegExp(
  String.raw`(?:${["DETAIL", "STATEMENT", "CONTEXT", "HINT"]
    .map((word) => [...word].join(String.raw`\s*`))
    .join("|")})\s*:`,
  "i",
);

export function isDroppedLine(serviceId: string | null, line: string): boolean {
  if (line.length > MAX_DIAGNOSTIC_LINE_LENGTH) return true;
  const normalized = normalizeDiagnosticLine(line).replace(/[\p{Cf}\p{M}]/gu, " ");
  return (
    REQUEST_LINE.test(normalized) ||
    DATABASE_LINE.test(normalized) ||
    (serviceId !== null &&
      (GEOCODER_SERVICE_PATTERN.test(serviceId) || PRIVATE_SERVICE_PATTERN.test(serviceId)))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function renderPinoLine(line: string): string | null {
  try {
    const record: unknown = JSON.parse(line);
    if (!isRecord(record)) return null;
    const { time, level, msg, err } = record;
    if (
      (typeof time !== "number" && typeof time !== "string") ||
      typeof level !== "number" ||
      !Number.isFinite(level) ||
      typeof msg !== "string"
    ) {
      return null;
    }
    const timestamp = new Date(time).toISOString();
    const errorType = isRecord(err) && typeof err.type === "string" ? ` (${err.type})` : "";
    return `${timestamp} ${level} ${msg}${errorType}`;
  } catch {
    return null;
  }
}

export function filterServiceLogLines(
  serviceId: string,
  lines: readonly string[],
  context: PersonalDataContext,
): { lines: string[]; dropped: number } {
  const filtered: string[] = [];
  let dropped = 0;
  const pino = PINO_SERVICE_IDS.some((id) => id === serviceId);
  for (const line of lines) {
    const rendered =
      line.length > MAX_DIAGNOSTIC_LINE_LENGTH ? null : pino ? renderPinoLine(line) : line;
    if (rendered === null || isDroppedLine(serviceId, rendered)) {
      dropped += 1;
      continue;
    }
    filtered.push(
      scrubPersonalData(safeProcessDiagnostic(normalizeDiagnosticLine(rendered)), context),
    );
  }
  return { lines: filtered, dropped };
}

export function filterText(text: string, context: PersonalDataContext): string {
  return text
    .split("\n")
    .filter((line) => !isDroppedLine(null, line))
    .map((line) => scrubPersonalData(safeProcessDiagnostic(normalizeDiagnosticLine(line)), context))
    .join("\n");
}
