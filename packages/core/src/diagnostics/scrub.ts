import { isIP } from "node:net";
import { stripVTControlCharacters } from "node:util";
import { DIAGNOSTIC_CREDENTIAL_KEY_SOURCE, scrubSecrets } from "../scrub-secrets";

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

const USERINFO = /\b([a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/gi;
const JWT = /(?<![\w-])[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![\w-])/g;
const EMAIL = /[a-z\d.!#$%&'*+^_`{|}~-]+@[a-z\d](?:[a-z\d.-]*[a-z\d])?\.[a-z]{2,}/gi;
// The authority can already contain <credentials> and <domain> placeholders.
const URL_TAIL =
  /\b([a-z][a-z\d+.-]*:\/\/[^/\s?#"']+)([/?#](?:<(?:credentials|token|email|domain|instance)>|[^\s"'<>])*)/gi;
const UUID = /\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/gi;
const IP_CANDIDATE =
  /\[[\da-f:.]+\]|(?<![\w.:])[\da-f]*:[\da-f:.]+(?![\w.:])|(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)/gi;
const COORDINATE_NUMBER = String.raw`-?\d{1,3}\.\d{3,}`;
const NAMED_COORDINATES = new RegExp(
  String.raw`\b(?:lat=${COORDINATE_NUMBER}&lon=${COORDINATE_NUMBER}|lon=${COORDINATE_NUMBER}&lat=${COORDINATE_NUMBER})(?![\w.])`,
  "gi",
);
const COORDINATES = new RegExp(
  String.raw`(?<![\w.-])${COORDINATE_NUMBER}(?:\s*[,;]\s*|\s+)${COORDINATE_NUMBER}(?![\w.])`,
  "g",
);
const HEX_TOKEN = /[\da-f]{32,}/gi;
const BASE64_TOKEN = /(?<![A-Za-z\d+/_=-])[A-Za-z\d+/_-]{32,}={0,2}(?![A-Za-z\d+/_=-])/g;

function scrubDomain(text: string, domain: string): string {
  const escaped = domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(
    new RegExp(String.raw`(?<![a-z\d.-])(?:[a-z\d-]+\.)*${escaped}(?![a-z\d-]|\.[a-z\d-])`, "gi"),
    "<domain>",
  );
}

export function scrubPersonalData(text: string, context: PersonalDataContext): string {
  let scrubbed = text.replace(USERINFO, "$1<credentials>@");
  scrubbed = scrubbed.replace(JWT, "<token>").replace(EMAIL, "<email>");
  if (context.domain) {
    scrubbed = scrubDomain(scrubbed, context.domain);
    const labels = context.domain.split(".");
    if (labels.length >= 3) scrubbed = scrubDomain(scrubbed, labels.slice(1).join("."));
  }
  if (context.instanceDir) {
    const directory = context.instanceDir.replace(/\/+$/, "") || "/";
    scrubbed = scrubbed.replaceAll(directory, "<instance>");
  }
  scrubbed = scrubbed.replace(URL_TAIL, (_match, authority: string, tail: string) =>
    tail === "/" ? `${authority}/` : `${authority}/<path>`,
  );
  scrubbed = scrubbed.replace(/\?\S+/g, "?<query>").replace(UUID, "<uuid>");
  scrubbed = scrubbed.replace(IP_CANDIDATE, (candidate) => {
    const bracketed = candidate.startsWith("[");
    const address = bracketed ? candidate.slice(1, -1) : candidate.replace(/\.+$/, "");
    return isIP(address) ? `<ip>${bracketed ? "" : candidate.slice(address.length)}` : candidate;
  });
  scrubbed = scrubbed
    .replace(NAMED_COORDINATES, "<coordinate>")
    .replace(COORDINATES, "<coordinate>");
  return scrubbed.replace(HEX_TOKEN, "<token>").replace(BASE64_TOKEN, (candidate) => {
    return /\d/.test(candidate) && /[A-Z]/.test(candidate) && /[a-z]/.test(candidate)
      ? "<token>"
      : candidate;
  });
}

export function removeLinks(text: string): string {
  return text.replace(/\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+/gi, "[link removed]");
}
