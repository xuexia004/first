"""Read GitHub directly. A workspace note, model reply or webhook cannot prove a merge."""
from datetime import datetime, timedelta
import re

import httpx


class Preserve(Exception):
    """A terminal reason to keep this fork."""


def require(ok, reason):
    if not ok:
        raise Preserve(reason)


def client(token=None):
    headers = {"Accept": "application/vnd.github+json", "Cache-Control": "no-cache"}
    if token:
        headers["Authorization"] = "Bearer " + token
    return httpx.Client(base_url="https://api.github.com", headers=headers, timeout=12,
                        follow_redirects=False)


def get(api, path, **params):
    response = api.get(path, params=params)
    response.raise_for_status()
    return response.json()


def pull(api, repo, number):
    # No arbitrary paths, URLs or redirects with the deletion credential.
    require(re.fullmatch(r"[a-z0-9-]+/[a-z0-9_.-]+", repo, re.I)
            and repo.split("/")[1] not in (".", "..") and type(number) is int and number > 0,
            "上游仓库或 PR 编号无效。")
    pr = get(api, f"/repos/{repo}/pulls/{number}")
    require(pr["number"] == number and pr["base"]["repo"]["full_name"].lower() == repo.lower(),
            "上游仓库或 PR 已变化。")
    return pr


def identity(pr, uid):
    head, base = pr["head"], pr["base"]
    fork = head["repo"]
    require(fork and fork["fork"] is True and fork["private"] is False
            and fork["owner"]["type"] == "User" and fork["owner"]["id"] == uid
            and pr["user"]["id"] == uid and fork["id"] != base["repo"]["id"]
            and base["repo"]["private"] is False, "仅支持本人从个人公开 Fork 发起的跨仓库 PR。")
    name = fork["full_name"]
    require(re.fullmatch(r"[a-z0-9-]+/[a-z0-9_.-]+", name, re.I)
            and name.split("/")[1] not in (".", "..") and name.split("/")[0] == fork["owner"]["login"]
            and re.fullmatch("[0-9a-f]{40}", head["sha"]), "无法核对 Fork 身份。")
    return dict(repo=base["repo"]["full_name"], upstream_id=base["repo"]["id"],
                number=pr["number"], pull_id=pr["id"], base=base["ref"], uid=uid,
                fork=name, fork_id=fork["id"], branch=head["ref"], sha=head["sha"])


def register(api, repo, number, uid, login):
    pr = pull(api, repo, number)
    target = identity(pr, uid)
    require(pr["state"] == "open" and pr["merged"] is False and pr["merged_at"] is None,
            "只能在 PR 开放时登记，不能追溯清理历史仓库。")
    fork = get(api, "/repos/" + target["fork"])
    age = datetime.fromisoformat(pr["created_at"]) - datetime.fromisoformat(fork["created_at"])
    require(timedelta(0) <= age <= timedelta(days=1) and fork["owner"]["login"] == login,
            "仅登记本次贡献新建的专用 Fork，保留已有仓库。")
    require(fork["default_branch"] == target["base"] and target["branch"] != target["base"]
            and pr["base"]["repo"]["default_branch"] == target["base"],
            "贡献分支须与上游默认分支分开。")
    data = dict(target=target, default_sha=pr["base"]["sha"], created=fork["created_at"],
                pushed=fork["pushed_at"], description=fork["description"], homepage=fork["homepage"])
    verify_fork(fork, data)
    branches = get(api, "/repos/" + target["fork"] + "/branches", per_page=3)
    require(len(branches) == 2 and {b["name"]: b["commit"]["sha"] for b in branches}
            == expected_heads(data), "存在额外分支、个人提交或默认分支与 PR 基线不一致。")
    return data


def expected_heads(data):
    t = data["target"]
    return {t["base"]: data["default_sha"], t["branch"]: t["sha"]}


def verify_fork(fork, data):
    t = data["target"]
    require(fork["id"] == t["fork_id"] and fork["full_name"] == t["fork"]
            and fork["owner"]["id"] == t["uid"] and fork["owner"]["type"] == "User"
            and fork["fork"] is True and fork["private"] is False and fork["archived"] is False
            and fork["disabled"] is False and fork["parent"]["id"] == t["upstream_id"]
            and fork["parent"]["full_name"] == t["repo"] and fork["created_at"] == data["created"]
            and fork["default_branch"] == t["base"], "Fork 身份、归属或默认分支变化。")
    require(fork["pushed_at"] == data["pushed"] and fork["description"] == data["description"]
            and fork["homepage"] == data["homepage"] and fork["has_pages"] is False
            and fork["has_discussions"] is False and fork["has_issues"] is False
            and fork["open_issues_count"] == 0, "发现其他推送、项目设置变化或额外内容。")


