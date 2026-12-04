import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Workspace references are closed transitively. External dependency and library types
// stay by name; their compatibility is governed by the package dependency ranges.
//
// Tag an interface declaration with `@hostImplemented` only when an author never writes
// an object of that type (the OpenMapX host constructs it and tests use an SDK factory
// or a `Partial` seam, for example `IntegrationContext` or `WebSdk`). Once a report is
// frozen, adding a required member to a `@hostImplemented` interface requires a minor
// bump unless an untagged type alias intersects that interface; untagged interfaces
// default to author-implemented, where adding a required member requires a major bump.
// Adding or removing `@hostImplemented` on a frozen interface counts as a changed entry
// and requires a major bump.
/**
 * @typedef {object} Deprecation
 * @property {string} since
 * @property {string} sinceDate
 * @property {string} removableFrom
 * @property {string} removableAfter
 * @property {string} note
 */

/**
 * @typedef {object} ApiMember
 * @property {string} signature
 * @property {string[]} [modifiers]
 * @property {Deprecation} [deprecated]
 */

/**
 * @typedef {object} ApiExport
 * @property {"function" | "class" | "interface" | "type" | "const" | "enum" | "namespace"} kind
 * @property {string} signature
 * @property {string[]} [modifiers]
 * @property {boolean} [hostImplemented]
 * @property {Record<string, ApiMember>} [members]
 * @property {Deprecation} [deprecated]
 */

/**
 * @typedef {object} ApiReport
 * @property {1} schemaVersion
 * @property {string} package
 * @property {"platform" | "webPlatform"} governedBy
 * @property {string} version
 * @property {boolean} frozen
 * @property {Record<string, Record<string, ApiExport>>} entries
 * @property {Record<string, ApiExport>} [referenced]
 */

/** @type {readonly { directory: string; governedBy: "platform" | "webPlatform"; contract?: string }[]} */
export const REPORTED_PACKAGES = [
  { directory: "packages/integration-sdk", governedBy: "platform" },
  { directory: "packages/web-sdk", governedBy: "webPlatform", contract: "WebSdk" },
];

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLATFORM_FILE = "packages/extension-contracts/src/platform.ts";
const TYPE_FORMAT_FLAGS = ts.TypeFormatFlags.NoTruncation;
const DEPRECATION_PATTERN =
  /^since (\d+\.\d+) \((\d{4}-\d{2}-\d{2})\); removable from (\d+\.\d+) and after (\d{4}-\d{2}-\d{2})\. (.+)$/;
const VALUE_KINDS = new Set(["const", "function", "class", "enum", "namespace"]);

function compareCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort(compareCodeUnit)) {
      const next = value[key];
      if (next !== undefined) out[key] = sortKeys(next);
    }
    return out;
  }
  return value;
}

/**
 * @param {ApiReport} report
 * @returns {string}
 */
export function serializeReport(report) {
  return `${JSON.stringify(sortKeys(report), null, 2)}\n`;
}

function toPosixPath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function readPlatformVersions(root) {
  const fullPath = resolve(root, PLATFORM_FILE);
  if (!existsSync(fullPath)) {
    throw new Error(`Platform version file not found: ${PLATFORM_FILE}`);
  }
  const source = readFileSync(fullPath, "utf8");
  const pattern = /export const (WEB_)?PLATFORM_VERSION = "(\d+\.\d+)";/g;
  let platform = null;
  let webPlatform = null;
  for (const match of source.matchAll(pattern)) {
    if (match[1] === "WEB_") webPlatform = match[2];
    else platform = match[2];
  }
  if (!platform || !webPlatform) {
    throw new Error(
      `Missing PLATFORM_VERSION or WEB_PLATFORM_VERSION declaration in ${PLATFORM_FILE}; expected a line: export const PLATFORM_VERSION = "<major>.<minor>"; (or WEB_PLATFORM_VERSION).`,
    );
  }
  return { platform, webPlatform };
}

function parseMajorMinor(version) {
  const match = /^(\d+)\.(\d+)$/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

function parseSemverMajorMinor(version) {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

function parseIsoDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function addSixCalendarMonths({ year, month, day }) {
  const totalMonths = year * 12 + (month - 1) + 6;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const lastDayOfMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const targetDay = Math.min(day, lastDayOfMonth);
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}

/**
 * @param {string} text
 * @returns {Deprecation | { error: string }}
 */
export function parseDeprecation(text) {
  const normalized = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const match = DEPRECATION_PATTERN.exec(normalized);
  if (!match) {
    return {
      error:
        "Deprecation tag does not match required form: since <major.minor> (<YYYY-MM-DD>); removable from <major.minor> and after <YYYY-MM-DD>. <note>",
    };
  }
  const [, since, sinceDate, removableFrom, removableAfter, note] = match;
  const sinceParts = parseMajorMinor(since);
  const removableParts = parseMajorMinor(removableFrom);
  const parsedSinceDate = parseIsoDate(sinceDate);
  const parsedRemovableAfter = parseIsoDate(removableAfter);
  if (!sinceParts || !removableParts || !parsedSinceDate || !parsedRemovableAfter) {
    return {
      error: "Deprecation tag does not match required form: invalid version or ISO date.",
    };
  }
  const [sinceMajor, sinceMinor] = sinceParts;
  const [remMajor, remMinor] = removableParts;
  const validVersionWindow =
    (remMajor === sinceMajor && remMinor >= sinceMinor + 2) ||
    (remMajor === sinceMajor + 1 && remMinor === 0);
  if (!validVersionWindow) {
    return {
      error: `removableFrom (${removableFrom}) must be at least two minor versions after since (${since}) or the next major (${sinceMajor + 1}.0).`,
    };
  }
  const earliestRemovalDate = addSixCalendarMonths(parsedSinceDate);
  if (removableAfter < earliestRemovalDate) {
    return {
      error: `removableAfter (${removableAfter}) must be at least six months after sinceDate (${sinceDate}) (earliest ${earliestRemovalDate}).`,
    };
  }
  return {
    since,
    sinceDate,
    removableFrom,
    removableAfter,
    note,
  };
}

function versionAtLeast(actual, minimum) {
  const a = parseMajorMinor(actual);
  const b = parseMajorMinor(minimum);
  if (!a || !b) return false;
  return a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1]);
}

function referencedDeclarationName(key) {
  if (key.startsWith('"')) {
    const endQuote = key.lastIndexOf('"');
    if (endQuote > 0 && key[endQuote + 1] === "@") return key.slice(0, endQuote + 1);
    return key;
  }
  const at = key.indexOf("@");
  return at === -1 ? key : key.slice(0, at);
}

