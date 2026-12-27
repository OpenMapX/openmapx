import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { DIAGNOSTIC_CREDENTIAL_KEY_SOURCE, scrubSecrets } from "../scrub-secrets";
import { TOP_LEVEL_DOMAINS } from "./top-level-domains";

const QUOTED_CREDENTIAL = new RegExp(
  String.raw`\b((?:authorization|${DIAGNOSTIC_CREDENTIAL_KEY_SOURCE})\s*[:=]\s*)(["']).*$`,
  "gi",
);

export function safeProcessDiagnostic(message: string): string {
  return scrubSecrets(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: diagnostic sanitization intentionally strips C0/C1 controls.
    stripVTControlCharacters(message).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ""),
  ).replace(QUOTED_CREDENTIAL, "$1[redacted]");
}

export interface PersonalDataContext {
  domain?: string | null;
  instanceDir?: string | null;
}

export const MAX_DIAGNOSTIC_LINE_LENGTH = 8192;
const OVERSIZED_LINE = "[redacted: oversized diagnostic line]";
const URL = /(?<![a-z\d+.-])[a-z][a-z\d+.-]*:\/\/[^\s"'\\]+/gi;
const JWT = /(?<![\w-])[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![\w-])/g;
const EMAIL_CANDIDATE = /[\p{L}\p{N}.!#$%&'*+^_`{|}~@-]+/gu;
const UUID = /\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/gi;
const IP_CANDIDATE = /\[[\da-f:.]+\]|(?<![\w.:])[\da-f:.]+(?![\w.:])/gi;
const IPV4_CANDIDATE = /(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w.])/g;
const LABELED_IP_CANDIDATE = /[\w.:-]+/g;
const COORDINATE_NUMBER = String.raw`-?\d{1,3}\.\d{3,}`;
const NAMED_COORDINATES = new RegExp(
  String.raw`\b(?:lat=${COORDINATE_NUMBER}&lon=${COORDINATE_NUMBER}|lon=${COORDINATE_NUMBER}&lat=${COORDINATE_NUMBER})(?![\w.])`,
  "gi",
);
const COORDINATE_CANDIDATE = new RegExp(COORDINATE_NUMBER, "g");
const LABELED_COORDINATE = new RegExp(
  String.raw`\b(?:lat|lon|lng|latitude|longitude|x|y)["']?(?:\s*[:=]\s*|\s+)${COORDINATE_NUMBER}(?![\w.])`,
  "gi",
);
const HEX_TOKEN = /[\da-f]{32,}/gi;
const BASE64_TOKEN = /(?<![A-Za-z\d+/_-])[A-Za-z\d+/_-]{32,}={0,2}(?![A-Za-z\d+/_=-])/g;

export function normalizeDiagnosticLine(line: string): string {
  if (line.length > MAX_DIAGNOSTIC_LINE_LENGTH) return OVERSIZED_LINE;
  return (
    line
      // Normalize C1 before interpreting escape sequences to avoid consuming visible text.
      .replace(/[\x80-\x9f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, "\u0000")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: CSI, OSC and single-character ANSI escapes become separators.
      .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/g, "\u0000")
      // Rejoin a disguised credential key only. Other controls must still separate tokens.
      .replace(
        // biome-ignore lint/suspicious/noControlCharactersInRegex: detect interrupted keys before spacing controls.
        /(?<![\w\x00-\x1f\x7f\p{Cf}\p{M}-])[\w\x00-\x1f\x7f\p{Cf}\p{M}-]+(?=["']? *[:=])/gu,
        (key) => {
          // Join no more than the key needs: what stands before it can belong to the line above.
          const parts = key.split(/[^\w-]+/);
          for (let from = parts.length - 1; from >= 0; from--) {
            const joined = parts.slice(from).join("");
            if (isCredentialKey(joined)) return [...parts.slice(0, from), joined].join(" ");
          }
          return key;
        },
      )
      // biome-ignore lint/suspicious/noControlCharactersInRegex: controls must separate tokens before privacy matching.
      .replace(/[\x00-\x1f\x7f]+/g, " ")
  );
}

function isCredentialKey(key: string): boolean {
  const segments = key.replace(/([a-z\d])([A-Z])/g, "$1_$2");
  return (
    /(?:^|[-_])(?:pass(?:word|wd)?|secret|token|key|auth(?:orization)?|credentials?|cookie)(?:$|[-_])/i.test(
      segments,
    ) || /^(?:PGPASSWORD|apikey|accesskey|privatekey|accesstoken|refreshtoken)$/i.test(key)
  );
}

function scrubCredentials(text: string): string {
  const keys = /(?<![\w-])[\w-]+["']?\s*[:=]\s*/g;
  let end = 0;
  const parts: string[] = [];
  for (const match of text.matchAll(keys)) {
    if (match.index < end) continue;
    const key = /^[\w-]+/.exec(match[0])?.[0] ?? "";
    if (!isCredentialKey(key)) continue;
    const start = match.index + match[0].length;
    let cursor = start;
    const quote = text[start];
    if (/cookie|authorization/i.test(key)) {
      cursor = text.length;
    } else if (quote === '"' || quote === "'") {
      cursor += 1;
      while (cursor < text.length) {
        const character = text[cursor++];
        if (character === "\\") cursor = Math.min(cursor + 1, text.length);
        else if (character === quote) break;
      }
    } else {
      if (text.startsWith("[redacted]", start)) cursor += "[redacted]".length;
      while (cursor < text.length && !/[\s'"&,;)\]}]/.test(text[cursor] ?? "")) cursor += 1;
    }
    parts.push(text.slice(end, start), "[redacted]");
    end = cursor;
  }
  parts.push(text.slice(end));
  return parts.join("").replace(/AGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]+/gi, "<token>");
}

function withoutTrailing(text: string, characters: string): string {
  let end = text.length;
  while (end > 0 && characters.includes(text[end - 1] ?? "")) {
    if (text.endsWith("[redacted]", end)) break;
    end -= 1;
  }
  return text.slice(0, end);
}

function scrubUrls(text: string): string {
  return text.replace(URL, (candidate) => {
    const url = withoutTrailing(candidate, ")],.");
    const punctuation = candidate.slice(url.length);
    const schemeEnd = url.indexOf("://") + 3;
    const tailOffset = url.slice(schemeEnd).search(/[/?#]/);
    const authorityEnd = tailOffset < 0 ? url.length : schemeEnd + tailOffset;
    const authority = url.slice(schemeEnd, authorityEnd);
    const at = authority.lastIndexOf("@");
    const host = at < 0 ? authority : `<credentials>@${authority.slice(at + 1)}`;
    const tail = url.slice(authorityEnd);
    return `${url.slice(0, schemeEnd)}${host}${tail && tail !== "/" ? "/<path>" : tail}${punctuation}`;
  });
}

function scrubDomain(text: string, domain: string): string {
  const lowerDomain = domain.toLowerCase();
  return text.replace(/[\p{L}\p{N}.-]+/gu, (candidate) => {
    const host = withoutTrailing(candidate, ".");
    const lower = host.toLowerCase();
    return lower === lowerDomain || lower.endsWith(`.${lowerDomain}`)
      ? `<domain>${candidate.slice(host.length)}`
      : candidate;
  });
}

function scrubCoordinatePairs(text: string): string {
  const numbers = [...text.matchAll(COORDINATE_CANDIDATE)];
  const parts: string[] = [];
  let end = 0;
  for (let index = 0; index + 1 < numbers.length; index += 1) {
    const first = numbers[index];
    const second = numbers[index + 1];
    if (!first || !second) continue;
    const gap = text.slice(first.index + first[0].length, second.index);
    const separator = gap
      .trim()
      .replace(/^[NSEW]\b\s*/i, "")
      .toLowerCase();
    if (gap.length === 0 || !["", ",", ";", "%2c", "%3b"].includes(separator)) continue;
    parts.push(text.slice(end, first.index), "<coordinate>");
    end = second.index + second[0].length;
    const hemisphere = /^\s*[NSEW]\b/i.exec(text.slice(end));
    if (hemisphere) end += hemisphere[0].length;
    index += 1;
  }
  parts.push(text.slice(end));
  return parts.join("");
}

function scrubPath(text: string, path: string): string {
  return text.replaceAll(path, (match, offset: number) => {
    const before = text[offset - 1];
    const after = text[offset + match.length];
    return (!before || !/[\p{L}\p{N}_./~-]/u.test(before)) &&
      (!after || after === "/" || !/[\p{L}\p{N}_.~-]/u.test(after))
      ? "<instance>"
      : match;
  });
}

export function scrubPersonalData(text: string, context: PersonalDataContext): string {
  let scrubbed = scrubUrls(scrubCredentials(normalizeDiagnosticLine(text)));
  scrubbed = scrubbed.replace(JWT, "<token>").replace(EMAIL_CANDIDATE, (candidate) => {
    const at = Math.max(candidate.lastIndexOf("@"), candidate.toLowerCase().lastIndexOf("%40"));
    if (at <= 0) return candidate;
    const host = candidate.slice(at + (candidate[at] === "@" ? 1 : 3));
    return host.includes(".") || host.toLowerCase() === "localhost" ? "<email>" : candidate;
  });
  if (context.domain) {
    scrubbed = scrubDomain(scrubbed, context.domain);
    const labels = context.domain.split(".");
    if (labels.length >= 3) scrubbed = scrubDomain(scrubbed, labels.slice(1).join("."));
  }
  if (context.instanceDir) {
    const directory = withoutTrailing(context.instanceDir, "/") || "/";
    scrubbed = scrubPath(scrubbed, directory);
    const home = /^\/(?:home|Users)\/[^/]+/.exec(directory)?.[0];
    if (home) scrubbed = scrubPath(scrubbed, home);
  }
  scrubbed = scrubbed.replace(/\?\S+/g, "?<query>").replace(UUID, "<uuid>");
  scrubbed = scrubbed.replace(IP_CANDIDATE, (candidate) => {
    const bracketed = candidate.startsWith("[");
    const address = bracketed ? candidate.slice(1, -1) : withoutTrailing(candidate, ".");
    const normalized = address.includes(":") ? address : address.split(".").map(Number).join(".");
    if (isIP(normalized)) return `<ip>${bracketed ? "" : candidate.slice(address.length)}`;
    const withPort = /^(\d{1,3}(?:\.\d{1,3}){3})(:\d{1,5})$/.exec(address);
    if (withPort?.[1] && isIP(withPort[1].split(".").map(Number).join("."))) {
      return `<ip>${withPort[2]}${candidate.slice(address.length)}`;
    }
    return candidate;
  });
  // An IPv6 literal is at most 45 characters, even with an IPv4 tail.
  scrubbed = scrubbed.replace(LABELED_IP_CANDIDATE, (candidate) => {
    const token = withoutTrailing(candidate, ".");
    for (let i = Math.max(1, token.length - 46); i < token.length; i++) {
      if (token[i] === ":" && isIP(token.slice(i + 1)) === 6) {
        return `${token.slice(0, i + 1)}<ip>${candidate.slice(token.length)}`;
      }
    }
    return candidate;
  });
  scrubbed = scrubbed.replace(IPV4_CANDIDATE, (candidate) =>
    isIP(candidate.split(".").map(Number).join(".")) === 4 ? "<ip>" : candidate,
  );
  scrubbed = scrubCoordinatePairs(scrubbed.replace(NAMED_COORDINATES, "<coordinate>")).replace(
    LABELED_COORDINATE,
    "<coordinate>",
  );
  return scrubbed.replace(HEX_TOKEN, "<token>").replace(BASE64_TOKEN, (candidate) => {
    return /\d/.test(candidate) && /[A-Z]/.test(candidate) && /[a-z]/.test(candidate)
      ? "<token>"
      : candidate;
  });
}

// These operation and job names end in real top-level domains. Match the
// whole identifier so a different host in the same namespace is still removed.
const DOTTED_IDENTIFIERS = new Set([
  "backup.copy.run",
  "backup.schedule.run",
  "configuration.candidate.read",
  "data.operation.run",
]);

// Reserved and private-use suffixes outside the root zone that still name
// hosts on an operator's network.
const PRIVATE_SUFFIXES = new Set([
  "corp",
  "example",
  "home",
  "internal",
  "intranet",
  "lan",
  "local",
  "localdomain",
  "localhost",
]);

export function removeLinks(text: string): string {
  const line = normalizeDiagnosticLine(text)
    .replace(URL, "[link removed]")
    .replace(/\/\/[^\s"'\\]+/g, "[link removed]");
  const parts: string[] = [];
  let end = 0;
  // `@`, `+`, `_` and `%` keep a mail address's local part in the same token,
  // so the whole address goes, not only its domain.
  for (const match of line.matchAll(/\(?[\p{L}\p{N}\p{M}._%+@-]+/gu)) {
    if (match.index < end) continue;
    const host = withoutTrailing(match[0].replace(/^\(/, ""), ".");
    const dot = host.lastIndexOf(".");
    if (dot <= 0) continue;
    const suffix = domainToASCII(host.slice(dot + 1)).toLowerCase();
    const www = /^www\./i.test(host);
    if (!www && !PRIVATE_SUFFIXES.has(suffix) && !TOP_LEVEL_DOMAINS.has(suffix)) continue;
    const after = match.index + match[0].length;
    const tail = /^(?::\d+)?(?:[/?#][^\s"'\\]*)?/.exec(line.slice(after))?.[0] ?? "";
    if (
      !tail &&
      !www &&
      (DOTTED_IDENTIFIERS.has(host) ||
        ["js", "ts", "py", "sh", "md", "rs", "cs", "pl"].includes(suffix))
    )
      continue;
    parts.push(line.slice(end, match.index), "[link removed]");
    end = after + tail.length;
  }
  return parts.join("") + line.slice(end);
}

/** Operator-safe status text. Rich worker artifacts stay in their trusted store. */
export function dataExecutionDiagnostic(value: string): { message: string; truncated: boolean } {
  const safe = scrubSecrets(stripVTControlCharacters(value))
    // biome-ignore lint/suspicious/noControlCharactersInRegex: remove C0/C1 diagnostic controls.
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
    .replace(/(^|[\s("'=])\/(?:[^\s"'<>]+)/g, "$1[host-path]")
    .replace(/\b[A-Za-z]:\\[^\s"'<>]+/g, "[host-path]");
  let message = "",
    bytes = 0;
  for (const character of safe) {
    const width = Buffer.byteLength(character);
    if (bytes + width > 4096) break;
    message += character;
    bytes += width;
  }
  return { message, truncated: message.length < safe.length };
}

/** One line of a data job's message that is safe to show: it can quote the output of a script. */
export function dataJobMessage(message: string): string {
  // One line before anything is redacted: a line break can stand between a credential
  // and its name, or within the name.
  const lines = message.slice(0, MAX_DIAGNOSTIC_LINE_LENGTH).replace(/[\r\n]\s*/g, "\n");
  const joined = normalizeDiagnosticLine(lines);
  const line = dataExecutionDiagnostic(joined.replace(/\s+/g, " ")).message;
  return scrubPersonalData(safeProcessDiagnostic(line), {}).trim().slice(0, 1024);
}

const BUSY_REASONS = new Map<string | undefined, string>([
  ["DATA_JOB_RUNNING", "another data job is running. Try again when it has finished."],
  [
    "configuration_maintenance_busy",
    "another data job or a configuration change is in progress. Try again when it has finished.",
  ],
]);

/** Why Data Manager refused a request, from the message and the code of its answer. */
export function dataRefusalMessage(message: string, code?: string): string {
  return BUSY_REASONS.get(code) ?? BUSY_REASONS.get(message) ?? dataJobMessage(message);
}
