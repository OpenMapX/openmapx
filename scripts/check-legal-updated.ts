/**
 * Repository policy guard: keep the legal pages' "Last updated" date honest.
 *
 * The Privacy Policy and Terms pages each render a hand-set "Last updated: <Month
 * YYYY>" (EN) / "Zuletzt aktualisiert: <Monat JJJJ>" (DE). Two failure modes this
 * guards against:
 *
 *   1. Staleness — a legal content file has changes but its date line
 *      wasn't bumped in the same change. Uses the staged diff (`git diff --cached`),
 *      or the committed PR diff when OPENMAPX_POLICY_BASE is supplied by CI.
 *      A second edit on the same calendar day can keep the existing date in CI.
 *      A required CI base that cannot be resolved is a failure. A changed
 *      `privacyNotice` in an integration's `strings/<locale>.json` counts as a
 *      Privacy Policy change, because the page renders it.
 *   2. Locale drift — the EN and DE copies of a page disagree on the date.
 *
 * Run on demand with `pnpm check-legal-updated`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Page {
  key: string;
  /** Repo-relative paths (matching `git diff --cached --name-only` output). */
  files: { en: string; de: string };
}

const PAGES: Page[] = [
  {
    key: "privacy",
    files: {
      en: "apps/web/src/app/(legal)/privacy/content.en.tsx",
      de: "apps/web/src/app/(legal)/privacy/content.de.tsx",
    },
  },
  {
    key: "terms",
    files: {
      en: "apps/web/src/app/(legal)/terms/content.en.tsx",
      de: "apps/web/src/app/(legal)/terms/content.de.tsx",
    },
  },
];

/** EN format: "June 12, 2026" (month day, year). */
const EN_DATE = /Last updated:\s*([A-Za-zäöüÄÖÜ]+)\s+(\d{1,2}),?\s+(\d{4})/;
/** DE format: "12. Juni 2026" (day. month year). */
const DE_DATE = /Zuletzt aktualisiert:\s*(\d{1,2})\.\s+([A-Za-zäöüÄÖÜ]+)\s+(\d{4})/;

/** A line is a "date line" iff it parses as a valid date in either locale. */
const isDateLine = (line: string) => EN_DATE.test(line) || DE_DATE.test(line);

/** English + German month names → 1-12 (shared spellings like "April" listed once). */
const MONTHS: Record<string, number> = {
  january: 1,
  februar: 2,
  february: 2,
  januar: 1,
  märz: 3,
  march: 3,
  april: 4,
  may: 5,
  mai: 5,
  june: 6,
  juni: 6,
  july: 7,
  juli: 7,
  august: 8,
  september: 9,
  october: 10,
  oktober: 10,
  november: 11,
  december: 12,
  dezember: 12,
};

const problems: string[] = [];
// biome-ignore lint/suspicious/noUndeclaredEnvVars: CLI-only input; this policy script does not run through Turbo.
const comparisonBase = process.env.OPENMAPX_POLICY_BASE;

function parseDate(
  text: string,
  label: string,
): { y: number; m: number; d: number; raw: string } | null {
  const en = text.match(EN_DATE);
  const de = text.match(DE_DATE);
  const parts = en
    ? { monthName: en[1], day: en[2], year: en[3] }
    : de
      ? { day: de[1], monthName: de[2], year: de[3] }
      : undefined;
  if (!parts?.monthName || !parts.day || !parts.year) {
    problems.push(`${label}: no "Last updated: <day Month YYYY>" line found`);
    return null;
  }
  const { monthName, year } = parts;
  const day = Number(parts.day);
  const m = MONTHS[monthName.toLowerCase()];
  if (!m) {
    problems.push(`${label}: unrecognized month "${monthName}"`);
    return null;
  }
  return { y: Number(year), m, d: day, raw: `${day} ${monthName} ${year}` };
}