function modifiersEqual(a, b) {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function parseTypeAliasSignature(signature) {
  let code;
  if (signature.startsWith("<")) {
    let depth = 0;
    let closeIndex = -1;
    for (let i = 0; i < signature.length; i += 1) {
      const ch = signature[i];
      if (ch === "<") depth += 1;
      else if (ch === ">") {
        depth -= 1;
        if (depth === 0) {
          closeIndex = i;
          break;
        }
      }
    }
    code =
      closeIndex !== -1
        ? `type Report${signature.slice(0, closeIndex + 1)} = ${signature.slice(closeIndex + 1)}`
        : `type Report = ${signature}`;
  } else {
    code = `type Report = ${signature}`;
  }
  const source = ts.createSourceFile("alias.ts", code, ts.ScriptTarget.Latest);
  const stmt = source.statements[0];
  return stmt && ts.isTypeAliasDeclaration(stmt) ? stmt.type : null;
}

function typeReferenceName(typeName) {
  if (ts.isIdentifier(typeName)) return typeName.text;
  if (ts.isQualifiedName(typeName)) return typeName.right.text;
  return null;
}

function unwrapParens(node) {
  let current = node;
  while (ts.isParenthesizedTypeNode(current)) current = current.type;
  return current;
}

function collectIntersectedByUntaggedAlias(report) {
  const intersected = new Set();
  const directAliases = new Map();
  const inspectRecord = (name, record) => {
    if (record.kind !== "type" || !record.signature) return;
    const typeNode = parseTypeAliasSignature(record.signature);
    if (!typeNode) return;
    const unwrappedRoot = unwrapParens(typeNode);
    if (ts.isTypeReferenceNode(unwrappedRoot)) {
      const target = typeReferenceName(unwrappedRoot.typeName);
      if (target) {
        const declName = referencedDeclarationName(name);
        let targets = directAliases.get(declName);
        if (!targets) {
          targets = new Set();
          directAliases.set(declName, targets);
        }
        targets.add(target);
      }
    }
    const collectConstituents = (node) => {
      const unwrapped = unwrapParens(node);
      if (ts.isIntersectionTypeNode(unwrapped)) {
        for (const item of unwrapped.types) collectConstituents(item);
      } else if (ts.isTypeReferenceNode(unwrapped)) {
        const target = typeReferenceName(unwrapped.typeName);
        if (target) intersected.add(target);
      }
    };
    const visit = (node) => {
      if (ts.isIntersectionTypeNode(node)) {
        collectConstituents(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(typeNode);
  };
  for (const entryMap of Object.values(report.entries ?? {})) {
    for (const [name, record] of Object.entries(entryMap)) {
      inspectRecord(name, record);
    }
  }
  for (const [key, record] of Object.entries(report.referenced ?? {})) {
    inspectRecord(key, record);
  }
  const queue = [...intersected];
  while (queue.length > 0) {
    const current = queue.pop();
    for (const target of directAliases.get(current) ?? []) {
      if (!intersected.has(target)) {
        intersected.add(target);
        queue.push(target);
      }
    }
  }
  return intersected;
}

/**
 * @param {{ base: ApiReport | null; head: ApiReport; today: string }} options
 * @returns {string[]}
 */
export function compareReports({ base, head, today }) {
  if (!base || (!base.frozen && !head.frozen)) return [];
  if (base.frozen && !head.frozen) return [`${head.package}: frozen cannot be set back to false.`];
  const constantName =
    head.governedBy === "webPlatform" ? "WEB_PLATFORM_VERSION" : "PLATFORM_VERSION";
  const baseVersion = parseMajorMinor(base.version);
  const headVersion = parseMajorMinor(head.version);
  if (!baseVersion || !headVersion) {
    return [
      `${head.package}: invalid report version (base ${base.version}, head ${head.version}).`,
    ];
  }
  const [baseMajor] = baseVersion;
  const [headMajor] = headVersion;

  const canRemove = (deprecated) =>
    Boolean(deprecated) &&
    headMajor > baseMajor &&
    versionAtLeast(head.version, deprecated.removableFrom) &&
    today >= deprecated.removableAfter;

  const removalFailure = (subpath, symbolName, deprecated) => {
    if (!deprecated) {
      return `${head.package} ${subpath} ${symbolName} was removed without prior deprecation. Removal is breaking: raise ${constantName} to the next major after deprecation, or restore it.`;
    }
    if (headMajor <= baseMajor) {
      return `${head.package} ${subpath} ${symbolName} cannot be removed in the same major version (${base.version} -> ${head.version}). Removal is breaking: raise ${constantName} to the next major.`;
    }
    if (!versionAtLeast(head.version, deprecated.removableFrom)) {
      return `${head.package} ${subpath} ${symbolName} cannot be removed before version ${deprecated.removableFrom} (head is ${head.version}).`;
    }
    return `${head.package} ${subpath} ${symbolName} cannot be removed before ${deprecated.removableAfter} (today is ${today}).`;
  };

  const failures = [];
  let additions = 0;
  const intersectedByUntaggedAlias = collectIntersectedByUntaggedAlias(base);
  const pushChanged = (target, subpath, label) => {
    if (headMajor > baseMajor) return;
    target.push(
      `${head.package} ${subpath} ${label} changed its signature. A changed signature is a breaking change: raise ${constantName} to the next major, or restore it and add a new export.`,
    );
  };
  const pushAddedRequired = (target, subpath, label) => {
    if (headMajor > baseMajor) return;
    target.push(
      `${head.package} ${subpath} ${label} is a newly added required member. Adding a required member is a breaking change: raise ${constantName} to the next major, or make it optional.`,
    );
  };
  const compareRecord = (before, after, subpath, label, outFailures, outAdditions) => {
    if (
      before.signature !== after.signature ||
      before.kind !== after.kind ||
      !modifiersEqual(before.modifiers, after.modifiers) ||
      Boolean(before.hostImplemented) !== Boolean(after.hostImplemented)
    ) {
      pushChanged(outFailures, subpath, label);
    }
    const baseDeclName = referencedDeclarationName(label.split(".").pop() ?? label);
    compareMap(
      before.members ?? {},
      after.members ?? {},
      subpath,
      `${label}.`,
      true,
      Boolean(before.hostImplemented) && !intersectedByUntaggedAlias.has(baseDeclName),
      outFailures,
      outAdditions,
    );
  };
  const compareMap = (
    prev,
    next,
    subpath,
    parent = "",
    members = false,
    hostImplemented = false,
    outFailures = failures,
    outAdditions = { count: 0 },
  ) => {
    for (const [name, before] of Object.entries(prev)) {
      const after = next[name];
      const label = `${parent}${name}`;
      if (!after) {
        const counterpart = name.endsWith("?") ? name.slice(0, -1) : `${name}?`;
        if (members && next[counterpart]) pushChanged(outFailures, subpath, label);
        else if (!canRemove(before.deprecated))
          outFailures.push(removalFailure(subpath, label, before.deprecated));
        continue;
      }
      compareRecord(before, after, subpath, label, outFailures, outAdditions);
    }
    for (const name of Object.keys(next)) {
      if (name in prev) continue;
      const counterpart = name.endsWith("?") ? name.slice(0, -1) : `${name}?`;
      if (members && counterpart in prev) continue;
      if (members && !name.endsWith("?") && !hostImplemented) {
        pushAddedRequired(outFailures, subpath, `${parent}${name}`);
      } else {
        outAdditions.count += 1;
      }
    }
  };
  const entryAdditions = { count: 0 };
  for (const subpath of new Set([...Object.keys(base.entries), ...Object.keys(head.entries)])) {
    compareMap(
      base.entries[subpath] ?? {},
      head.entries[subpath] ?? {},
      subpath,
      "",
      false,
      false,
      failures,
      entryAdditions,
    );
  }
  additions += entryAdditions.count;

  const baseRefGroups = new Map();
  for (const [key, record] of Object.entries(base.referenced ?? {})) {
    const declName = referencedDeclarationName(key);
    let list = baseRefGroups.get(declName);
    if (!list) {
      list = [];
      baseRefGroups.set(declName, list);
    }
    list.push({ key, record });
  }
  const headRefGroups = new Map();
  for (const [key, record] of Object.entries(head.referenced ?? {})) {
    const declName = referencedDeclarationName(key);
    let list = headRefGroups.get(declName);
    if (!list) {
      list = [];
      headRefGroups.set(declName, list);
    }
    list.push({ id: `ref:${key}`, record });
  }
  for (const [declName, baseItems] of baseRefGroups) {
    const candidates = [...(headRefGroups.get(declName) ?? [])];
    for (const [subpath, headMap] of Object.entries(head.entries ?? {})) {
      if (declName in headMap && !(declName in (base.entries?.[subpath] ?? {}))) {
        candidates.push({ id: `entry:${subpath}:${declName}`, record: headMap[declName] });
      }
    }
    if (candidates.length === 0) continue;
    const claimed = new Set();
    const pendingItems = [];
    for (const item of baseItems) {
      let exactIndex = -1;
      for (let i = 0; i < candidates.length; i += 1) {
        if (claimed.has(i)) continue;
        const probeFailures = [];
        const probeAdditions = { count: 0 };
        compareRecord(
          item.record,
          candidates[i].record,
          "referenced",
          declName,
          probeFailures,
          probeAdditions,
        );
        if (probeFailures.length === 0 && probeAdditions.count === 0) {
          exactIndex = i;
          break;
        }
      }
      if (exactIndex !== -1) claimed.add(exactIndex);
      else pendingItems.push(item);
    }
    for (const item of pendingItems) {
      let best = null;
      for (let i = 0; i < candidates.length; i += 1) {
        if (claimed.has(i)) continue;
        const probeFailures = [];
        const probeAdditions = { count: 0 };
        compareRecord(
          item.record,
          candidates[i].record,
          "referenced",
          declName,
          probeFailures,
          probeAdditions,
        );
        if (
          !best ||
          probeFailures.length < best.failures.length ||
          (probeFailures.length === best.failures.length &&
            probeAdditions.count < best.additions.count)
        ) {
          best = { index: i, failures: probeFailures, additions: probeAdditions };
        }
      }
      if (!best) continue;
      claimed.add(best.index);
      failures.push(...best.failures);
      additions += best.additions.count;
    }
  }

  if (additions && !versionAtLeast(head.version, `${baseMajor}.${baseVersion[1] + 1}`)) {
    failures.push(
      `${head.package}: ${additions} entries or optional members added; raise ${constantName} to the next minor before release.`,
    );
  }
  return failures;
}

/**
 * @param {{ packageVersion: string; constant: string; frozen: boolean; pendingMinor: boolean; packageName?: string; constantName?: string }} options
 * @returns {string | null}
 */
export function checkVersionTie({
  packageVersion,
  constant,
  frozen,
  pendingMinor,
  packageName = "package",
  constantName = "PLATFORM_VERSION",
}) {
  const pkg = parseSemverMajorMinor(packageVersion);
  const proto = parseMajorMinor(constant);
  const failMessage = `${packageName} is ${packageVersion} but ${constantName} is ${constant}.`;
  if (!pkg || !proto) return failMessage;
  const [pkgMajor, pkgMinor] = pkg;
  const [protoMajor, protoMinor] = proto;
  if (pkgMajor !== protoMajor) return failMessage;
  if (frozen) {
    const minorMatches =
      pkgMinor === protoMinor || (Boolean(pendingMinor) && pkgMinor === protoMinor - 1);
    if (!minorMatches) return failMessage;
  }
  return null;
}

function extractExportTarget(target) {
  if (typeof target === "string") return target;
  if (target && typeof target === "object") {
    if ("types" in target) {
      const resolved = extractExportTarget(target.types);
      if (resolved) return resolved;
    }
    if ("default" in target) {
      const resolved = extractExportTarget(target.default);
      if (resolved) return resolved;
    }
  }
  return null;
}

function resolvePackageEntries(pkgDir, pkgJson) {
  const rawExports = pkgJson.exports;
  if (!rawExports) return [];
  const entries = [];
  if (typeof rawExports === "string") {
    if (rawExports.endsWith(".ts") || rawExports.endsWith(".tsx")) {
      entries.push({ subpath: ".", filePath: resolve(pkgDir, rawExports) });
    }
    return entries;
  }
  for (const subpath of Object.keys(rawExports).sort(compareCodeUnit)) {
    const target = extractExportTarget(rawExports[subpath]);
    if (!target || (!target.endsWith(".ts") && !target.endsWith(".tsx"))) continue;
    entries.push({ subpath, filePath: resolve(pkgDir, target) });
  }
  return entries;
}

function parsePackageTsConfig(pkgDir) {
  const configPath = resolve(pkgDir, "tsconfig.json");
  const parseConfigHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, undefined, parseConfigHost);
  if (!parsed) {
    throw new Error(`Could not read TypeScript configuration at ${configPath}`);
  }
  const options = {
    ...parsed.options,
    skipLibCheck: true,
    noEmit: true,
  };
  const comparable = { ...options };
  delete comparable.configFilePath;
  return {
    options,
    key: JSON.stringify(sortKeys(comparable)),
  };
}

function createProgramForGroup(rootFiles, options) {
  const sortedRoots = [...new Set(rootFiles)].sort(compareCodeUnit);
  return ts.createProgram(sortedRoots, options);
}

function resolveRootPrefixes(root) {
  const resolved = toPosixPath(resolve(root)).replace(/\/+$/, "");
  const prefixes = [resolved];
  if (existsSync(root)) {
    const real = toPosixPath(realpathSync(root)).replace(/\/+$/, "");
    if (real !== resolved) prefixes.push(real);
  }
  return prefixes;
}

function sanitizeSignature(text, rootPrefixes, pkgName, subpath, label) {
  text = sortUnions(text);
  const rewritten = text.replace(/import\("([^"]+)"\)/g, (full, importPath) => {
    const posixPath = toPosixPath(importPath);
    for (const prefix of rootPrefixes) {
      if (posixPath === prefix) return 'import(".")';
      if (posixPath.startsWith(`${prefix}/`)) {
        return `import("${posixPath.slice(prefix.length + 1)}")`;
      }
    }
    return full;
  });
  const posixRewritten = toPosixPath(rewritten);
  for (const prefix of rootPrefixes) {
    if (posixRewritten.includes(prefix)) {
      throw new Error(
        `The API report of ${pkgName} contains a machine path at ${subpath} ${label}.`,
      );
    }
  }
  return rewritten;
}

function sortUnions(text) {
  let prefix = "type Report = ";
  let suffix = "";
  let source = ts.createSourceFile("signature.ts", `${prefix}${text}`, ts.ScriptTarget.Latest);
  if (source.parseDiagnostics.length) {
    const wrapped = ts.createSourceFile(
      "signature.ts",
      `type Report = { ${text} }`,
      ts.ScriptTarget.Latest,
    );
    if (wrapped.parseDiagnostics.length < source.parseDiagnostics.length) {
      prefix = "type Report = { ";
      suffix = " }";
      source = wrapped;
    }
  }
  const render = (node) => {
    if (ts.isUnionTypeNode(node)) {
      return node.types.map(render).sort(compareCodeUnit).join(" | ");
    }
    let result = "";
    let offset = node.getStart(source);
    node.forEachChild((child) => {
      result += source.text.slice(offset, child.getStart(source)) + render(child);
      offset = child.end;
    });
    return result + source.text.slice(offset, node.end);
  };
  const result = render(source);
  return result.slice(prefix.length, suffix ? -suffix.length : undefined);
}

function getRawDeprecationTag(symbol, checker) {
  const tags = symbol.getJsDocTags(checker);
  const tag = tags.find((entry) => entry.name === "deprecated");
  if (!tag) return null;
  return ts.displayPartsToString(tag.text).trim();
}

function resolveDeprecation(symbols, checker, context, deprecationErrors) {
  let raw = null;
  for (const sym of symbols) {
    if (!sym) continue;
    raw = getRawDeprecationTag(sym, checker);
    if (raw !== null) break;
  }
  if (raw === null) return { hasTag: false, deprecated: undefined };
  const parsed = parseDeprecation(raw);
  if ("error" in parsed) {
    if (deprecationErrors) {
      deprecationErrors.push(
        `${context.pkgName} ${context.subpath} ${context.symbolName}: ${parsed.error}`,
      );
    }
    return { hasTag: true, deprecated: undefined };
  }
  return { hasTag: true, deprecated: parsed };
}

function determineExportKind(symbol) {
  const flags = symbol.flags;
  if (flags & ts.SymbolFlags.Class) return "class";
  if (flags & (ts.SymbolFlags.RegularEnum | ts.SymbolFlags.ConstEnum)) return "enum";
  if (flags & ts.SymbolFlags.Function) return "function";
  if (flags & (ts.SymbolFlags.BlockScopedVariable | ts.SymbolFlags.FunctionScopedVariable)) {
    return "const";
  }
  if (flags & ts.SymbolFlags.Interface) return "interface";
  if (flags & ts.SymbolFlags.TypeAlias) return "type";
  if (flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) return "namespace";
  return null;
}

function isNonPublicMember(prop) {
  const name = prop.getName();
  if (name.startsWith("#") || String(prop.escapedName).startsWith("__#")) return true;
  const decls = prop.getDeclarations() ?? [];
  for (const decl of decls) {
    if (ts.canHaveModifiers(decl)) {
      const modFlags = ts.getCombinedModifierFlags(decl);
      if (modFlags & ts.ModifierFlags.Private) return true;
    }
    if ("name" in decl && decl.name && ts.isPrivateIdentifier(decl.name)) return true;
  }
  return false;
}

function formatInterfaceSignature(symbol) {
  const decls = (symbol.getDeclarations() ?? []).filter(
    (decl) => ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl),
  );
  if (decls.length === 0) return "";
  let typeParamsText = "";
  const extendsTexts = [];
  const seenExtends = new Set();
  for (const decl of decls) {
    const sf = decl.getSourceFile();
    if (!typeParamsText && decl.typeParameters && decl.typeParameters.length > 0) {
      const rendered = decl.typeParameters
        .map((tp) => tp.getText(sf).replace(/\s+/g, " ").trim())
        .join(", ");
      typeParamsText = `<${rendered}>`;
    }
    for (const clause of decl.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      for (const expr of clause.types) {
        const text = expr.getText(sf).replace(/\s+/g, " ").trim();
        if (!seenExtends.has(text)) {
          seenExtends.add(text);
          extendsTexts.push(text);
        }
      }
    }
  }
  const parts = [];
  if (typeParamsText) parts.push(typeParamsText);
  if (extendsTexts.length > 0) parts.push(`extends ${extendsTexts.join(", ")}`);
  return parts.join(" ");
}

