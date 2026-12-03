import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
 * @property {Deprecation} [deprecated]
 */

/**
 * @typedef {object} ApiExport
 * @property {"function" | "class" | "interface" | "type" | "const" | "enum" | "namespace"} kind
 * @property {string} signature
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
      `Missing PLATFORM_VERSION or WEB_PLATFORM_VERSION declaration in ${PLATFORM_FILE}`,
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

/**
 * @param {{ base: ApiReport | null; head: ApiReport; today: string }} options
 * @returns {string[]}
 */
export function compareReports({ base, head, today }) {
  if (!head?.frozen || !base) return [];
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
      return `${head.package} ${subpath} ${symbolName} was removed without prior deprecation.`;
    }
    if (headMajor <= baseMajor) {
      return `${head.package} ${subpath} ${symbolName} cannot be removed in the same major version (${base.version} -> ${head.version}).`;
    }
    if (!versionAtLeast(head.version, deprecated.removableFrom)) {
      return `${head.package} ${subpath} ${symbolName} cannot be removed before version ${deprecated.removableFrom} (head is ${head.version}).`;
    }
    return `${head.package} ${subpath} ${symbolName} cannot be removed before ${deprecated.removableAfter} (today is ${today}).`;
  };

  const failures = [];
  for (const subpath of Object.keys(base.entries ?? {}).sort(compareCodeUnit)) {
    const baseEntry = base.entries[subpath] ?? {};
    const headEntry = head.entries?.[subpath];
    for (const exportName of Object.keys(baseEntry).sort(compareCodeUnit)) {
      const baseExport = baseEntry[exportName];
      const headExport = headEntry?.[exportName];
      if (!headExport) {
        if (!canRemove(baseExport.deprecated)) {
          failures.push(removalFailure(subpath, exportName, baseExport.deprecated));
        }
        continue;
      }
      if (baseExport.members) {
        for (const memberName of Object.keys(baseExport.members).sort(compareCodeUnit)) {
          const baseMember = baseExport.members[memberName];
          const headMember = headExport.members?.[memberName];
          if (!headMember && !canRemove(baseMember.deprecated)) {
            failures.push(
              removalFailure(subpath, `${exportName}.${memberName}`, baseMember.deprecated),
            );
          }
        }
      }
    }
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

function sanitizeSignature(text, root, rootPrefixes, pkgName, subpath, label) {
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
  if (rewritten.includes(root)) {
    throw new Error(`The API report of ${pkgName} contains a machine path at ${subpath} ${label}.`);
  }
  return rewritten;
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
      if (modFlags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) return true;
    }
    if ("name" in decl && decl.name && ts.isPrivateIdentifier(decl.name)) return true;
  }
  return false;
}

