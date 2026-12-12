---
title: "Review repository protection"
description: "Check live branch and Actions rules, identify required workflows and recover a misconfigured check."
---

# Review repository protection

Use pull requests for changes to main. Read the active GitHub rules before changing protections. Source files describe which checks workflows produce. The hosted repository controls which checks must pass, who can bypass them and whether a merge queue is required.

## Required checks

Compare the live ruleset with these workflow outputs on the exact candidate commit.

- `lint / types / test`
- `Validate conventional commit title`
- `Analyze (javascript-typescript)`
- `review dependencies`
- `check / record signature`

Confirm the producing GitHub App as well as each name. Prevent duplicate contexts. CodeQL completion and a native severity rule are separate controls. Check both the workflow conclusion and the actual merge restrictions. Never dismiss findings in bulk to obtain a passing result.

## Merge queue

Check `merge_group` support before changing required workflows. Match the queued commit and producer when reviewing failures. Keep the queue requirement and [database group deferrals](./ci-performance.md#merge-queue-and-deferred-database-groups) consistent. Resolve review threads after addressing a finding, explaining a disagreement or agreeing a follow-up. Review the title, body, attribution and trailers used by the squash commit.

## Actions and security reporting

Pin external actions and reusable workflows to reviewed commit hashes. Use read-only default tokens and grant write scopes only to jobs that need them. Keep privileged title and contributor agreement workflows metadata-only. Review the settings for fork approvals and [package version PRs](./package-releases.md) when changing automation.

Verify the [security reporting route](https://github.com/OpenMapX/openmapx/security/policy) from a reporter's perspective without submitting a report. Confirm immutable release settings before relying on them. Stage every intended asset before publishing a release. Correct published artifacts in a new version.

## Emergency recovery

Administrator bypass is restricted to PRs. It is not a routine direct-push path. Use it for a concrete incident, not to avoid a slow check or ordinary review work.

1. Keep the repair in a PR. Record the incident, why normal checks cannot safely complete, checks performed and expected effect.
2. Obtain explicit incident-specific maintainer authorization before an agent uses bypass. General implementation authorization does not grant it.
3. Use only the necessary PR bypass. Do not remove required checks, widen bypass actors or force-push `main` as an improvised workaround.
4. Verify the resulting source and post-merge validation, then record the outcome and agreed follow-up in the PR.

For a misconfigured required context, first compare real names/producers and the ruleset. Correct only the evidenced error, preserve before/after state and read back the result. Do not create an unprotected interval to make progress.

## Readback and maintenance

These commands read the current repository settings without changing them:

```bash
gh api repos/OpenMapX/openmapx/rulesets
gh api repos/OpenMapX/openmapx/rules/branches/main
gh api repos/OpenMapX/openmapx/actions/permissions
gh api repos/OpenMapX/openmapx/actions/permissions/workflow
gh api repos/OpenMapX/openmapx/actions/permissions/fork-pr-contributor-approval
gh api repos/OpenMapX/openmapx/private-vulnerability-reporting
gh api repos/OpenMapX/openmapx/immutable-releases
gh api repos/OpenMapX/openmapx --jq '{allow_merge_commit, allow_rebase_merge, allow_squash_merge, squash_merge_commit_title, squash_merge_commit_message}'
```

Read back API state after every change. Check required contexts on real PRs and the public reporting entry without submitting anything. Settings readback alone does not prove every fork, bot or generated-release workflow works; record those acceptance limits in execution receipts.

Recheck settings when workflow producers, permissions or release automation change.
