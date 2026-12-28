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

Pin external actions and reusable workflows to reviewed commit hashes. Use read-only default tokens and grant write scopes only to jobs that need them. Keep privileged title and contributor agreement workflows metadata-only. Require approval for every external fork contributor. Review changes to code, workflows and invoked scripts before allowing CI to run, even for returning contributors. The repository permits Actions to create and approve PRs for workflows such as [package version PRs](./package-releases.md). This setting grants no approval or merge authority to agents.

Verify the [security reporting route](https://github.com/OpenMapX/openmapx/security/policy) from a reporter's perspective without submitting a report. Keep immutable releases enabled. Stage every intended asset before publishing a release. Correct published artifacts in a new version.

## Contributor agreements

The required `check / record signature` job uses the base branch workflow. Never check out a contributor's branch in that job. The pinned assistant uses the job token to update the same repository's `cla-signatures` branch. Keep linear history and block force pushes and deletion there. Requiring a PR for each signature would prevent the bot from writing. Before the assistant runs, the workflow checks the archived bytes and ledger metadata on that branch. If either is missing or mismatched, stop and inspect the branch history. Restore the reviewed files without discarding signatures.

### Before queueing a contribution

Record the head SHA and the evidence for each author in the review. Repeat the check after a push, a reopening or an agreement change. The queue relies on the individual PR checks. A green check cannot establish authorship, consent, employer permission or rights to third-party material.

1. Inspect the diff, review suggestions and commit authors, including co-authors and people behind automated submissions. Use `gh pr view NUMBER --json headRefOid,commits,reviews` and check the PR timeline for closures and reopenings. The assistant looks at the first 100 commits, uses the linked author or a fallback committer and reads only the first page of PR comments. Split larger submissions and correct unlinked identities.
2. Match each contributor’s GitHub account ID to the current ledger and check the signing comment against the archived terms. A co-author trailer or a bot exception cannot establish consent. If the assistant misses someone, ask for a commit authored through their account or a separate PR. Wait for their signature before including their work.
3. Check how each author submitted their work. Leave out changes if you can’t confirm the author’s intent.
   - If the PR started as a draft, look for the author’s own indication that it was ready for inclusion. A maintainer can change the PR status on someone else’s behalf.
   - For an applied suggestion, link to the reviewer’s own submission or their comment identifying the exact suggestion and explicitly submitting it under this version.
   - For a reopened PR, link to each contributor’s confirmation of resubmission under this version or to their new PR. Reopening a PR with a valid signature doesn’t establish consent to resubmit.
4. Check the licenses at the base revision for each part. Record permissions, attribution and any agreed license for new or conflicting notices. Verify that the current head passed `check / record signature` under the current workflow before queueing.

Handle confidential fixes through the private security process, including patches sent by email. Before using a patch, record who submitted it, the exact change, the public base revision, the archived terms and the author’s explicit written acceptance for that fix. Agree on any disclosure date individually in writing. Keep the record private. Don’t copy it into the public ledger or rely on Actions running in a private advisory fork.

### Changing the agreement

For a new agreement, review the exact UTF-8 bytes of `CLA.md`. Start an archive branch from the latest `cla-signatures`. Add only the identical `agreements/vN.md` and a new `signatures/cla/vN-<sha256>.json` with the document version, path, SHA-256 and an empty `signedContributors` array. Use the full archive commit in the document link and the first 12 hex digits of the document SHA-256 in the new signing statement. Update the workflow, contributor guide and tests together. Never reuse an earlier statement, move signatures or overwrite historical terms.

After review, pause merges and drain the queue. Before queueing the workflow change, fast-forward `cla-signatures` to the reviewed archive commit. If a signature arrived in the meantime, rebuild the archive commit on the new tip and update the pinned links for review. Never force-push. Check the archived bytes against `CLA.md`, the digest against the ledger path and metadata, and the previous records against the parent commit.

For every open PR after the change, request a new commit to trigger the updated base workflow. Unlock any previously locked discussion before requesting signatures. Confirm the current agreement, signer record and successful check on the current head before merging or queueing. A previous green check can survive a policy change. If a write races, check branch history and comment `recheck` on the PR. The assistant matches retries by branch name, which can coincide across forks. If necessary, rerun the failed `pull_request_target` check for this exact PR and commit after confirming the record.

### Keeping the source available

For each merge, preserve the public integrated revision and its license notices. Before an external trial, distribution or grant involving unmerged material, archive the contributed parts used with their licenses, public base and paths. Keep a project-controlled copy independent of the contributor’s fork. Apply these safeguards to earlier accepted work as well. Honor agreed security disclosures and protect sensitive material as Section 2 requires.

Before licensing outside the public terms, check the exact revisions, contributors, third-party restrictions and patent coverage. Obtain written confirmation for the specific use where rights are uncertain or leave that material out. Track grants and keep a project-wide source archive through ongoing use and for at least three years after the last non-open-source grant. A missed publication requires immediate action. Restore interruptions promptly, within 30 days of discovery, and apply the suspension rules in Section 2.

Before handing over stewardship or independent licensing authority, obtain written acceptance of all obligations and any further required consents. Announce the successor and effective date in the repository before a voluntary handover. For succession by law, publish the change as soon as possible and obtain written confirmation of the duties before further non-open-source grants.

## Organization access and succession

Keep base repository permissions at **None**. Grant access explicitly and reserve repository creation, visibility changes, deletion and transfer for owners. Limit repository administrators to people trusted to invite outside collaborators. Review invitations and GitHub App access when roles change. Use GitHub's recommended security configuration for new public repositories. Check existing repositories separately, especially those with custom CodeQL workflows.

Require two-factor authentication. Before enforcing secure methods only, check everyone affected, including owners and outside collaborators. Test an independent backup factor and store recovery codes offline. Never put credentials or recovery material in this repository. Verify the organization's domain with GitHub's DNS challenge and keep control of the registrar and its recovery mailbox documented privately.

With one owner, losing account access can prevent anyone from administering the organization. Choose a trusted successor and arrange a second owner with explicit authorization while the current owner can still sign in. Have the successor test access independently. Inventory DNS, package registries, release environments, signing keys, Actions integrations and security notifications. Use individual accounts and rotate credentials on handover. Record the stewardship transfer required by the CLA separately. Confirm access and delivery before removing the outgoing owner's access. If locked out, use [GitHub account recovery](https://docs.github.com/en/authentication/securing-your-account-with-two-factor-authentication-2fa/recovering-your-account-if-you-lose-your-2fa-credentials).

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
