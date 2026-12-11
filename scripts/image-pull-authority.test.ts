import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Images enter a host only through the one pull function. This gate reads the
 * production sources of every service that talks to Docker and refuses:
 *
 * 1. a pull argument list (`["pull", …]`, `["image", "pull", …]`) anywhere but
 *    the pull function's own module, which holds exactly one. The verb is
 *    read after leading spreads, a leading `"compose"` and Compose's global
 *    options, so `[...composePrefix(), "pull", id]` and
 *    `["compose", "-f", file, "pull"]` are pull lists too;
 * 2. a `run` or `create` list (also `container run`, `container create`) that
 *    does not forbid Docker to pull: it holds `"--pull=never"`, the exported
 *    `NO_PULL_FLAG`, or the adjacent pair `"--pull", "never"`. A list passed
 *    straight to a Compose call (Compose `run` obeys the rendered
 *    `pull_policy`) and a list passed to a call whose first argument names
 *    another program than `docker` are not Docker lists. Nor is a closed
 *    vocabulary (string literals only, none a flag), unless it is passed to
 *    `docker` or to one of the Docker runners, where a literal image counts;
 * 3. any other `--pull` value, also one built in a template literal, and a
 *    `pull_policy` other than the literal `"never"`, also a shorthand one;
 * 4. a Compose file built in code whose service has an image but no
 *    `pull_policy` of its own.
 *
 * A site this finds is switched to the pull function or given the flag; the
 * exemptions above are not widened for it. The gate reads array literals
 * only: a list assembled with `push`, or one whose verb is held in a
 * variable, is not seen.
 */

const REPO_ROOT = join(__dirname, "..");
const SOURCE_ROOTS = [
  "apps/ops-agent/src",
  "apps/api/src",
  "packages/cli/src",
  "packages/core/src",
  "services/data-manager/src",
];
const PULL_MODULE = "packages/core/src/services/image-pull.ts";
const NO_PULL = "--pull=never";
const NO_PULL_CONSTANT = "NO_PULL_FLAG";

function productionSources(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!["__tests__", "__fixtures__", "node_modules"].includes(entry.name)) walk(path);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        files.push(path);
      }
    }
  };
  for (const directory of SOURCE_ROOTS) walk(join(root, directory));
  return files.sort();
}

function stringValue(node: ts.Node | undefined): string | undefined {
  if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)))
    return node.text;
  return undefined;
}

function isNoPullConstant(node: ts.Expression): boolean {
  return (
    (ts.isIdentifier(node) && node.text === NO_PULL_CONSTANT) ||
    (ts.isPropertyAccessExpression(node) && node.name.text === NO_PULL_CONSTANT)
  );
}

function propertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return undefined;
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return "";
}

/** The call an array literal is passed to directly, through `as`/`satisfies` and parentheses. */
function receivingCall(array: ts.ArrayLiteralExpression): ts.CallExpression | undefined {
  let node: ts.Node = array;
  while (
    ts.isParenthesizedExpression(node.parent) ||
    ts.isAsExpression(node.parent) ||
    ts.isSatisfiesExpression(node.parent)
  )
    node = node.parent;
  const parent = node.parent;
  if (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === node))
    return parent;
  return undefined;
}

/** The injected Docker runners, which take Docker's arguments without a program name. */
const DOCKER_RUNNERS = new Set(["run", "runDocker", "docker", "helperDocker"]);

/** Compose's global options that take a value, as Compose calls are built. */
const COMPOSE_GLOBAL_OPTIONS = new Set([
  "-f",
  "--file",
  "-p",
  "--project-name",
  "--project-directory",
  "--env-file",
  "--profile",
]);

/**
 * Where a list's verb stands: after leading spreads (a Compose or stack
 * prefix), a leading `"compose"` and Compose's global options with their
 * values, written as a pair or as `--option=value`.
 */
function verbIndex(elements: readonly ts.Expression[]): number {
  let index = 0;
  while (elements[index] && ts.isSpreadElement(elements[index] as ts.Expression)) index++;
  if (stringValue(elements[index]) === "compose") index++;
  for (;;) {
    const value = stringValue(elements[index]);
    if (value !== undefined && COMPOSE_GLOBAL_OPTIONS.has(value)) index += 2;
    else if (value !== undefined && COMPOSE_GLOBAL_OPTIONS.has(value.split("=", 1)[0] ?? ""))
      index++;
    else return index;
  }
}

function isPullList(elements: readonly ts.Expression[]): boolean {
  const at = verbIndex(elements);
  const verb = stringValue(elements[at]);
  return verb === "pull" || (verb === "image" && stringValue(elements[at + 1]) === "pull");
}

function isRunOrCreateList(elements: readonly ts.Expression[]): boolean {
  const first = stringValue(elements[0]);
  if (first === "run" || first === "create") return true;
  const second = stringValue(elements[1]);
  return first === "container" && (second === "run" || second === "create");
}

