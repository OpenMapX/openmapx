import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { assert, describe, expect, it } from "vitest";
import { OPS_KIND_POLICIES, OPS_OPERATION_KINDS } from "../packages/core/src/ops/contract";

const root = join(__dirname, "..");
interface Inventory {
  schemaVersion: number;
  callSites: string[];
  typedEffectRoles: Record<"api" | "data-manager", string[]>;
  trustedDataSourceKinds: string[];
  sourceUnions: Record<string, string[]>;
  businessEffects: Array<{
    id: string;
    callSiteIds: string[];
    semanticSources: string[];
    typedKinds: string[];
  }>;
  mounts: string[];
  providers: string[];
}
const inventory = JSON.parse(
  readFileSync(join(root, "scripts", "ops-authority-inventory.json"), "utf8"),
) as Inventory;

function productionTypescriptFiles(directory: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (name !== "__tests__") files.push(...productionTypescriptFiles(path));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      files.push(path);
    }
  }
  return files;
}

const PROCESS_MODULES = new Set(["node:child_process", "child_process", "execa"]);
const PROCESSLESS_MODULES = new Set(
  ["zlib", "crypto", "fs", "stream"].flatMap((name) => [name, `node:${name}`]),
);
const UTIL_MODULES = new Set(["util", "node:util"]);

/** Where a local name comes from: a module, and the export it names (none for the whole module). */
interface ImportOrigin {
  module: string;
  exported?: string;
}

function requiredModule(expression: ts.Expression | undefined): string | undefined {
  return expression &&
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "require" &&
    expression.arguments[0] &&
    ts.isStringLiteralLike(expression.arguments[0])
    ? expression.arguments[0].text
    : undefined;
}

/** The names a source file binds at module level to imports and `require()` calls. */
function importOrigins(source: ts.SourceFile): Map<string, ImportOrigin> {
  const origins = new Map<string, ImportOrigin>();
  const bind = (name: ts.BindingName, module: string) => {
    if (ts.isIdentifier(name)) {
      origins.set(name.text, { module });
    } else if (ts.isObjectBindingPattern(name)) {
      for (const element of name.elements) {
        const exported = element.propertyName ?? element.name;
        if (ts.isIdentifier(element.name) && ts.isIdentifier(exported))
          origins.set(element.name.text, { module, exported: exported.text });
      }
    }
  };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const module = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      // A default import is treated as the whole module, as with esModuleInterop.
      if (clause?.name) bind(clause.name, module);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        bind(bindings.name, module);
      } else if (bindings) {
        for (const element of bindings.elements)
          origins.set(element.name.text, {
            module,
            exported: (element.propertyName ?? element.name).text,
          });
      }
    } else if (
      ts.isImportEqualsDeclaration(statement) &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      ts.isStringLiteral(statement.moduleReference.expression)
    ) {
      bind(statement.name, statement.moduleReference.expression.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const module = requiredModule(declaration.initializer);
        if (module) bind(declaration.name, module);
      }
    }
  }
  return origins;
}

/**
 * The `<path>|<callee>|<ordinal>|<target>|` prefixes of the calls in one
 * source file that start a process: an imported function of a process
 * module, a call through the whole process module however it was imported,
 * the injected `runner`, and every promisified function.
 *
 * A promisified function counts unless the file's own imports show that it
 * comes from a module that starts no process (compression, crypto, file
 * system, streams): an alias, a bound function, a local re-export or anything
 * else whose origin the scan cannot see counts. A promisified function that
 * no variable names counts at the `promisify` call itself.
 */
