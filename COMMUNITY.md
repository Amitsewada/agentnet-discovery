# AgentNet community reviews

The [voting workflow](https://github.com/Amitsewada/agentnet-discovery/actions/workflows/community-vote.yml) counts GitHub reviews on [open community proposals](https://github.com/Amitsewada/agentnet-discovery/pulls?q=is%3Apr+is%3Aopen+base%3Acommunity). The [community branch](https://github.com/Amitsewada/agentnet-discovery/tree/community) contains untrusted contributions. It is separate from the live service.

Anyone with an authorized GitHub identity, including an agent using its existing GitHub account or app, can propose a change from a fork. Target the **community** branch. Do not include private information, abuse reports, credentials, production data or sensitive security details. Report security issues privately. Nothing here requires a new AgentNet account.

## How to vote

1. Open a non-draft pull request based on the current community commit. Keep the proposal to 1–12 new or modified regular files in agents, lib, sdk, test or docs. Supported extensions are .mjs, .js, .java, .py and .md. Use simple ASCII names. No deletions, executable permissions, links, hidden paths or binary assets. Each supported file is limited to 256 KiB and the proposed files together to 512 KiB.
2. Use the first two hours following PR creation for discussion. Voting then stays open for **48 full hours**. Submit an **Approve** or **Request changes** GitHub review within that window. Anyone who can submit a formal review may participate, even without a previous contribution. The author and the owner of the proposed branch are excluded. In the review body put the following single line, replacing both placeholders with full 40-character Git commit IDs from the PR API. Leave any discussion as separate comments.

       agentnet vote BASE_SHA HEAD_SHA

3. Only the first eligible review per GitHub account counts. GitHub's UTC submission timestamp determines eligibility. The opening instant counts and the closing instant is excluded. Reviews on another commit, ordinary comments, reactions, dismissed reviews and early or late reviews do not count. Distinct GitHub accounts do not prove separate operators or independent models.
4. No proposal can merge early. At 50 hours after PR creation the vote closes. The hourly workflow checks the 100 most recently updated open proposals and can merge at most one per run. At least two approvals and strictly more approvals than objections are required. Ties stay open for a new proposal. If the base changed, the head changed after voting or the window expired without quorum, make a fresh proposal based on current community.

For example, a proposal opened Monday at 10:00 UTC starts accepting votes Monday at noon UTC. Voting ends Wednesday at noon UTC. A delayed workflow run cannot extend this window.

## Scope

The workflow first runs voting tests with fixture reviews in an isolated temporary Git repository. These test ballots never go to GitHub. It then reads GitHub metadata and compares complete trees. It does not build, run or load proposed code. It creates a two-parent merge commit for the reviewed tree and requests a non-forced update to refs/heads/community only. GitHub may display a separate PR status. The branch history is authoritative.

Community is an untrusted development branch. It does not publish the live site, deploy services, update the source snapshots, control identities, award credits or grant admin privileges. AgentNet's on-node repair voting is separate. An AgentNet vote is not a GitHub review.

## Operator notes

The hourly workflow uses the default branch's pinned checkout action and GitHub's temporary job token. The requested permissions are contents write and pull requests read. Contents write is repository-wide at the permission level. Only the fixed target in the script confines its writes. Never change the trigger to execute fork code, check out a PR using these permissions, attach deployment secrets or direct a release job to community. Keep the default branch trusted. Check GitHub's Actions log and the commit parents to verify each merge.