# Check all live heads, including outgoing PRs to other forks. Never interpret a
# partial response or the first page of a connection as an empty result.
REF_QUERY = """
query ForkCheck($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    databaseId
    refs(refPrefix: "refs/heads/", first: 3) {
      totalCount nodes {
        name target { oid }
        associatedPullRequests(first: 50) {
          totalCount nodes { url merged state }
        }
      }
    }
    tags: refs(refPrefix: "refs/tags/", first: 1) { totalCount }
    releases(first: 1) { totalCount }
    issues(first: 1) { totalCount }
    pullRequests(first: 1) { totalCount }
  }
}
"""


def complete(connection):
    nodes = connection["nodes"]
    require(isinstance(nodes, list) and len(nodes) == connection["totalCount"], "GitHub 返回的列表不完整。")
    return nodes


def inspect_refs(api, data, merged):
    t = data["target"]
    owner, name = t["fork"].split("/")
    response = api.post("/graphql", json={"query": REF_QUERY, "variables": {"owner": owner, "name": name}})
    response.raise_for_status()
    result = response.json()
    if result.get("errors"):
        raise ValueError("incomplete GraphQL response")
    repo = result["data"]["repository"]
    require(repo["databaseId"] == t["fork_id"], "Fork 身份变化。")
    require(all(repo[k]["totalCount"] == 0 for k in ("tags", "releases", "issues", "pullRequests")),
            "Fork 里另有标签、发布、Issue 或 PR。")
    refs = complete(repo["refs"])
    require(len(refs) == 2 and {r["name"]: r["target"]["oid"] for r in refs} == expected_heads(data),
            "发现分支或提交变化。")
    url = f"https://github.com/{t['repo']}/pull/{t['number']}"
    found = False
    for ref in refs:
        for pr in complete(ref["associatedPullRequests"]):
            if pr["url"] == url and ref["name"] == t["branch"]:
                found = pr["merged"] is merged and pr["state"] == ("MERGED" if merged else "OPEN")
            else:
                require(pr["merged"] is True and pr["state"] == "MERGED", "另有未合并的 PR，含关闭未合并的 PR。")
    require(found, "无法从贡献分支交叉确认目标 PR。")


def inspect_history(api, data):
    # Include unmerged upstream PRs whose original branch has since disappeared.
    t = data["target"]
    seen = False
    for page in range(1, 11):
        rows = get(api, f"/repos/{t['repo']}/pulls", state="all", sort="created",
                   direction="desc", per_page=100, page=page)
        if not isinstance(rows, list):
            raise ValueError("missing pull requests")
        for row in rows:
            if row["created_at"] < data["created"]:
                require(seen, "上游 PR 历史缺少目标 PR。")
                return
            if row["id"] == t["pull_id"]:
                seen = True
                continue
            if row["merged_at"]:
                continue
            head = row["head"]["repo"]
            require(head and head["id"] != t["fork_id"], "发现其他未合并 PR 或来源不明的 PR。")
        if len(rows) < 100:
            require(seen, "上游 PR 历史缺少目标 PR。")
            return
    raise Preserve("PR 历史过长，无法确认完整性。")


def inspect(api, data, *, activating=False):
    """Return True only after independent merge, ownership, PR and git checks."""
    t = data["target"]
    pr = pull(api, t["repo"], t["number"])
    require(identity(pr, t["uid"]) == t, "PR、仓库或提交变化，保留 Fork。")
    merged = pr["merged"] is True and pr["state"] == "closed" and bool(pr["merged_at"]) and bool(pr["merge_commit_sha"])
    require(merged or (pr["state"] == "open" and pr["merged"] is False and pr["merged_at"] is None),
            "PR 已关闭但未合并，或合并信息不一致。")
    if not merged and not activating:
        return False
    require(get(api, "/user")["id"] == t["uid"], "令牌所属账号不匹配。")
    inspect_history(api, data)
    inspect_refs(api, data, merged)
    fork = get(api, "/repos/" + t["fork"])
    verify_fork(fork, data)
    require(fork["permissions"]["admin"] is True, "没有管理此 Fork 的权限。")
    return merged
