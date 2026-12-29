import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Every `table.column` a restore's replay, its job cleanup and its final
 * transaction touch. A later release's restore runs them against an earlier
 * release's database, so every later release must keep reading this listing
 * as it is: it may grow, never shrink, and is never edited. Read on first
 * use, so a test that mocks `node:fs` can still import this module.
 */
export function pinnedRestoreReplayColumns(): readonly string[] {
  cachedColumns ??= [1, 2].flatMap(
    (version) =>
      JSON.parse(
        readFileSync(
          join(import.meta.dirname, "fixtures", `restore-replay-columns-v${version}.json`),
          "utf8",
        ),
      ) as string[],
  );
  return cachedColumns;
}

let cachedColumns: readonly string[] | undefined;

const KEYWORDS = new Set(
  [
    "AND",
    "ARRAY",
    "AS",
    "AT",
    "BEGIN",
    "CASE",
    "COMMIT",
    "CONFLICT",
    "COPY",
    "CREATE",
    "CURRENT_TIMESTAMP",
    "DELETE",
    "DISTINCT",
    "DO",
    "DROP",
    "ELSE",
    "END",
    "EXISTS",
    "FOR",
    "FROM",
    "IN",
    "INSERT",
    "INTO",
    "IS",
    "NOT",
    "NULL",
    "ON",
    "OR",
    "RETURNING",
    "SELECT",
    "SET",
    "STDIN",
    "TABLE",
    "TEMP",
    "THEN",
    "TIME",
    "UPDATE",
    "USING",
    "VALUES",
    "WHEN",
    "WHERE",
    "WITH",
    "ZONE",
  ].map((word) => word.toUpperCase()),
);

type Token = { word: string } | { symbol: string };

const isWord = (token: Token | undefined): token is { word: string } =>
  token !== undefined && "word" in token;
const isKeyword = (token: Token | undefined) =>
  isWord(token) && KEYWORDS.has(token.word.toUpperCase());
const isSymbol = (token: Token | undefined, symbol: string) =>
  token !== undefined && "symbol" in token && token.symbol === symbol;

/** SQL text without psql meta-commands, COPY data, literals, casts and parameters. */
function sqlText(script: string): string {
  const lines: string[] = [];
  let copying = false;
  for (const line of script.split("\n")) {
    if (copying) {
      if (line === "\\.") copying = false;
      continue;
    }
    if (line.startsWith("\\")) continue;
    const meta = line.indexOf("\\");
    lines.push(meta >= 0 ? line.slice(0, meta) : line);
    if (/FROM STDIN;\s*$/i.test(line)) copying = true;
  }
  return lines
    .join("\n")
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/'(?:[^']|'')*'/g, " ")
    .replace(/::\s*[A-Za-z_][A-Za-z0-9_]*/g, " ")
    .replace(/\$\d+/g, " ")
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, " ")
    .replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, "$1");
}

function tokens(statement: string): Token[] {
  const out: Token[] = [];
  for (const match of statement.matchAll(
    /([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)|(\S)/g,
  )) {
    if (match[1]) out.push({ word: match[1] });
    else if (match[2]) out.push({ symbol: match[2] });
  }
  return out;
}

/**
 * The columns `script` names that the pinned listing does not hold, as
 * `table.column` (or `?.column` when no table of its statement has it).
 * Each statement's tables come from `FROM`, `UPDATE`, `INTO`, `JOIN`,
 * `USING`, `TABLE` and `COPY`; a qualified column resolves through its
 * alias, an unqualified one against any of them. Temporary tables, CTEs,
 * aliases and functions are not columns.
 */
export function unpinnedColumns(
  script: string,
  pinned: readonly string[] = pinnedRestoreReplayColumns(),
): string[] {
  const missing: string[] = [];
  for (const statement of sqlText(script).split(";")) {
    const list = tokens(statement);
    const ctes = new Set<string>();
    const temporary = new Set<string>();
    const aliases = new Map<string, string>();
    const names = new Set<string>();
    const tables = new Set<string>();
    list.forEach((token, index) => {
      if (isWord(token) && isKeyword(list[index + 1]) && isSymbol(list[index + 2], "(")) {
        const next = list[index + 1];
        if (isWord(next) && next.word.toUpperCase() === "AS") ctes.add(token.word);
      }
    });
    list.forEach((token, index) => {
      if (!isWord(token)) return;
      const keyword = token.word.toUpperCase();
      const previous = list[index - 1];
      if (keyword === "TEMP") {
        const name = list[index + 2];
        if (isWord(name)) temporary.add(name.word);
      }
      const namesTable = ["INTO", "TABLE", "COPY"].includes(keyword);
      const readsTable = ["FROM", "UPDATE", "JOIN", "USING"].includes(keyword);
      if (!namesTable && !readsTable) return;
      if (keyword === "FROM" && isWord(previous) && previous.word.toUpperCase() === "DISTINCT")
        return;
      const table = list[index + 1];
      if (!isWord(table) || isKeyword(table)) return;
      if (readsTable && isSymbol(list[index + 2], "(")) return;
      names.add(table.word);
      if (ctes.has(table.word)) return;
      if (!temporary.has(table.word) && !table.word.startsWith("_openmapx_"))
        tables.add(table.word);
      else temporary.add(table.word);
      let at = index + 2;
      if (isWord(list[at]) && (list[at] as { word: string }).word.toUpperCase() === "AS") at += 1;
      const alias = list[at];
      if (isWord(alias) && !isKeyword(alias)) aliases.set(alias.word, table.word);
    });
    list.forEach((token, index) => {
      const alias = list[index + 1];
      if (isKeyword(token) && (token as { word: string }).word.toUpperCase() === "AS")
        if (isWord(alias) && !isSymbol(list[index + 2], "(") && !aliases.has(alias.word))
          names.add(alias.word);
    });
    const check = (column: string, table?: string) => {
      if (table !== undefined) {
        if (temporary.has(table)) return;
        if (!pinned.includes(`${table}.${column}`)) missing.push(`${table}.${column}`);
        return;
      }
      if (tables.size === 0) return;
      if (![...tables].some((candidate) => pinned.includes(`${candidate}.${column}`)))
        missing.push(`?.${column}`);
    };
    list.forEach((token, index) => {
      if (!isWord(token) || isKeyword(token) || isSymbol(list[index + 1], "(")) return;
      const { word } = token;
      if (names.has(word) || aliases.has(word) || ctes.has(word)) return;
      const dot = word.lastIndexOf(".");
      if (dot < 0) {
        check(word);
        return;
      }
      const qualifier = word.slice(0, dot);
      const column = word.slice(dot + 1);
      const table = aliases.get(qualifier) ?? (tables.has(qualifier) ? qualifier : undefined);
      if (table === undefined && temporary.has(qualifier)) return;
      check(column, table);
    });
  }
  return missing;
}