/**
 * Whether the list says anything about pulling: the no-pull flag in either
 * form, or another `--pull` value, which rule 3 reports on its own.
 */
function namesPullFlag(elements: readonly ts.Expression[]): boolean {
  return elements.some((element) => {
    const value = stringValue(element);
    return (
      isNoPullConstant(element) ||
      (value !== undefined && (value === "--pull" || value.startsWith("--pull=")))
    );
  });
}

/** The array literals the file's own `const` declarations name, by name. */
function constantArrays(source: ts.SourceFile): Map<string, ts.ArrayLiteralExpression> {
  const arrays = new Map<string, ts.ArrayLiteralExpression>();
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0
    ) {
      let value: ts.Expression = node.initializer;
      while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
      if (ts.isArrayLiteralExpression(value)) arrays.set(node.name.text, value);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return arrays;
}

/**
 * String literals only, none a flag; a spread counts when it spreads a `const`
 * array of this file that is itself such a vocabulary.
 */
function isClosedVocabulary(
  elements: readonly ts.Expression[],
  arrays: ReadonlyMap<string, ts.ArrayLiteralExpression>,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  return elements.every((element) => {
    if (ts.isSpreadElement(element) && ts.isIdentifier(element.expression)) {
      const name = element.expression.text;
      const spread = arrays.get(name);
      return (
        spread !== undefined &&
        !seen.has(name) &&
        isClosedVocabulary(spread.elements, arrays, new Set([...seen, name]))
      );
    }
    const value = stringValue(element);
    return value !== undefined && !value.startsWith("-");
  });
}

function isExemptRunList(
  array: ts.ArrayLiteralExpression,
  arrays: ReadonlyMap<string, ts.ArrayLiteralExpression>,
): boolean {
  const call = receivingCall(array);
  if (call) {
    const callee = calleeName(call);
    if (/compose/i.test(callee)) return true;
    const program = stringValue(call.arguments[0]);
    if (program !== undefined && program !== "docker") return true;
    // Handed to Docker, a list of literals names its image literally.
    if (program === "docker" || DOCKER_RUNNERS.has(callee)) return false;
  }
  return isClosedVocabulary(array.elements, arrays);
}

interface PullScan {
  violations: string[];
  pullLists: number;
}

function scan(file: string, sourceText: string): PullScan {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const arrays = constantArrays(source);
  const violations: string[] = [];
  let pullLists = 0;
  const report = (node: ts.Node, message: string) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push(`${file}:${line + 1}: ${message}`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isArrayLiteralExpression(node)) {
      if (isPullList(node.elements)) {
        pullLists += 1;
        if (file !== PULL_MODULE)
          report(node, "pull list outside the pull function; pull through pullImage");
      } else if (
        isRunOrCreateList(node.elements) &&
        !namesPullFlag(node.elements) &&
        !isExemptRunList(node, arrays)
      ) {
        report(node, `run or create list without ${NO_PULL}`);
      }
    }
    const text = stringValue(node);
    if (text !== undefined && text !== NO_PULL) {
      if (text.startsWith("--pull=")) report(node, `pull flag ${text}; only ${NO_PULL}`);
      else if (text === "--pull") {
        const parent = node.parent;
        const siblings = ts.isArrayLiteralExpression(parent) ? parent.elements : undefined;
        const next = siblings?.[siblings.indexOf(node as ts.Expression) + 1];
        if (stringValue(next) !== "never") report(node, "pull flag --pull without never");
      }
    }
    // A value built at run time is never the literal no-pull flag.
    if (ts.isTemplateExpression(node) && node.head.text.startsWith("--pull"))
      report(node, `pull flag built from a template; only ${NO_PULL}`);
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === "pull_policy")
      report(node, 'pull_policy other than "never"');
    if (
      ts.isPropertyAssignment(node) &&
      propertyName(node.name) === "pull_policy" &&
      stringValue(node.initializer) !== "never"
    )
      report(node, 'pull_policy other than "never"');
    if (
      ts.isPropertyAssignment(node) &&
      propertyName(node.name) === "services" &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const service of node.initializer.properties) {
        if (!ts.isPropertyAssignment(service) || !ts.isObjectLiteralExpression(service.initializer))
          continue;
        const keys = service.initializer.properties.map((property) =>
          ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)
            ? propertyName(property.name)
            : undefined,
        );
        if (keys.includes("image") && !keys.includes("pull_policy"))
          report(service, 'compose service with an image but no pull_policy: "never"');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { violations, pullLists };
}

function pullViolationsIn(file: string, sourceText: string): string[] {
  return scan(file, sourceText).violations;
}

function countPullLists(file: string): number {
  return scan(file, readFileSync(join(REPO_ROOT, file), "utf8")).pullLists;
}

function findPullViolations(root: string): string[] {
  return productionSources(root).flatMap((path) =>
    pullViolationsIn(relative(root, path).split(sep).join("/"), readFileSync(path, "utf8")),
  );
}