/** Staged file list, or null when git/staged info is unavailable. */
function stagedFiles(): string[] | null {
  try {
    const args = comparisonBase
      ? ["diff", "--name-only", "-z", comparisonBase, "HEAD", "--"]
      : ["diff", "--cached", "--name-only", "-z"];
    const out = execFileSync("git", args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    return out.split("\0").filter(Boolean);
  } catch {
    if (comparisonBase)
      problems.push("Cannot compare legal content with the required policy base.");
    return null;
  }
}

function diffTouchesDateLine(diff: string): boolean {
  return diff
    .split("\n")
    .some((line) => (line.startsWith("+") || line.startsWith("-")) && isDateLine(line));
}

function mergeHead(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "MERGE_HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Did the staged result touch a date line relative to either merge parent?
 *
 * A same-day merge can legitimately retain parent one's already-current date
 * while advancing parent two's older legal copy. Checking only `HEAD` rejects
 * that honest resolution, so an active merge also compares the index with
 * `MERGE_HEAD`. Ordinary commits retain the original single-parent behavior.
 */
function dateLineChangedInStaged(file: string): boolean {
  const references: Array<string | null> = [null];
  if (comparisonBase) {
    try {
      // Include merge-parent diffs: a same-day merge may retain main's date
      // while advancing the topic's older date. GitHub adds another synthetic
      // merge, so inspecting only HEAD's immediate parents loses that evidence.
      return diffTouchesDateLine(
        execFileSync(
          "git",
          ["log", "--full-history", "--format=", "-m", "-p", `${comparisonBase}..HEAD`, "--", file],
          {
            cwd: REPO_ROOT,
            encoding: "utf8",
          },
        ),
      );
    } catch {
      return false;
    }
  }
  const secondParent = mergeHead();
  if (secondParent) references.push(secondParent);
  for (const reference of references) {
    try {
      const args = ["diff", "--cached", ...(reference ? [reference] : []), "--", file];
      const diff = execFileSync("git", args, {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      if (diffTouchesDateLine(diff)) return true;
    } catch {
      // Try the remaining parent, if any; a failed Git lookup is not evidence
      // that the legal date changed.
    }
  }
  return false;
}

function matchesLastCommitDate(file: string, date: ReturnType<typeof parseDate>): boolean {
  if (!comparisonBase || !date) return false;
  try {
    // Path history skips synthetic merges that just inherit the file. %cI
    // preserves the committer's calendar day and offset after a rebase.
    const timestamp = execFileSync(
      "git",
      ["log", "-1", "--format=%cI", `${comparisonBase}..HEAD`, "--", file],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    const [year, month, day] = timestamp.slice(0, 10).split("-").map(Number);
    return date.y === year && date.m === month && date.d === day;
  } catch {
    return false;
  }
}

/**
 * An integration's `privacyNotice` renders on the Privacy Policy, so changing
 * it changes the policy even when the page's own files are untouched.
 */
const INTEGRATION_STRINGS = /^integrations\/[^/]+\/strings\/[^/]+\.json$/;

/** The serialized `privacyNotice` of a strings file at a revision ("" is the index). */
function privacyNoticeAt(revision: string, file: string): string {
  try {
    const text = execFileSync("git", ["show", `${revision}:${file}`], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.stringify((JSON.parse(text) as { privacyNotice?: unknown }).privacyNotice ?? null);
  } catch {
    // An absent or unparsable file carries no notice; JSON validity is checked elsewhere.
    return "null";
  }
}

function privacyNoticeChanged(file: string): boolean {
  const [before, after] = comparisonBase ? [comparisonBase, "HEAD"] : ["HEAD", ""];
  return privacyNoticeAt(before, file) !== privacyNoticeAt(after, file);
}

function main(): void {
  if (comparisonBase && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(comparisonBase)) {
    console.error("OPENMAPX_POLICY_BASE must be a full Git commit SHA.");
    process.exit(1);
  }
  const staged = stagedFiles();

  for (const page of PAGES) {
    const enPath = join(REPO_ROOT, page.files.en);
    const dePath = join(REPO_ROOT, page.files.de);
    if (!existsSync(enPath) || !existsSync(dePath)) {
      problems.push(`${page.key}: content files missing`);
      continue;
    }

    const enDate = parseDate(readFileSync(enPath, "utf8"), page.files.en);
    const deDate = parseDate(readFileSync(dePath, "utf8"), page.files.de);

    // Locale drift: EN and DE must agree on the date.
    if (
      enDate &&
      deDate &&
      (enDate.y !== deDate.y || enDate.m !== deDate.m || enDate.d !== deDate.d)
    ) {
      problems.push(
        `${page.key}: EN and DE "Last updated" disagree (${enDate.raw} vs ${deDate.raw}) — keep both locales in sync.`,
      );
    }

    // Staged edits still require a bump. CI can also verify a same-day edit.
    if (staged) {
      for (const [rel, date] of [
        [page.files.en, enDate],
        [page.files.de, deDate],
      ] as const) {
        if (
          staged.includes(rel) &&
          !dateLineChangedInStaged(rel) &&
          !matchesLastCommitDate(rel, date)
        ) {
          problems.push(
            `${rel} has changes but its "Last updated" date wasn't bumped — update it in the same change.`,
          );
        }
      }
    }
  }

  const privacyPage = PAGES.find((page) => page.key === "privacy");
  if (staged && privacyPage) {
    const bumped = () =>
      dateLineChangedInStaged(privacyPage.files.en) &&
      dateLineChangedInStaged(privacyPage.files.de);
    for (const rel of staged.filter((file) => INTEGRATION_STRINGS.test(file))) {
      if (privacyNoticeChanged(rel) && !bumped()) {
        problems.push(
          `${rel} changes its privacyNotice, which renders on the Privacy Policy, but the privacy page's "Last updated" date wasn't bumped — update it in the same change.`,
        );
      }
    }
  }

  if (problems.length) {
    console.error('✖ Legal "Last updated" check failed:');
    for (const p of problems) console.error(`  • ${p}`);
    process.exit(1);
  }

  const note = staged === null ? " (staleness check skipped — no git staged info)" : "";
  console.log(`✓ Legal "Last updated" dates are consistent across locales${note}.`);
}

main();
