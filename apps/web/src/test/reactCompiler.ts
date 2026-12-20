import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";

const webRoot = resolve(import.meta.dirname, "../..");
const webRequire = createRequire(resolve(webRoot, "package.json"));

interface BabelTransformResult {
  code?: string | null;
}

interface NextBabelCore {
  transformSync: (
    code: string,
    options: {
      filename: string;
      parserOpts: { plugins: string[] };
      plugins: unknown[];
    },
  ) => BabelTransformResult | null;
}

interface CompilerEvent {
  kind: string;
  detail?: { reason?: string; description?: string };
}

/**
 * Compiles a real TypeScript module through the installed `babel-plugin-react-compiler`
 * (using Next.js's bundled Babel) and evaluates it against supplied dependencies,
 * asserting that React Compiler compiled every function without bailout errors.
 */
export function loadReactCompiledModule<T>(
  sourcePath: string,
  dependencies: Record<string, unknown>,
): T {
  const absolutePath = resolve(sourcePath);
  const source = readFileSync(absolutePath, "utf8");
  const babel = webRequire("next/dist/compiled/babel/core.js") as NextBabelCore;
  const compilerPlugin = webRequire.resolve("babel-plugin-react-compiler");
  const events: CompilerEvent[] = [];

  const transformed = babel.transformSync(source, {
    filename: absolutePath,
    parserOpts: {
      plugins: absolutePath.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
    },
    plugins: [
      [
        compilerPlugin,
        {
          logger: {
            logEvent(_filename: string | null, event: CompilerEvent) {
              events.push(event);
            },
          },
        },
      ],
    ],
  });

  const failures = events.filter((event) => event.kind === "CompileError");
  if (failures.length > 0) {
    throw new Error(
      `React Compiler failed on ${sourcePath}: ${failures
        .map((f) => f.detail?.reason ?? f.detail?.description ?? "unknown")
        .join("; ")}`,
    );
  }
  if (!events.some((event) => event.kind === "CompileSuccess")) {
    throw new Error(`React Compiler produced no compiled functions for ${sourcePath}`);
  }
  if (!transformed?.code) {
    throw new Error(`React Compiler produced empty output for ${sourcePath}`);
  }

  const transpiled = ts.transpileModule(transformed.code, {
    fileName: absolutePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });

  const mod: { exports: Record<string, unknown> } = { exports: {} };
  const localRequire = (specifier: string) => {
    if (Object.hasOwn(dependencies, specifier)) return dependencies[specifier];
    throw new Error(`Unexpected import "${specifier}" while loading compiled ${sourcePath}`);
  };
  const evaluate = new Function("require", "exports", "module", transpiled.outputText) as (
    req: (specifier: string) => unknown,
    exports: Record<string, unknown>,
    moduleObj: { exports: Record<string, unknown> },
  ) => void;
  evaluate(localRequire, mod.exports, mod);
  return mod.exports as T;
}