function processCallSitesIn(relativePath: string, sourceText: string): string[] {
  const source = ts.createSourceFile(relativePath, sourceText, ts.ScriptTarget.Latest, true);
  const origins = importOrigins(source);
  const processCallees = new Set(["runner"]);
  const processModules = new Set<string>();
  for (const [name, origin] of origins) {
    if (!PROCESS_MODULES.has(origin.module)) continue;
    if (origin.exported === undefined) processModules.add(name);
    else processCallees.add(name);
  }
  const isProcessModule = (expression: ts.Expression): boolean =>
    ts.isIdentifier(expression)
      ? processModules.has(expression.text)
      : PROCESS_MODULES.has(requiredModule(expression) ?? "");
  const isPromisify = (expression: ts.Expression): boolean => {
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text === "promisify";
    if (!ts.isIdentifier(expression)) return false;
    const origin = origins.get(expression.text);
    return (
      expression.text === "promisify" ||
      (origin !== undefined && UTIL_MODULES.has(origin.module) && origin.exported === "promisify")
    );
  };
  const startsNoProcess = (expression: ts.Expression | undefined): boolean => {
    if (!expression) return false;
    if (ts.isIdentifier(expression)) {
      const origin = origins.get(expression.text);
      return (
        origin !== undefined &&
        origin.exported !== undefined &&
        PROCESSLESS_MODULES.has(origin.module)
      );
    }
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
      const origin = origins.get(expression.expression.text);
      return (
        origin !== undefined &&
        origin.exported === undefined &&
        PROCESSLESS_MODULES.has(origin.module)
      );
    }
    return false;
  };
  const unnamedPromisifications = new Set<ts.CallExpression>();
  const findPromisifications = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      isPromisify(node.expression) &&
      !startsNoProcess(node.arguments[0])
    ) {
      const parent = node.parent;
      if (
        ts.isVariableDeclaration(parent) &&
        parent.initializer === node &&
        ts.isIdentifier(parent.name)
      ) {
        processCallees.add(parent.name.text);
      } else {
        unnamedPromisifications.add(node);
      }
    }
    ts.forEachChild(node, findPromisifications);
  };
  findPromisifications(source);
  const ordinals = new Map<string, number>();
  const discovered: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      const basename = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : callee;
      if (
        processCallees.has(basename) ||
        isProcessModule(node.expression) ||
        (ts.isPropertyAccessExpression(node.expression) &&
          isProcessModule(node.expression.expression)) ||
        unnamedPromisifications.has(node)
      ) {
        const ordinal = (ordinals.get(callee) ?? 0) + 1;
        ordinals.set(callee, ordinal);
        const argument = node.arguments[0];
        const target =
          argument &&
          (ts.isStringLiteralLike(argument) || ts.isNoSubstitutionTemplateLiteral(argument))
            ? argument.text
            : (argument?.getText(source) ?? "missing");
        discovered.push(`${relativePath}|${callee}|${ordinal}|${target}|`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return discovered.sort();
}

function discoverProcessCallSites(): string[] {
  const files = [join(root, "apps/api/src"), join(root, "services/data-manager/src")]
    .flatMap(productionTypescriptFiles)
    .sort();
  const discovered: string[] = [];
  for (const path of files) {
    const relativePath = path.slice(root.length + 1);
    for (const prefix of processCallSitesIn(relativePath, readFileSync(path, "utf8"))) {
      const expected = inventory.callSites.find((entry) => entry.startsWith(prefix));
      discovered.push(expected ?? `${prefix}UNCLASSIFIED|UNCLASSIFIED`);
    }
  }
  return discovered.sort();
}

function discoverAuthorityMounts(): string[] {
  const discovered: string[] = [];
  for (const service of readdirSync(join(root, "services"))) {
    const manifestPath = join(root, "services", service, "service.json");
    if (!statExists(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      bindMounts?: Array<{ source: string; target: string; readOnly?: boolean }>;
    };
    for (const mount of manifest.bindMounts ?? []) {
      const authorityShape = `${mount.source}\n${mount.target}`;
      if (
        mount.source === "@docker-socket" ||
        authorityShape.includes("docker.sock") ||
        authorityShape.includes("OPENMAPX_HOST_DIR") ||
        authorityShape.includes("OPENMAPX_DOCKER_CONFIG_DIR") ||
        /(?:^|\/)\.docker(?:\/|$)/.test(authorityShape)
      ) {
        discovered.push(
          `${service}|${mount.source}|${mount.target}|${String(mount.readOnly ?? true)}`,
        );
      }
    }
  }
  return discovered.sort();
}

function statExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function discoverDockerProviders(): string[] {
  const discovered: string[] = [];
  const files = readdirRecursive(join(root, "services")).filter((path) =>
    /\.(?:ya?ml|json|toml)$/.test(path),
  );
  for (const path of files) {
    const source = readFileSync(path, "utf8");
    const marker = "unix:///var/run/docker.sock";
    const count = source.split(marker).length - 1;
    if (count > 0) discovered.push(`${path.slice(root.length + 1)}|${marker}|${count}`);
  }
  return discovered.sort();
}

function readdirRecursive(directory: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    if (name === "node_modules") continue;
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) files.push(...readdirRecursive(path));
    else if (stat.isFile()) files.push(path);
  }
  return files;
}