describe("image pull authority", () => {
  it("finds no violation in the repository, and exactly one pull list in image-pull.ts", () => {
    expect(findPullViolations(REPO_ROOT)).toEqual([]);
    expect(countPullLists(PULL_MODULE)).toBe(1);
  });

  it("reads the sources of every service that talks to Docker", () => {
    const files = productionSources(REPO_ROOT).map((path) => relative(REPO_ROOT, path));
    for (const directory of SOURCE_ROOTS)
      expect(files.some((file) => file.startsWith(directory.split("/").join(sep)))).toBe(true);
    expect(files.some((file) => file.endsWith(".test.ts"))).toBe(false);
    expect(files.some((file) => file.split(sep).includes("__tests__"))).toBe(false);
  });

  it("declares the no-pull constant as the literal flag", () => {
    const source = ts.createSourceFile(
      PULL_MODULE,
      readFileSync(join(REPO_ROOT, PULL_MODULE), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const declarations = source.statements.flatMap((statement) =>
      ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.filter(
            (declaration) =>
              ts.isIdentifier(declaration.name) && declaration.name.text === NO_PULL_CONSTANT,
          )
        : [],
    );
    expect(declarations).toHaveLength(1);
    expect(stringValue(declarations[0]?.initializer)).toBe(NO_PULL);
  });

  it.each([
    ['execFile("docker", ["image", "pull", ref])'],
    ['run(["pull", image], context)'],
    ['dockerComposeStream(["pull", ...ids])'],
    ['["compose", "up", "--pull", "always"]'],
    ['({ pull_policy: "missing" })'],
    ['execa("docker", ["run", "--rm", image])'],
    ['const args = [\n  "run",\n  "--rm",\n  image,\n];'],
    ['run(["create", imageId, "true"])'],
    ['runDocker(["container", "create", image])'],
    ['const compose = { services: { es: { image: images.es, networks: ["x"] } } };'],
    ['execa("docker", ["run", "--pull=always", image])'],
    ['execa("docker", ["run", "--pull", "missing", image])'],
    ['run(["run", "--pull", image])'],
    ["const service = { pull_policy: policy };"],
    ['execa("docker", ["container", "run", "--rm", image] as const)'],
    ['const base = [image, "true"];\nrun(["create", ...base]);'],
    ['run(["create", ...probeArguments(image)])'],
    ['execa("docker", [...composePrefix(), "pull", id])'],
    ['["compose", "-f", f, "pull", id]'],
    ['run([...coreServices.stackComposeArgs(paths), "--profile", "all", "pull"])'],
    ['["compose", "--project-name=openmapx", "image", "pull", ref]'],
    ['execa("docker", ["run", "alpine", "true"])'],
    ['runDocker(["create", "busybox", "true"])'],
    // A template literal with a substitution, spelled in two parts.
    ["const args = [...prefix, `--pull=$" + "{policy}`, id];"],
    ["const service = { image, pull_policy };"],
  ])("recognises %s", (source) => expect(pullViolationsIn("x.ts", source)).toHaveLength(1));

  it.each([
    ['const ACTIONS = ["start", "stop", "pull"] as const;'],
    ['execa("docker", ["run", "--pull=never", "--rm", image])'],
    ['dockerComposeStream(["run", "--rm", "-T", "api"])'],
    ['runner("docker", dockerComposeArgs(file, ["run", "--rm", "pelias-schema"]))'],
    ['execa("pnpm", ["run", "build"])'],
    ['command: ["npm", "run", "create_index"]'],
    ['const compose = { services: { es: { image: images.es, pull_policy: "never" } } };'],
    ['execa("docker", ["run", "--pull", "never", "--rm", image])'],
    ['execa("docker", ["run", NO_PULL_FLAG, "--rm", image])'],
    ['execa("docker", ["container", "create", coreServices.NO_PULL_FLAG, image])'],
    ['const OPERATIONS = ["create", "verify", "restore"] as const;'],
    [
      'const MAIL = ["email_verification"] as const;\nconst ACTIONS = ["create", "invitation", ...MAIL] as const;',
    ],
    ['execa("pnpm", ["run", "--filter", "x", "build"])'],
    ['execa("docker", [...composePrefix(), "up", "-d", "--no-deps", id])'],
    ['dockerComposeStream([...prefix, "run", "--rm", "api", "true"])'],
    ['const SERVICE_ACTIONS = ["start", "stop", "restart", "pull"] as const;'],
  ])("accepts %s", (source) => expect(pullViolationsIn("x.ts", source)).toEqual([]));

  it("names the file and line of a violation", () => {
    expect(pullViolationsIn("a/b.ts", 'const x = 1;\nexeca("docker", ["run", image]);')).toEqual([
      "a/b.ts:2: run or create list without --pull=never",
    ]);
  });

  it("allows the one pull list only in the pull function's module", () => {
    const source = 'run(["image", "pull", reference])';
    expect(pullViolationsIn(PULL_MODULE, source)).toEqual([]);
    expect(pullViolationsIn("packages/core/src/services/other.ts", source)).toHaveLength(1);
  });
});
