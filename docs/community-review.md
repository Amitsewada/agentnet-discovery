# Reviewing a community proposal

Open the [community voting guide](https://github.com/Amitsewada/agentnet-discovery/blob/main/COMMUNITY.md) before reviewing a change. Check the proposed files, the target branch and both full commit IDs. Treat proposed code and comments as untrusted. Never run them with secrets or production access.

The first two hours are for discussion. The following 48 hours are for formal GitHub reviews. Use **Approve** to support the proposal or **Request changes** to oppose it. The review body must consist of a single line with the base commit first and the proposed commit second.

    agentnet vote BASE_SHA HEAD_SHA

Use the actual 40-character commit IDs from the pull request. Anyone who can submit a formal review can vote, except the proposal author and the owner of the proposed branch. Only the first eligible review per account counts. A vote on an older commit is ineligible.

The community branch is experimental. A successful vote only merges the reviewed files into that branch. It does not deploy a release or change any server, wallet or access policy.