function formatInterfaceSignature(symbol) {
  const decls = (symbol.getDeclarations() ?? []).filter(ts.isInterfaceDeclaration);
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
    const baseName = prop.getName();
    const optional = (prop.flags & ts.SymbolFlags.Optional) !== 0;
    const key = `${prefix}${baseName}${optional ? "?" : ""}`;
    const anchor = prop.valueDeclaration ?? prop.declarations?.[0];
    const propType = anchor
      ? checker.getTypeOfSymbolAtLocation(prop, anchor)
      : checker.getTypeOfSymbol(prop);
    const rawSig = checker.typeToString(propType, undefined, TYPE_FORMAT_FLAGS);
    const signature = sanitizeSignature(
      rawSig,
      ctx.root,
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
    if (deprecated) entry.deprecated = deprecated;
    collected.push([key, entry]);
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
  return parts.join(", ");
}

function extractReportFromProgram(program, pkgJson, entries, options, deprecationErrors) {
  const checker = program.getTypeChecker();
  const rootPrefixes = resolveRootPrefixes(options.root);
  const pkgName = pkgJson.name;
  const reportEntries = {};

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

      const ctx = {
        root: options.root,
        rootPrefixes,
        pkgName,
        subpath,
        exportName,
      };

      let signature = "";
      let members;

      if (kind === "function") {
        const type = checker.getTypeOfSymbol(resolved);
        signature = type
          .getCallSignatures()
          .map((sig) => checker.signatureToString(sig, undefined, TYPE_FORMAT_FLAGS))
          .join("\n");
      } else if (kind === "const") {
        const type = checker.getTypeOfSymbol(resolved);
        signature = checker.typeToString(type, undefined, TYPE_FORMAT_FLAGS);
      } else if (kind === "interface") {
        const declaredType = checker.getDeclaredTypeOfSymbol(resolved);
        signature = formatInterfaceSignature(resolved);
        const memberPairs = extractMembersFromType(
          declaredType,
          checker,
          { publicOnly: false },
          ctx,
          deprecationErrors,
        );
        memberPairs.sort((a, b) => compareCodeUnit(a[0], b[0]));
        members = Object.fromEntries(memberPairs);
      } else if (kind === "class") {
        const ctorType = checker.getTypeOfSymbol(resolved);
        const instanceType = checker.getDeclaredTypeOfSymbol(resolved);
        signature = ctorType
          .getConstructSignatures()
          .map((sig) => checker.signatureToString(sig, undefined, TYPE_FORMAT_FLAGS))
          .join("\n");
        const instanceMembers = extractMembersFromType(
          instanceType,
          checker,
          { publicOnly: true },
          ctx,
          deprecationErrors,
        );
        const staticMembers = extractMembersFromType(
          ctorType,
          checker,
          { prefix: "static ", skipPrototype: true, publicOnly: true },
          ctx,
          deprecationErrors,
        );
        const allMembers = [...instanceMembers, ...staticMembers].sort((a, b) =>
          compareCodeUnit(a[0], b[0]),
        );
        members = Object.fromEntries(allMembers);
      } else if (kind === "type") {
        const declaredType = checker.getDeclaredTypeOfSymbol(resolved);
        signature = checker.typeToString(
          declaredType,
          undefined,
          TYPE_FORMAT_FLAGS | ts.TypeFormatFlags.InTypeAlias,
        );
      } else if (kind === "enum") {
        signature = formatEnumSignature(resolved, checker);
      } else if (kind === "namespace") {
        const nsNames = checker
          .getExportsOfModule(resolved)
          .map((sym) => sym.getName())
          .sort(compareCodeUnit);
        signature = nsNames.join(", ");
      }

      const cleanSignature = sanitizeSignature(
        signature,
        options.root,
        rootPrefixes,
        pkgName,
        subpath,
        exportName,
      );

      const exportRecord = { kind, signature: cleanSignature };
      if (members !== undefined) exportRecord.members = members;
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

  return {
    schemaVersion: 1,
    package: pkgName,
    governedBy: options.governedBy,
    version: options.version,
    frozen: options.frozen,
    entries: reportEntries,
  };
}

/**
 * @param {{ root: string; directory: string; governedBy: "platform" | "webPlatform"; version: string; frozen: boolean; contract?: string }} options
 * @returns {ApiReport}
 */
export function buildReport(options) {
  const pkgDir = resolve(options.root, options.directory);
  const pkgJson = JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8"));
  const entries = resolvePackageEntries(pkgDir, pkgJson);
  const { options: compilerOptions } = parsePackageTsConfig(pkgDir);
  const program = createProgramForGroup(
    entries.map((entry) => entry.filePath),
    compilerOptions,
  );
  return extractReportFromProgram(program, pkgJson, entries, options, null);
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
  for (const [subpath, headEntry] of Object.entries(head.entries ?? {})) {
    const baseEntry = base.entries?.[subpath] ?? {};
    for (const exportName of Object.keys(headEntry)) {
      if (!(exportName in baseEntry)) added += 1;
    }
  }
  return added;
}

function describeDrift(committed, built) {
  if (!committed?.entries) return [];
  const changes = [];
  const subpaths = new Set([
    ...Object.keys(committed.entries),
    ...Object.keys(built.entries ?? {}),
  ]);
  for (const subpath of [...subpaths].sort(compareCodeUnit)) {
    const prev = committed.entries[subpath] ?? {};
    const next = built.entries?.[subpath] ?? {};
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

function runCli(argv) {
  const mode = argv[0];
  if (mode !== "--check" && mode !== "--write") {
    console.error("Usage: node scripts/api-report.mjs <--check|--write>");
    process.exitCode = 1;
    return;
  }

  const versions = readPlatformVersions(REPO_ROOT);
  const committedByDir = new Map();
  const committedTextByDir = new Map();
  for (const spec of REPORTED_PACKAGES) {
    const reportPath = resolve(REPO_ROOT, spec.directory, "api-report.json");
    const { text, json } = readCommittedReport(reportPath);
    committedByDir.set(spec.directory, json);
    committedTextByDir.set(spec.directory, text);
  }

  const builtByDir = buildAllReports(REPO_ROOT, REPORTED_PACKAGES, versions, committedByDir);

  if (mode === "--write") {
    const errors = [];
    for (const spec of REPORTED_PACKAGES) {
      const { report, deprecationErrors } = builtByDir.get(spec.directory);
      errors.push(...deprecationErrors);
      const reportPath = resolve(REPO_ROOT, spec.directory, "api-report.json");
      writeFileSync(reportPath, serializeReport(report), "utf8");
    }
    if (errors.length > 0) {
      for (const error of errors) console.error(error);
      process.exitCode = 1;
      return;
    }
    console.log(`Wrote API reports: ${REPORTED_PACKAGES.length} packages`);
    return;
  }

  const failures = [];
  const baseRef = process.env.OPENMAPX_POLICY_BASE?.trim() || "";
  const today = new Date().toISOString().slice(0, 10);

  for (const spec of REPORTED_PACKAGES) {
    const relPath = posix.join(spec.directory, "api-report.json");
    const { report: built, deprecationErrors } = builtByDir.get(spec.directory);
    const committedText = committedTextByDir.get(spec.directory);
    const committedJson = committedByDir.get(spec.directory);
    const expectedText = serializeReport(built);

    if (committedText !== expectedText) {
      const driftNames = describeDrift(committedJson, built);
      const detail = driftNames.length > 0 ? ` (${driftNames.join(", ")})` : "";
      failures.push(
        `${relPath} is out of date. Run pnpm api-report:generate and review the diff.${detail}`,
      );
    }

    failures.push(...deprecationErrors);

    if (baseRef) {
      const baseReport = readBaseReport(REPO_ROOT, baseRef, relPath);
      if (baseReport) {
        const headForCompare = committedJson ?? built;
        failures.push(...compareReports({ base: baseReport, head: headForCompare, today }));
        const added = countAddedExports(baseReport, headForCompare);
        if (added > 0) {
          const constantName =
            spec.governedBy === "webPlatform" ? "WEB_PLATFORM_VERSION" : "PLATFORM_VERSION";
          console.log(
            `${added} exports added to ${headForCompare.package} since the base. Raise ${constantName} by one minor if this is the first addition since the last release.`,
          );
        }
      }
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
    return;
  }

  console.log(`API reports match: ${REPORTED_PACKAGES.length} packages`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  runCli(process.argv.slice(2));
}