function hasHostImplementedTag(symbols, checker) {
  for (const sym of symbols) {
    if (!sym) continue;
    if (sym.getJsDocTags(checker).some((entry) => entry.name === "hostImplemented")) {
      return true;
    }
  }
  return false;
}

function formatMemberName(prop) {
  const name = prop.getName();
  if (!name.startsWith("__@")) return name;
  const decl = prop.valueDeclaration ?? prop.getDeclarations()?.[0];
  if (decl && "name" in decl && decl.name) {
    return decl.name.getText(decl.getSourceFile()).replace(/\s+/g, " ").trim();
  }
  return name;
}

function extractMembersFromType(
  type,
  checker,
  { prefix = "", skipPrototype = false, publicOnly = false },
  ctx,
  deprecationErrors,
) {
  const collected = [];
  for (const prop of checker.getPropertiesOfType(type)) {
    if (
      skipPrototype &&
      (prop.getName() === "prototype" || prop.flags & ts.SymbolFlags.Prototype)
    ) {
      continue;
    }
    if (publicOnly && isNonPublicMember(prop)) continue;
    if (ctx.isLibrarySymbol(prop)) continue;
    ctx.collectSymbolTypes(prop);
    const baseName = formatMemberName(prop);
    const optional = (prop.flags & ts.SymbolFlags.Optional) !== 0;
    const declarations = prop.getDeclarations() ?? [];
    const flags = declarations.reduce((all, decl) => all | ts.getCombinedModifierFlags(decl), 0);
    const key = `${prefix}${flags & ts.ModifierFlags.Protected ? "protected " : ""}${baseName}${optional ? "?" : ""}`;
    const anchor = prop.valueDeclaration ?? prop.declarations?.[0];
    const propType = anchor
      ? checker.getTypeOfSymbolAtLocation(prop, anchor)
      : checker.getTypeOfSymbol(prop);
    const readonly =
      Boolean(flags & ts.ModifierFlags.Readonly) ||
      Boolean(ts.getCheckFlags(prop) & ts.CheckFlags.Readonly) ||
      (declarations.some(ts.isGetAccessorDeclaration) &&
        !declarations.some(ts.isSetAccessorDeclaration));
    const modifiers = [];
    if (flags & ts.ModifierFlags.Abstract) modifiers.push("abstract");
    if (readonly) modifiers.push("readonly");
    const rawSig = checker.typeToString(propType, undefined, TYPE_FORMAT_FLAGS);
    const signature = sanitizeSignature(
      rawSig,
      ctx.rootPrefixes,
      ctx.pkgName,
      ctx.subpath,
      `${ctx.exportName}.${key}`,
    );
    const { deprecated } = resolveDeprecation(
      [prop],
      checker,
      {
        pkgName: ctx.pkgName,
        subpath: ctx.subpath,
        symbolName: `${ctx.exportName}.${key}`,
      },
      deprecationErrors,
    );
    const entry = { signature };
    if (modifiers.length > 0) entry.modifiers = modifiers;
    if (deprecated) entry.deprecated = deprecated;
    collected.push([key, entry]);
  }
  if (!skipPrototype) {
    for (const [key, signatures] of [
      ["()", type.getCallSignatures()],
      ["new ()", publicOnly ? [] : type.getConstructSignatures()],
    ]) {
      if (signatures.length === 0) continue;
      const signature = signatures
        .map((sig) => checker.signatureToString(sig, undefined, TYPE_FORMAT_FLAGS))
        .join("\n");
      collected.push([
        `${prefix}${key}`,
        {
          signature: sanitizeSignature(
            signature,
            ctx.rootPrefixes,
            ctx.pkgName,
            ctx.subpath,
            ctx.exportName,
          ),
        },
      ]);
    }
    for (const info of checker.getIndexInfosOfType(type)) {
      const key = `[${checker.typeToString(info.keyType, undefined, TYPE_FORMAT_FLAGS)}]`;
      const signature = checker.typeToString(info.type, undefined, TYPE_FORMAT_FLAGS);
      const entry = {
        signature: sanitizeSignature(
          signature,
          ctx.rootPrefixes,
          ctx.pkgName,
          ctx.subpath,
          ctx.exportName,
        ),
      };
      if (info.isReadonly) entry.modifiers = ["readonly"];
      collected.push([`${prefix}${key}`, entry]);
    }
  }
  return collected;
}

