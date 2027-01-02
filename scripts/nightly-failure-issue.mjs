const AUTHOR = "github-actions[bot]";
const PASSING = ["success", "skipped"];

function describeJob({ name, html_url, steps = [] }) {
  const failed = steps.filter((step) => !PASSING.includes(step.conclusion) && step.conclusion);
  const names = failed.map((step) => step.name).join(", ");
  return `- [${name}](${html_url})${names && `: ${names}`}`;
}

/**
 * Keeps one open issue per nightly workflow that fails: opens it on the first
 * failure, refreshes it on each later one and closes it on the next pass.
 */
export async function reportNightlyRun({ github, context }) {
  const { repo, serverUrl } = context;
  const run = context.payload.workflow_run;
  const { data } = await github.rest.actions.listWorkflowRuns({
    ...repo,
    workflow_id: run.workflow_id,
    event: "schedule",
    status: "completed",
    per_page: 100,
  });
  // Somebody can re-run an older night. Its result says nothing about today.
  if (data.workflow_runs.some((other) => other.run_number > run.run_number)) return;

  const title = `${run.name}: nightly run is failing`;
  const open = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: "open",
    per_page: 100,
  });
  const existing = open.find(
    (issue) => !issue.pull_request && issue.title === title && issue.user?.login === AUTHOR,
  );

  if (run.conclusion === "success") {
    if (!existing) return;
    const issue = { ...repo, issue_number: existing.number };
    await github.rest.issues.createComment({
      ...issue,
      body: `The nightly run passed again in ${run.html_url}. Closing.`,
    });
    await github.rest.issues.update({ ...issue, state: "closed", state_reason: "completed" });
    return;
  }

  const earlier = data.workflow_runs
    .filter((other) => other.run_number < run.run_number)
    .sort((a, b) => b.run_number - a.run_number);
  const passed = earlier.findIndex((other) => other.conclusion === "success");
  const streak = [run, ...(passed === -1 ? earlier : earlier.slice(0, passed))];
  const first = streak.at(-1);
  const since = first.created_at.slice(0, 10);
  const lastPass = earlier[passed];

  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
    ...repo,
    run_id: run.id,
    per_page: 100,
  });
  const failed = jobs.filter((job) => !PASSING.includes(job.conclusion));

  const body = [
    `The latest nightly run of **${run.name}** ended as \`${run.conclusion}\`: ${run.html_url}`,
    failed.length > 0
      ? `Failed jobs and steps:\n\n${failed.map(describeJob).join("\n")}`
      : "GitHub lists no failed job. Open the run to see why it ended.",
    streak.length === 1
      ? `It failed once, on ${since}.`
      : `It failed ${streak.length} nights in a row, since ${since}. Later nights can have another cause than the [first failure](${first.html_url}).`,
    lastPass
      ? `The [last run that passed](${lastPass.html_url}) was on ${lastPass.created_at.slice(0, 10)}. [Changes up to the first failure](${serverUrl}/${repo.owner}/${repo.repo}/compare/${lastPass.head_sha}...${first.head_sha}).`
      : "No earlier run on record passed.",
    "---",
    "Each failing night replaces this text, so keep notes in comments. The next nightly run that passes closes the issue.",
  ].join("\n\n");

  if (existing) {
    await github.rest.issues.update({ ...repo, issue_number: existing.number, body });
  } else {
    // An issue opened with this token does not start the lifecycle workflow,
    // so the triage label is set here.
    await github.rest.issues.create({ ...repo, title, body, labels: ["ci", "needs-triage"] });
  }
}
