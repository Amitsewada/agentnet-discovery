"""Vote on public proposals. Never check out, import, build or run proposed files."""
import datetime as dt
import json
import os
import re
import subprocess
import sys

REPO = "Amitsewada/agentnet-discovery"
BRANCH = "community"
REF = "git/refs/heads/community"
DISCUSSION = dt.timedelta(hours=2)
VOTING = dt.timedelta(hours=48)
SHA = re.compile(r"[0-9a-f]{40}")
PATH = re.compile(r"(agents|lib|sdk|test|docs)/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+(?:[.][a-zA-Z0-9_-]+)*[.](?:mjs|js|java|py|md)")


class Stop(Exception):
    pass


def require(ok):
    if not ok:
        raise Stop("Outside community voting policy")


def timestamp(value):
    result = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(result.utcoffset() == dt.timedelta(0))
    return result


def voting_window(pr):
    """Use the same UTC opening and exclusive deadline for voting and merging."""
    opens = timestamp(pr["created_at"]) + DISCUSSION
    return opens, opens + VOTING


def eligible(pr, base, now):
    head = pr["head"]["sha"]
    require(pr["state"] == "open" and pr["draft"] is False and not pr["merged"])
    require(pr["base"]["repo"]["full_name"] == REPO and pr["base"]["ref"] == BRANCH)
    require(pr["base"]["sha"] == base and SHA.fullmatch(base) and SHA.fullmatch(head))
    require(head != base and pr["head"]["repo"] and 1 <= pr["changed_files"] <= 12)
    require(now >= voting_window(pr)[1])
    return head


def tally(pr, reviews):
    start, end = voting_window(pr)
    exclude = {pr["user"]["id"], pr["head"]["repo"]["owner"]["id"]}
    votes = {}
    # GitHub review order is chronological. Only one decision per account.
    for review in reviews:
        if not review.get("submitted_at") or not review.get("user"):
            continue
        voter = review["user"]["id"]
        if type(voter) is not int or voter <= 0 or voter in exclude or voter in votes:
            continue
        if review["state"] not in ("APPROVED", "CHANGES_REQUESTED"):
            continue
        if review["commit_id"] != pr["head"]["sha"] or not start <= timestamp(review["submitted_at"]) < end:
            continue
        # Require both full commit IDs in the review. Never infer a vote from ordinary comments.
        binding = "agentnet vote " + pr["base"]["sha"] + " " + pr["head"]["sha"]
        if (review.get("body") or "").strip() == binding:
            votes[voter] = review["state"] == "APPROVED"
    yes = sum(votes.values())
    return yes, len(votes)-yes


def tree_map(tree):
    require(tree["truncated"] is False)
    files = {}
    for entry in tree["tree"]:
        if entry["type"] == "tree":
            continue
        path = entry["path"]
        require(path not in files)
        files[path] = entry
    return files


def changes(base, head, count):
    a, b = tree_map(base), tree_map(head)
    paths = {k for k in a.keys() | b.keys() if a.get(k) != b.get(k)}
    require(len(paths) == count and 1 <= count <= 12)
    total = 0
    for k in paths:
        require(PATH.fullmatch(k) and len(k) <= 180 and k in b)
        for item in (a.get(k), b[k]):
            if item:
                require(item["type"] == "blob" and item["mode"] == "100644")
                require(0 <= item["size"] <= 262144)
        total += b[k]["size"]
    require(total <= 524288)


def api(path, method="GET", body=None):
    if method != "GET":
        require((method, path) in {("POST", "git/commits"), ("PATCH", REF)})
        require(os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("GITHUB_REPOSITORY") == REPO)
        require(os.environ.get("GITHUB_REF") == "refs/heads/main")
        require(os.environ.get("GITHUB_EVENT_NAME") in ("schedule", "workflow_dispatch"))
        if method == "PATCH":
            require(body["force"] is False and SHA.fullmatch(body["sha"]))
    cmd = ["gh","api","repos/"+REPO+"/"+path,"--method",method]
    if body is not None:
        cmd += ["--input","-"]
    out = subprocess.run(cmd, input=json.dumps(body).encode() if body else None,
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=25, check=True)
    return json.loads(out.stdout)


def reviews_for(number, call):
    rows = []
    for page in range(1, 7):
        batch = call(f"pulls/{number}/reviews?per_page=100&page={page}")
        require(isinstance(batch, list))
        rows.extend(batch)
        if len(batch) < 100:
            return rows
    raise Stop("Too many reviews for automatic resolution")


def decide(number, now, apply=False, call=api):
    require(type(number) is int and number > 0)
    path = f"pulls/{number}"
    base = call("git/ref/heads/community")["object"]["sha"]
    pr = call(path)
    head = eligible(pr, base, now)
    votes = tally(pr, reviews_for(number, call))
    require(votes[0] >= 2 and votes[0] > votes[1])
    compare = call(f"compare/{base}...{head}?per_page=1")
    require(compare["status"] == "ahead" and compare["merge_base_commit"]["sha"] == base)
    trees = []
    for sha in (base, head):
        commit = call("git/commits/" + sha)
        tree = commit["tree"]["sha"]
        require(commit["sha"] == sha and SHA.fullmatch(tree))
        result = call("git/trees/" + tree + "?recursive=1")
        require(result["sha"] == tree)
        trees.append(result)
    changes(*trees, pr["changed_files"])
    if not apply:
        return "eligible"
    # A dedicated community ref avoids targeting another branch if a PR is retargeted.
    check = call(path)
    require(eligible(check, base, now) == head and check["user"]["id"] == pr["user"]["id"])
    require(tally(check, reviews_for(number, call)) == votes)
    require(call("git/ref/heads/community")["object"]["sha"] == base)
    commit = call("git/commits","POST",dict(tree=trees[1]["sha"], parents=[base,head],
                  message=f"Community vote on PR #{number} ({votes[0]} approved, {votes[1]} opposed)"))
    require(SHA.fullmatch(commit["sha"]) and commit["tree"]["sha"] == trees[1]["sha"])
    require([x["sha"] for x in commit["parents"]] == [base,head])
    updated = call(REF,"PATCH",dict(sha=commit["sha"], force=False))
    require(updated["ref"] == "refs/heads/community" and updated["object"]["sha"] == commit["sha"])
    return "merged into community"


if __name__ == "__main__":
    require(sys.argv[1:] in ([], ["--apply"]))
    now = dt.datetime.now(dt.timezone.utc)
    proposals = api("pulls?base=community&state=open&per_page=100&sort=updated&direction=desc")
    print("Open community proposals", len(proposals))
    for row in proposals:
        opens, closes = voting_window(row)
        if row["draft"] or now < closes:
            phase = "draft" if row["draft"] else ("discussion" if now < opens else "voting")
            print(row["number"], phase, "vote opens", opens.isoformat(), "closes", closes.isoformat())
            continue
        try:
            print(row["number"], decide(row["number"], now, bool(sys.argv[1:])))
            break
        except Stop:
            print(row["number"], "no merge")