function formatEnumSignature(symbol, checker) {
  const decls = (symbol.getDeclarations() ?? []).filter(ts.isEnumDeclaration);
  const parts = [];
  const seen = new Set();
  for (const decl of decls) {
    for (const member of decl.members) {
      const name = member.name.getText(decl.getSourceFile());
      if (seen.has(name)) continue;
      seen.add(name);
      const constantValue = checker.getConstantValue(member);
      if (constantValue !== undefined) {
        parts.push(`${name} = ${JSON.stringify(constantValue)}`);
      } else {
        const memberSym = checker.getSymbolAtLocation(member.name);
        const typeStr = memberSym
          ? checker.typeToString(checker.getTypeOfSymbol(memberSym), undefined, TYPE_FORMAT_FLAGS)
          : "unknown";
        parts.push(`${name} = ${typeStr}`);
      }
    }
  }
  const isConst = decls.some((decl) => ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Const);
  return `${isConst ? "const " : ""}${parts.join(", ")}`;
}

function extractReportFromProgram(program, pkgJson, entries, options, deprecationErrors) {
  const checker = program.getTypeChecker();
  const rootPrefixes = resolveRootPrefixes(options.root);
  const pkgName = pkgJson.name;
  const reportEntries = {};
  const exported = new Set();
  const pending = new Set();
  const visitedTypes = new Set();
  const visitedSymbols = new Set();
  const unalias = (symbol) =>
    symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const isLibrarySymbol = (symbol) => {
    const decls = symbol.getDeclarations() ?? [];
    if (decls.length === 0) return false;
    return decls.every((decl) => {
      const file = decl.getSourceFile();
      if (program.isSourceFileDefaultLibrary(file)) return true;
      const filePath = toPosixPath(file.fileName);
      const prefix = rootPrefixes.find((item) => filePath.startsWith(`${item}/`));
      if (!prefix) return true;
      const relPath = filePath.slice(prefix.length + 1);
      return (
        relPath === "node_modules" ||
        relPath.startsWith("node_modules/") ||
        relPath.includes("/node_modules/")
      );
    });
  };
  for (const { filePath } of entries) {
    const file = program.getSourceFile(filePath);
    const module = file && checker.getSymbolAtLocation(file);
    if (module)
      for (const symbol of checker.getExportsOfModule(module)) exported.add(unalias(symbol));
  }
  const collectSymbol = (symbol) => {
    symbol = unalias(symbol);
    if (
      !symbol ||
      exported.has(symbol) ||
      !symbol.getDeclarations()?.length ||
      isLibrarySymbol(symbol)
    )
      return;
    const symName = symbol.getName();
    if (symName === "__function" || symName === "__type" || symName === "__object") return;
    const kind = determineExportKind(symbol);
    if (!kind) return;
    if (kind === "const") {
      const valueType = checker.getTypeOfSymbol(symbol);
      const valueTypeSymbol = valueType.aliasSymbol ?? valueType.getSymbol();
      if (valueTypeSymbol && isLibrarySymbol(valueTypeSymbol)) return;
    }
    pending.add(symbol);
  };
  const collectType = (type) => {
    if (!type || visitedTypes.has(type)) return;
    visitedTypes.add(type);
    const symbol = type.aliasSymbol ?? type.getSymbol();
    collectSymbol(symbol);
    for (const arg of type.aliasTypeArguments ?? []) collectType(arg);
    if (type.flags & ts.TypeFlags.Object && type.objectFlags & ts.ObjectFlags.Reference) {
      for (const arg of checker.getTypeArguments(type)) collectType(arg);
    }
    if (type.isUnionOrIntersection()) for (const item of type.types) collectType(item);
    if (!(type.flags & ts.TypeFlags.Object)) return;
    if (symbol && (isLibrarySymbol(symbol) || determineExportKind(symbol))) return;
    for (const prop of checker.getPropertiesOfType(type)) {
      if (!isNonPublicMember(prop)) collectType(checker.getTypeOfSymbol(prop));
    }
    for (const sig of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
      for (const param of sig.parameters) collectType(checker.getTypeOfSymbol(param));
      collectType(sig.getReturnType());
    }
    for (const info of checker.getIndexInfosOfType(type)) collectType(info.type);
  };
  const collectSymbolTypes = (symbol) => {
    if (visitedSymbols.has(symbol)) return;
    visitedSymbols.add(symbol);
    const visit = (node) => {
      if (
        ts.isBlock(node) ||
        (ts.canHaveModifiers(node) && ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Private)
      )
        return;
      if (
        ts.isTypeReferenceNode(node) ||
        ts.isExpressionWithTypeArguments(node) ||
        ts.isTypeQueryNode(node)
      ) {
        collectSymbol(
          checker.getSymbolAtLocation(node.typeName ?? node.expression ?? node.exprName),
        );
      }
      ts.forEachChild(node, visit);
    };
    for (const decl of symbol.getDeclarations() ?? []) visit(decl);
    const type = checker.getTypeOfSymbol(symbol);
    collectType(type);
    for (const sig of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
      for (const param of sig.parameters) collectType(checker.getTypeOfSymbol(param));
      collectType(sig.getReturnType());
    }
    if (
      symbol.flags &
      (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class)
    ) {
      collectType(checker.getDeclaredTypeOfSymbol(symbol));
    }
  };

  const extract = (exportSymbol, subpath, exportName) => {
    const resolved = unalias(exportSymbol);
    collectSymbolTypes(resolved);
    let kind = determineExportKind(resolved);
    if (!kind)
      throw new Error(
        `Unsupported export kind for ${pkgName} ${subpath} ${exportName} (flags ${resolved.flags}).`,
      );
    const typeOnly = (exportSymbol.getDeclarations() ?? []).some(
      (decl) => ts.isExportSpecifier(decl) && (decl.isTypeOnly || decl.parent.parent.isTypeOnly),
    );
    const ctx = {
      root: options.root,
      rootPrefixes,
      pkgName,
      subpath,
      exportName,
      isLibrarySymbol,
      collectSymbolTypes,
    };
    let signature = "";
    let members;
    let modifiers;
    let hostImplemented = false;
    if (kind === "function") {
      signature = checker
        .getTypeOfSymbol(resolved)
        .getCallSignatures()
        .map((sig) => checker.signatureToString(sig, undefined, TYPE_FORMAT_FLAGS))
        .join("\n");
    } else if (kind === "const") {
      signature = checker.typeToString(
        checker.getTypeOfSymbol(resolved),
        undefined,
        TYPE_FORMAT_FLAGS,
      );
    } else if (kind === "interface") {
      signature = formatInterfaceSignature(resolved);
      hostImplemented = hasHostImplementedTag(
        resolved === exportSymbol ? [resolved] : [exportSymbol, resolved],
        checker,
      );
      members = Object.fromEntries(
        extractMembersFromType(
          checker.getDeclaredTypeOfSymbol(resolved),
          checker,
          {},
          ctx,
          deprecationErrors,
        ),
      );
    } else if (kind === "class") {
      const ctor = checker.getTypeOfSymbol(resolved);
      const declarations = resolved.getDeclarations() ?? [];
      const constructors = declarations
        .filter(ts.isClassDeclaration)
        .flatMap((decl) => decl.members.filter(ts.isConstructorDeclaration));
      const privateCtor = constructors.some(
        (decl) => ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Private,
      );
      const protectedCtor = constructors.some(
        (decl) => ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Protected,
      );
      signature = privateCtor
        ? "private new"
        : protectedCtor
          ? "protected new"
          : ctor
              .getConstructSignatures()
              .map((sig) => checker.signatureToString(sig, undefined, TYPE_FORMAT_FLAGS))
              .join("\n");
      if (
        declarations.some((decl) => ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Abstract)
      ) {
        modifiers = ["abstract"];
      }
      members = Object.fromEntries([
        ...extractMembersFromType(
          checker.getDeclaredTypeOfSymbol(resolved),
          checker,
          { publicOnly: true },
          ctx,
          deprecationErrors,
        ),
        ...extractMembersFromType(
          ctor,
          checker,
          { prefix: "static ", skipPrototype: true, publicOnly: true },
          ctx,
          deprecationErrors,
        ),
      ]);
    } else if (kind === "type") {
      signature = checker.typeToString(
        checker.getDeclaredTypeOfSymbol(resolved),
        undefined,
        TYPE_FORMAT_FLAGS | ts.TypeFormatFlags.InTypeAlias,
      );
      const parameters = formatInterfaceSignature(resolved);
      if (parameters) signature = `${parameters} ${signature}`;
    } else if (kind === "enum") {
      signature = formatEnumSignature(resolved, checker);
    } else if (kind === "namespace") {
      const symbols = checker
        .getExportsOfModule(resolved)
        .slice()
        .sort((a, b) => compareCodeUnit(a.getName(), b.getName()));
      signature = symbols.map((symbol) => symbol.getName()).join(", ");
      members = Object.fromEntries(
        symbols.map((symbol) => [symbol.getName(), extract(symbol, subpath, symbol.getName())]),
      );
    }
    if (typeOnly && kind === "class") kind = "type";
    const record = {
      kind,
      signature: sanitizeSignature(signature, rootPrefixes, pkgName, subpath, exportName),
    };
    if (modifiers && modifiers.length > 0) record.modifiers = modifiers;
    if (hostImplemented) record.hostImplemented = true;
    if (members)
      record.members = Object.fromEntries(
        Object.entries(members).sort((a, b) => compareCodeUnit(a[0], b[0])),
      );
    return record;
  };

  for (const { subpath, filePath } of entries) {
    const sourceFile = program.getSourceFile(filePath);
    if (!sourceFile) {
      throw new Error(`Entry file not found in TypeScript program: ${filePath}`);
    }
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (!moduleSymbol) {
      reportEntries[subpath] = {};
      continue;
    }

    const exportedSymbols = checker
      .getExportsOfModule(moduleSymbol)
      .slice()
      .sort((a, b) => compareCodeUnit(a.getName(), b.getName()));

    const entryMap = {};
    const hadOwnDeprecationTag = new Set();

    for (const exportSymbol of exportedSymbols) {
      const exportName = exportSymbol.getName();
      const resolved =
        exportSymbol.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(exportSymbol)
          : exportSymbol;

      const kind = determineExportKind(resolved);
      if (!kind) {
        throw new Error(
          `Unsupported export kind for ${pkgName} ${subpath} ${exportName} (flags ${resolved.flags}).`,
        );
      }

      const depLookupSymbols = resolved === exportSymbol ? [resolved] : [exportSymbol, resolved];
      const { hasTag, deprecated } = resolveDeprecation(
        depLookupSymbols,
        checker,
        { pkgName, subpath, symbolName: exportName },
        deprecationErrors,
      );
      if (hasTag) hadOwnDeprecationTag.add(exportName);

      const exportRecord = extract(exportSymbol, subpath, exportName);
      if (deprecated) exportRecord.deprecated = deprecated;
      entryMap[exportName] = exportRecord;
    }

    if (subpath === "." && options.contract) {
      const contractExport = entryMap[options.contract];
      if (contractExport?.kind === "interface" && contractExport.members) {
        const memberDeprecations = new Map();
        for (const [memberKey, memberInfo] of Object.entries(contractExport.members)) {
          if (!memberInfo.deprecated) continue;
          const bareName = memberKey.endsWith("?") ? memberKey.slice(0, -1) : memberKey;
          memberDeprecations.set(bareName, memberInfo.deprecated);
        }
        for (const [exportName, exportRecord] of Object.entries(entryMap)) {
          if (!VALUE_KINDS.has(exportRecord.kind)) continue;
          if (hadOwnDeprecationTag.has(exportName) || exportRecord.deprecated) continue;
          const inherited = memberDeprecations.get(exportName);
          if (inherited) exportRecord.deprecated = { ...inherited };
        }
      }
    }

    reportEntries[subpath] = entryMap;
  }

  const referencedBySymbol = new Map();
  for (const symbol of pending) {
    if (referencedBySymbol.has(symbol)) continue;
    const record = extract(symbol, "referenced", symbol.getName());
    const { deprecated } = resolveDeprecation(
      [symbol],
      checker,
      { pkgName, subpath: "referenced", symbolName: symbol.getName() },
      deprecationErrors,
    );
    if (deprecated) record.deprecated = deprecated;
    referencedBySymbol.set(symbol, record);
  }
  const normalizeSymbolName = (symbol) => {
    let name = toPosixPath(symbol.getName());
    for (const prefix of rootPrefixes) name = name.replaceAll(`${prefix}/`, "");
    return name;
  };
  const nameCounts = new Map();
  for (const symbol of [...exported, ...referencedBySymbol.keys()]) {
    const name = normalizeSymbolName(symbol);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const referenced = {};
  for (const [symbol, record] of referencedBySymbol) {
    const name = normalizeSymbolName(symbol);
    const file = toPosixPath(symbol.getDeclarations()[0].getSourceFile().fileName);
    const prefix = rootPrefixes.find((item) => file.startsWith(`${item}/`));
    const key = nameCounts.get(name) > 1 ? `${name}@${file.slice(prefix.length + 1)}` : name;
    referenced[key] = record;
  }
  return {
    schemaVersion: 1,
    package: pkgName,
    governedBy: options.governedBy,
    version: options.version,
    frozen: options.frozen,
    entries: reportEntries,
    referenced: Object.fromEntries(
      Object.entries(referenced).sort((a, b) => compareCodeUnit(a[0], b[0])),
    ),
  };
}

/**
 * @param {{ root: string; directory: string; governedBy: "platform" | "webPlatform"; version: string; frozen: boolean; contract?: string }} options
 * @returns {ApiReport}
 */
export function buildReport(options) {
  return buildAllReports(
    options.root,
    [options],
    { [options.governedBy]: options.version },
    new Map([[options.directory, { frozen: options.frozen }]]),
  ).get(options.directory).report;
}

function buildAllReports(root, packageSpecs, versions, committedByDir) {
  const prepared = packageSpecs.map((spec) => {
    const pkgDir = resolve(root, spec.directory);
    const pkgJson = JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8"));
    const entries = resolvePackageEntries(pkgDir, pkgJson);
    const { options: compilerOptions, key } = parsePackageTsConfig(pkgDir);
    return { spec, pkgDir, pkgJson, entries, compilerOptions, key };
  });

  const groups = new Map();
  for (const item of prepared) {
    let group = groups.get(item.key);
    if (!group) {
      group = { compilerOptions: item.compilerOptions, rootFiles: [], items: [] };
      groups.set(item.key, group);
    }
    group.items.push(item);
    for (const entry of item.entries) group.rootFiles.push(entry.filePath);
  }

  const results = new Map();
  for (const group of groups.values()) {
    const program = createProgramForGroup(group.rootFiles, group.compilerOptions);
    for (const item of group.items) {
      const committed = committedByDir.get(item.spec.directory);
      const frozen = Boolean(committed?.frozen);
      const version = versions[item.spec.governedBy];
      const deprecationErrors = [];
      const report = extractReportFromProgram(
        program,
        item.pkgJson,
        item.entries,
        {
          root,
          directory: item.spec.directory,
          governedBy: item.spec.governedBy,
          version,
          frozen,
          contract: item.spec.contract,
        },
        deprecationErrors,
      );
      results.set(item.spec.directory, { report, deprecationErrors });
    }
  }
  return results;
}

function readBaseReport(root, baseRef, relPath) {
  const show = spawnSync("git", ["show", `${baseRef}:${relPath}`], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (show.status !== 0) return null;
  return JSON.parse(show.stdout);
}

function countAddedExports(base, head) {
  let added = 0;
  const countMembers = (prev, next, hostImplemented) => {
    for (const [name, record] of Object.entries(next)) {
      if (!(name in prev)) {
        const counterpart = name.endsWith("?") ? name.slice(0, -1) : `${name}?`;
        if ((name.endsWith("?") || hostImplemented) && !(counterpart in prev)) added += 1;
      } else {
        countMembers(
          prev[name].members ?? {},
          record.members ?? {},
          Boolean(prev[name].hostImplemented),
        );
      }
    }
  };
  for (const [subpath, headEntry] of Object.entries(head.entries ?? {})) {
    const baseEntry = base.entries?.[subpath] ?? {};
    for (const [name, record] of Object.entries(headEntry)) {
      if (!(name in baseEntry)) added += 1;
      else
        countMembers(
          baseEntry[name].members ?? {},
          record.members ?? {},
          Boolean(baseEntry[name].hostImplemented),
        );
    }
  }
  const baseByDecl = new Map();
  for (const [key, record] of Object.entries(base.referenced ?? {})) {
    const declName = referencedDeclarationName(key);
    if (!baseByDecl.has(declName)) baseByDecl.set(declName, []);
    baseByDecl.get(declName).push(record);
  }
  for (const [key, record] of Object.entries(head.referenced ?? {})) {
    const declName = referencedDeclarationName(key);
    const prevList = baseByDecl.get(declName);
    if (prevList?.length === 1) {
      countMembers(
        prevList[0].members ?? {},
        record.members ?? {},
        Boolean(prevList[0].hostImplemented),
      );
    }
  }
  return added;
}

function describeDrift(committed, built) {
  if (!committed?.entries) return [];
  const changes = [];
  for (const field of ["version", "frozen", "package", "governedBy"]) {
    if (committed[field] !== built[field]) changes.push(`~${field}`);
  }
  const subpaths = new Set([
    ...Object.keys(committed.entries),
    ...Object.keys(built.entries ?? {}),
  ]);
  if (committed.referenced || built.referenced) subpaths.add("referenced");
  for (const subpath of [...subpaths].sort(compareCodeUnit)) {
    const prev =
      (subpath === "referenced" ? committed.referenced : committed.entries[subpath]) ?? {};
    const next = (subpath === "referenced" ? built.referenced : built.entries?.[subpath]) ?? {};
    const names = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const name of [...names].sort(compareCodeUnit)) {
      const label = subpath === "." ? name : `${subpath}:${name}`;
      if (!(name in prev)) {
        changes.push(`+${label}`);
      } else if (!(name in next)) {
        changes.push(`-${label}`);
      } else if (serializeReport(prev[name]) !== serializeReport(next[name])) {
        changes.push(`~${label}`);
      }
    }
  }
  return changes;
}

function readCommittedReport(fullPath) {
  if (!existsSync(fullPath)) return { text: null, json: null };
  const text = readFileSync(fullPath, "utf8");
  try {
    return { text, json: JSON.parse(text) };
  } catch {
    return { text, json: null };
  }
}

function prepareReports(root, packages, versions) {
  const committedByDir = new Map();
  const committedTextByDir = new Map();
  for (const spec of packages) {
    const reportPath = resolve(root, spec.directory, "api-report.json");
    const { text, json } = readCommittedReport(reportPath);
    committedByDir.set(spec.directory, json);
    committedTextByDir.set(spec.directory, text);
  }

  const builtByDir = buildAllReports(root, packages, versions, committedByDir);
  return { builtByDir, committedByDir, committedTextByDir };
}

/** @param {{ root: string; packages: typeof REPORTED_PACKAGES; versions: { platform: string; webPlatform: string } }} options */
export function writeReports({ root, packages, versions }) {
  const { builtByDir } = prepareReports(root, packages, versions);
  const errors = [];
  for (const spec of packages) {
    const { report, deprecationErrors } = builtByDir.get(spec.directory);
    errors.push(...deprecationErrors);
    const reportPath = resolve(root, spec.directory, "api-report.json");
    writeFileSync(reportPath, serializeReport(report), "utf8");
  }
  return errors;
}

/** @param {{ root: string; packages: typeof REPORTED_PACKAGES; versions: { platform: string; webPlatform: string }; base?: (path: string) => ApiReport | null; today: string }} options */
export function checkReports({ root, packages, versions, base, today }) {
  const { builtByDir, committedByDir, committedTextByDir } = prepareReports(
    root,
    packages,
    versions,
  );
  const failures = [];
  const notices = [];

  for (const spec of packages) {
    const relPath = posix.join(spec.directory, "api-report.json");
    const { report: built, deprecationErrors } = builtByDir.get(spec.directory);
    const committedText = committedTextByDir.get(spec.directory);
    const committedJson = committedByDir.get(spec.directory);
    const expectedText = serializeReport(built);
    const manifest = JSON.parse(
      readFileSync(resolve(root, spec.directory, "package.json"), "utf8"),
    );
    const versionTie = checkVersionTie({
      packageVersion: manifest.version,
      constant: versions[spec.governedBy],
      frozen: built.frozen,
      pendingMinor: committedJson?.version !== versions[spec.governedBy],
      packageName: manifest.name,
      constantName: spec.governedBy === "webPlatform" ? "WEB_PLATFORM_VERSION" : "PLATFORM_VERSION",
    });
    if (versionTie) failures.push(versionTie);

    if (committedText !== expectedText) {
      const driftNames = describeDrift(committedJson, built);
      const detail =
        driftNames.length > 0
          ? ` (${driftNames.slice(0, 20).join(", ")}${driftNames.length > 20 ? ` and ${driftNames.length - 20} more` : ""})`
          : "";
      failures.push(
        `${relPath} is out of date. Run pnpm api-report:generate and review the diff.${detail}`,
      );
      const constantName =
        spec.governedBy === "webPlatform" ? "WEB_PLATFORM_VERSION" : "PLATFORM_VERSION";
      if (built.frozen || committedJson?.frozen) {
        failures.push(
          `Removed or changed (-, ~): breaking, needs the next major of ${constantName}. Added (+): needs the next minor before the release.`,
        );
      } else {
        failures.push(
          `This report is unfrozen; once frozen, removed or changed (-, ~) will need the next major of ${constantName} and added (+) the next minor.`,
        );
      }
    }

    failures.push(...deprecationErrors);

    if (base) {
      const baseReport = base(relPath);
      if (baseReport) {
        const headForCompare = committedJson ?? built;
        failures.push(...compareReports({ base: baseReport, head: headForCompare, today }));
        const added = countAddedExports(baseReport, headForCompare);
        if (added > 0) {
          const constantName =
            spec.governedBy === "webPlatform" ? "WEB_PLATFORM_VERSION" : "PLATFORM_VERSION";
          notices.push(
            `${added} entries or optional members added to ${headForCompare.package} since the base. Raise ${constantName} by one minor if this is the first addition since the last release.`,
          );
        }
      }
    }
  }
  return { failures, notices };
}

function runCli(argv) {
  const mode = argv[0];
  if (mode !== "--check" && mode !== "--write") {
    throw new Error("Usage: node scripts/api-report.mjs <--check|--write>");
  }
  const versions = readPlatformVersions(REPO_ROOT);
  const options = { root: REPO_ROOT, packages: REPORTED_PACKAGES, versions };
  const baseRef = process.env.OPENMAPX_POLICY_BASE?.trim();
  const { failures, notices } =
    mode === "--write"
      ? { failures: writeReports(options), notices: [] }
      : checkReports({
          ...options,
          today: new Date().toISOString().slice(0, 10),
          base: baseRef ? (path) => readBaseReport(REPO_ROOT, baseRef, path) : undefined,
        });
  for (const notice of notices) console.log(notice);
  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
    return;
  }

  console.log(
    `${mode === "--write" ? "Wrote API reports:" : "API reports match:"} ${REPORTED_PACKAGES.length} packages`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
