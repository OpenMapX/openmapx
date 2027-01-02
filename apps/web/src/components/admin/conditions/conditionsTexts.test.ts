import { answerLists, NEWER } from "@openmapx/core/conditions-administration/testing";
import { de, en } from "@openmapx/i18n";
import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";

/** The text for each list of values in an answer, by the end of the list's name, and its argument. */
const WORDED: readonly (readonly [list: string, text: string, argument: string])[] = [
  ["Account.authority", "accounts.authority", "authority"],
  ["Account.login.state", "login.state", "state"],
  ["Blocker.code", "blocker", "code"],
  [".acquires.area", "costs.acquires", "area"],
  [".basis", "costs.basis", "basis"],
  [".qualification", "costs.trial", "status"],
  [".overLimit.limit", "costs.name", "measure"],
  [".warnings.code", "costs.warning", "code"],
  [".warnings.limit", "costs.name", "measure"],
  [".actions", "review.action", "action"],
  [".restricts.why", "review.restriction", "why"],
  [".restricted.why", "review.restriction", "why"],
  [".coverage.part", "review.part", "part"],
  [".coverage.part", "review.coverageGap", "part"],
  [".data.held.reason", "waiting.held", "reason"],
  ["Decision.review.feeds.held.reason", "review.held", "reason"],
  ["ChangePreview.feeds.held.reason", "review.held", "reason"],
  ["FeedView.held.reason", "review.held", "reason"],
  ["FeedDetail.held.reason", "review.held", "reason"],
  [".held.uses", "use", "use"],
  [".options.uses", "settings.purpose", "purpose"],
  ["CredentialGap.reason", "gap", "reason"],
  ["CredentialGap.reason", "gapShort", "reason"],
  [".role", "role", "role"],
  ["Decision.result.waiting", "role", "role"],
  [".blocked", "state", "state"],
  ["FeedView.state", "state", "state"],
  ["FeedDetail.state", "state", "state"],
  ["ChangePreview.feeds.state", "state", "state"],
  [".adoption", "adoption", "adoption"],
  [".adoption", "status.adoption", "adoption"],
  [".problem.code", "problem", "code"],
  [".problems.code", "problem", "code"],
  [".lastOutcome", "data.outcome", "outcome"],
  [".overdue.work", "overdue.work", "work"],
  [".recovery.state", "recovery.state", "state"],
  [".recovery.holds", "recovery.hold", "hold"],
  [".products.state", "recovery.product", "state"],
  ["ReleasePreview.kind", "release.kind", "kind"],
];
/** Lists whose values the page goes by and shows in no text of their own, or not at all. */
const NOT_WORDED = [
  "Account.fields.purpose",
  // These two stay closed: an answer with another value is not read.
  "Attempt.state",
  "Decision.outcome",
  ".acquires.what",
  ".lane",
  ".accessMode",
  // A feed is named by its ID there.
  "ChangePreview.differences.part",
  "Decision.review.access",
  "Decision.review.origin",
  ".recovery.origin",
  ".origin",
  // `unknown` is the general text.
  "Intake.stagingFailure",
];

const ARGUMENTS = {
  ...{ count: 1, current: 1, rebuilding: 1, waiting: 1, names: "n", coverage: "c", feed: "f" },
  ...{ limit: "l", uses: "u", revision: "1", time: "t", gap: "g", until: "u", from: "f" },
};

describe.each([
  ["en", en],
  ["de", de],
] as const)("the values of an answer in %s", (locale, messages) => {
  const t = createTranslator({ locale, messages, namespace: "adminConditions" }) as unknown as (
    key: string,
    values: Record<string, unknown>,
  ) => string;

  it.each(answerLists())("words every known value of %s, and any other", (list: string, values) => {
    const worded = WORDED.filter(([end]) => list.endsWith(end));
    if (NOT_WORDED.some((end) => list.endsWith(end))) return expect(worded).toEqual([]);
    expect(worded).not.toEqual([]);
    for (const [, text, argument] of worded) {
      const said = (value: string) => t(text, { ...ARGUMENTS, [argument]: value });
      // No code is shown to anybody, whichever it is.
      expect(said(NEWER)).not.toContain(NEWER);
      for (const value of values) expect([value, said(value)]).not.toEqual([value, said(NEWER)]);
    }
  });
});