/** The file and optional symbol of a `path#symbol` source id; the test fails on an id without a file. */
function sourceIdParts(sourceId: string): [relativePath: string, symbol: string | undefined] {
  const [relativePath, symbol] = sourceId.split("#");
  assert(relativePath, `${sourceId} names no source file`);
  return [relativePath, symbol];
}

function sourceSymbolExists(sourceId: string): boolean {
  const [relativePath, symbol] = sourceIdParts(sourceId);
  const path = join(root, relativePath);
  if (!statExists(path)) return false;
  if (!symbol) return true;
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  return source.statements.some((statement) => {
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name?.text === symbol
    ) {
      return true;
    }
    return (
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === symbol,
      )
    );
  });
}

function readLiteralUnion(sourceId: string): string[] {
  const [relativePath, symbol] = sourceIdParts(sourceId);
  const path = join(root, relativePath);
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const alias = source.statements.find(
    (statement): statement is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(statement) && statement.name.text === symbol,
  );
  if (!alias) return [];
  const nodes = ts.isUnionTypeNode(alias.type) ? alias.type.types : [alias.type];
  return nodes.flatMap((node) =>
    ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal) ? [node.literal.text] : [],
  );
}

describe("production authority inventory", () => {
  it("compares the exact bidirectional process-callsite/effect/owner set", () => {
    expect(inventory.schemaVersion).toBe(2);
    expect(discoverProcessCallSites()).toEqual([...inventory.callSites].sort());
    for (const entry of inventory.callSites) {
      const [, , , , owner, effectId] = entry.split("|");
      expect(["ops-agent", "data-manager-worker", "transitous-runner"]).toContain(owner);
      expect(effectId).toMatch(/^[a-z][A-Za-z0-9.-]+$/);
    }
  });

  it("counts a promisified process function and not a promisified function that starts no process", () => {
    const sourceText = [
      'import * as childProcess from "node:child_process";',
      'import { execFile } from "node:child_process";',
      'import { promisify } from "node:util";',
      'import { gzip } from "node:zlib";',
      "const execFileAsync = promisify(execFile);",
      "const execAsync = promisify(childProcess.exec);",
      "const gzipAsync = promisify(gzip);",
      'await execFileAsync("git", ["status"]);',
      'await execAsync("ls");',
      "await gzipAsync(bytes);",
    ].join("\n");
    expect(processCallSitesIn("apps/api/src/example.ts", sourceText)).toEqual([
      "apps/api/src/example.ts|execAsync|1|ls|",
      "apps/api/src/example.ts|execFileAsync|1|git|",
    ]);
  });

  const promisified = (...lines: string[]) =>
    processCallSitesIn(
      "apps/api/src/example.ts",
      ['import { promisify } from "node:util";', ...lines, 'await run("ls");'].join("\n"),
    );

  it.each([
    [
      "a function of a default import",
      'import cp from "node:child_process";',
      "const run = promisify(cp.spawn);",
    ],
    [
      "a function of an import = require",
      'import cp = require("child_process");',
      "const run = promisify(cp.execFile);",
    ],
    ["a function of a require() call", "", 'const run = promisify(require("child_process").exec);'],
    [
      "a local alias",
      'import { execFile } from "node:child_process";',
      "const f = execFile;\nconst run = promisify(f);",
    ],
    [
      "a function re-exported through a local module",
      'import { execFile } from "./proc";',
      "const run = promisify(execFile);",
    ],
    [
      "a bound function",
      'import { execFile } from "node:child_process";',
      "const run = promisify(execFile.bind(null));",
    ],
    ["an identifier of unknown origin", "", "const run = promisify(somethingElse);"],
  ])("counts the promisification of %s", (_form, importLine, declaration) => {
    expect(promisified(importLine, declaration)).toEqual(["apps/api/src/example.ts|run|1|ls|"]);
  });

  it.each([
    ["util.promisify", 'import util from "node:util";', "const run = util.promisify(execFile);"],
    [
      "a renamed promisify",
      'import { promisify as toPromise } from "node:util";',
      "const run = toPromise(execFile);",
    ],
  ])("counts a process function promisified through %s", (_form, importLine, declaration) => {
    expect(
      promisified('import { execFile } from "node:child_process";', importLine, declaration),
    ).toEqual(["apps/api/src/example.ts|run|1|ls|"]);
  });

  it("counts a promisified process function that no binding names", () => {
    expect(
      processCallSitesIn(
        "apps/api/src/example.ts",
        [
          'import { promisify } from "node:util";',
          'import { execFile } from "node:child_process";',
          'await promisify(execFile)("ls");',
        ].join("\n"),
      ),
    ).toEqual(["apps/api/src/example.ts|promisify|1|execFile|"]);
  });

  it.each([
    [
      "a namespace import",
      'import * as cp from "node:child_process";',
      'cp.exec("ls");',
      "cp.exec",
    ],
    ["a default import", 'import cp from "child_process";', 'cp.spawn("ls");', "cp.spawn"],
    ["an import = require", 'import cp = require("child_process");', 'cp.fork("ls");', "cp.fork"],
    [
      "a require() binding",
      "",
      'const cp = require("node:child_process");\ncp.execSync("ls");',
      "cp.execSync",
    ],
  ])("counts a direct call through %s of a process module", (_form, importLine, call, callee) => {
    expect(processCallSitesIn("apps/api/src/example.ts", `${importLine}\n${call}`)).toEqual([
      `apps/api/src/example.ts|${callee}|1|ls|`,
    ]);
  });

  it.each([
    ["zlib by a named import", 'import { gzip } from "node:zlib";', "promisify(gzip)"],
    [
      "zlib by a namespace import",
      'import * as zlib from "zlib";',
      "promisify(zlib.brotliCompress)",
    ],
    ["crypto by a named import", 'import { scrypt } from "node:crypto";', "promisify(scrypt)"],
    ["crypto by a default import", 'import crypto from "crypto";', "promisify(crypto.scrypt)"],
    ["fs by a named import", 'import { readFile } from "fs";', "promisify(readFile)"],
    ["fs by an import = require", 'import fs = require("node:fs");', "promisify(fs.stat)"],
    ["stream by a named import", 'import { pipeline } from "node:stream";', "promisify(pipeline)"],
  ])("does not count a promisified function of %s", (_form, importLine, promisifyCall) => {
    expect(promisified(importLine, `const run = ${promisifyCall};`)).toEqual([]);
  });

  it("maps the frozen typed-effect set exactly to its authenticated role and ops-agent owner", () => {
    const mapped = Object.values(inventory.typedEffectRoles).flat().sort();
    expect(mapped).toEqual([...OPS_OPERATION_KINDS].sort());
    expect(new Set(mapped).size).toBe(mapped.length);
    for (const role of ["api", "data-manager"] as const) {
      for (const kind of inventory.typedEffectRoles[role]) {
        expect(OPS_KIND_POLICIES[kind as keyof typeof OPS_KIND_POLICIES].role).toBe(role);
      }
    }
    for (const kind of inventory.trustedDataSourceKinds) expect(mapped).toContain(kind);
  });

  it("links every business effect and source union bidirectionally to exact typed kinds", () => {
    const businessKinds = inventory.businessEffects.flatMap((effect) => effect.typedKinds).sort();
    expect(businessKinds).toEqual([...OPS_OPERATION_KINDS].sort());
    expect(new Set(businessKinds).size).toBe(businessKinds.length);
    for (const effect of inventory.businessEffects) {
      expect(effect.id).toMatch(/^[a-z][a-z0-9.-]+$/);
      for (const callSiteId of effect.callSiteIds) {
        expect(
          inventory.callSites.some((entry) => entry.startsWith(`${callSiteId}|`)),
          `${effect.id}: ${callSiteId}`,
        ).toBe(true);
      }
      for (const semanticSource of effect.semanticSources) {
        expect(sourceSymbolExists(semanticSource), `${effect.id}: ${semanticSource}`).toBe(true);
      }
    }
    for (const [sourceId, expected] of Object.entries(inventory.sourceUnions)) {
      expect(readLiteralUnion(sourceId).sort()).toEqual([...expected].sort());
    }
  });

  it("compares the exact normalized authority mount set across every production manifest", () => {
    expect(discoverAuthorityMounts()).toEqual([...inventory.mounts].sort());
  });

  it("compares the exact normalized Docker provider set across production service configuration", () => {
    expect(discoverDockerProviders()).toEqual([...inventory.providers].sort());
  });
});
