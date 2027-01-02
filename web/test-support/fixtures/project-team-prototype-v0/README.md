# Project team

Two standalone agents for a manual trial on a project task. Install and trust
the package, attach the agents you want in project settings and select a
ready runner for each. The package declares no Flows, schedules or webhooks.

## Try a change

1. Attach [`project-team:developer`](maister-agents/developer.md). Enable the
   MAIster MCP facade and check that the project attachment has memory enabled.
   For the learning trial, use an active Agent Memory Vault with writes set
   to review. Existing attachments keep their current settings.
2. Create a task without a Flow. Give it a small behavior change and a check
   that distinguishes success from failure. On the task page, open **More**,
   select **Project developer** and choose **Run agent**. Check that the
   preview uses a worktree, the intended runner and manual delivery.
3. Inspect the diff, test evidence and any proposed lesson. Approve only a
   verified, reusable lesson. Launch a different task in the same area with
   the same developer attachment. Check which note it used and whether it ran
   the relevant regression check. Separate Runs share this attachment's vault.

## Try a review handoff

Attach [`project-team:github-feedback`](maister-agents/github-feedback.md)
and set `github_repository` to the base repository, for example `acme/store`.
Bind `github-review` to a trusted, read-only GitHub MCP scoped to that
repository. It must expose PR identity, reviews, thread status, replies and
conversation comments with pagination. The runner must support these reads
in a repository-free, read-only session. The package ships no credentials.

Launch **GitHub review reader** manually with a task such as
`Collect review feedback for PR #42 at head <full commit SHA>.`
Inspect the Run's operational result. Select the findings to address and
include their IDs, short descriptions, PR identity and reviewed SHA in the
developer's next task. For example, a request might say

> Address review thread T17 on acme/store#42 at head <full commit SHA>.
> An empty cart incorrectly qualifies for a discount. Verify both the empty
> cart and the existing eligible-cart case.

For this trial use a same-repository PR with a visible head branch. With no
agent base override, set the task's base branch to that head branch and the
target branch to the PR's base. The developer checks the exact SHA before
editing. Stop the trial at Review and inspect the diff. A fresh Run has its
own branch. This package cannot route publication back to the original PR,
post to GitHub or resume the previous Run.
