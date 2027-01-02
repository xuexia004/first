"""Search public issues with one GitHub request. Fetch evidence only on demand."""

import re
import shlex
import time
from datetime import datetime, timezone
from functools import lru_cache
from urllib.parse import urlencode

from server import GitHub, ScanError, read_evidence, valid_repo

LIMIT = 12
API_PREFIX = "https://api.github.com/repos/"
CONFLICTS = {
    "is:closed", "state:closed", "is:pr", "type:pr", "is:pull-request",
    "is:private", "visibility:private", "is:merged", "is:unmerged",
    "-is:open", "-state:open", "-is:issue", "-type:issue", "-is:public",
}


def _query(text):
    if not isinstance(text, str) or not text.strip() or len(text) > 256 or not text.isprintable():
        raise ScanError(400, "请输入 1 至 256 个字符的搜索条件。")
    # shlex removes quotes. Shield standalone phrases before tokenization,
    # preserving quoted qualifier values (language:"C++") and escaped quotes.
    def literal(match):
        chunk = match[0]
        if chunk.startswith('"') and (not match.start() or text[match.start() - 1] in " ("):
            return '""' if chunk == '""' else '"literal"'
        return chunk

    inspection = re.sub(r'\\.|"(?:[^"\\]|\\.)*"', literal, text)
    lexer = shlex.shlex(inspection, posix=True)
    lexer.whitespace_split = True
    lexer.commenters = ""
    lexer.quotes = '"'
    try:
        tokens = list(lexer)
    except ValueError as exc:
        raise ScanError(400, "请检查搜索条件中的双引号和转义符。") from exc
    words = {token.strip("()").lower() for token in tokens}
    if words & CONFLICTS or not any(words):
        raise ScanError(400, "仅支持搜索公开仓库中开放的 Issue。")
    languages = []
    for token in tokens:
        key, qualifier, value = token.strip("()").partition(":")
        if not qualifier:
            continue
        if key.lower().lstrip("-") == "repo" and not valid_repo(value):
            raise ScanError(400, "请按 repo:owner/repo 格式限定仓库。")
        if key.lower() == "language":
            languages.append(value)
    # GitHub's search rows omit the repository language. Never guess between alternatives.
    language = languages[0] if len(languages) == 1 and "or" not in words and "," not in languages[0] else ""
    required = [part for part in ("is:issue", "is:open") if part not in words]
    return " ".join([*required, text.strip()]), language


def _issue(row, language):
    """Validate GitHub's identifiers and build the link locally before it reaches the UI."""
    repository_url = row["repository_url"]
    repo = repository_url.removeprefix(API_PREFIX)
    number = row["number"]
    if (not repository_url.startswith(API_PREFIX) or not valid_repo(repo)
            or type(number) is not int or number <= 0):
        raise ValueError
    url = f"https://github.com/{repo}/issues/{number}"
    if row["html_url"] != url or "pull_request" in row or row["state"] != "open":
        raise ValueError
    labels = [label["name"] for label in row["labels"]]
    owners = [user["login"] for user in row["assignees"]]
    body = "" if row.get("body") is None else row["body"]
    if (not all(isinstance(s, str) for s in (row["title"], body, row["updated_at"], language, *labels, *owners))
            or type(row["comments"]) is not int or row["comments"] < 0):
        raise ValueError
    return {
        "repo": repo, "number": number, "url": url, "title": row["title"], "body": body,
        "labels": labels, "assignees": owners, "updatedAt": row["updated_at"], "language": language,
        "comments": row["comments"], "prs": None, "discussion": None,
    }


def search(query):
    expression, language = _query(query)
    result = _search(expression, language, int(time.monotonic() // 60))
    return {"query": query.strip(), **result}


@lru_cache(maxsize=12)
def _search(expression, language, minute):
    # Search has its own small quota. Reuse identical requests in the same minute.
    params = urlencode({"q": expression, "per_page": LIMIT})
    data, _ = GitHub().get("/search/issues?" + params)
    if (not isinstance(data, dict) or not isinstance(data.get("items"), list)
            or type(data.get("total_count")) is not int or data["total_count"] < 0):
        raise ScanError(502, "GitHub 返回的搜索结果不完整，请稍后重试。")
    incomplete = data.get("incomplete_results") is not False
    issues = []
    seen = set()
    for row in data["items"][:LIMIT]:
        try:
            issue = _issue(row, language)
        except (KeyError, TypeError, AttributeError, ValueError):
            incomplete = True
            continue
        if issue["url"] not in seen:
            seen.add(issue["url"])
            issues.append({**issue, "pending": True})
    return {
        "issues": issues, "total": data["total_count"], "incomplete": incomplete,
        "scannedAt": datetime.now(timezone.utc).isoformat(),
    }


def evidence(repo, number):
    """Recheck that the selected issue is open before checking its timeline and open PRs."""
    if not valid_repo(repo) or not re.fullmatch(r"[1-9][0-9]{0,9}", str(number)):
        raise ScanError(400, "请提供有效的公开仓库名和 Issue 编号。")
    client = GitHub()
    client.retry_transport = True
    try:
        meta, _ = client.get(f"/repos/{repo}")
        if (meta["private"] is not False or not valid_repo(meta["full_name"])
                or meta["full_name"].lower() != repo.lower()):
            raise ScanError(404, "无法核实公开仓库，请重新搜索。")
        canonical = meta["full_name"]
        row, _ = client.get(f"/repos/{canonical}/issues/{number}")
        if row["state"] != "open" or "pull_request" in row:
            raise ScanError(409, "这条记录已关闭或属于 PR，请重新搜索开放的 Issue。")
        issue = _issue(row, meta.get("language") or "")
        if issue["repo"] != canonical or issue["number"] != int(number):
            raise ScanError(409, "Issue 信息发生变化，请重新搜索。")
    except (KeyError, TypeError, AttributeError, ValueError) as exc:
        raise ScanError(502, "GitHub 返回的 Issue 信息不完整，请稍后重试。") from exc
    read_evidence(client, issue)
    return issue


def related_prs(repo, number):
    """Include closed work. A number match is a lead, never proof of an attempted fix."""
    if not valid_repo(repo) or not re.fullmatch(r"[1-9][0-9]{0,9}", str(number)):
        raise ScanError(400, "请提供有效仓库名和 Issue 编号。")
    return _related(repo.lower(), int(number), int(time.monotonic() // 300))


@lru_cache(maxsize=64)
def _related(repo, number, window):
    params = urlencode({"q": f"repo:{repo} is:pr is:public {number} in:title,body,comments",
                        "per_page": 12, "sort": "updated"})
    data, more = GitHub().get("/search/issues?" + params)
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        raise ScanError(502, "无法核实历史 PR。")
    incomplete = more or data.get("incomplete_results") is not False or len(data["items"]) > 12
    seen = set()
    items = []
    for row in data["items"][:12]:
        try:
            n, state, title, pr = row["number"], row["state"], row["title"], row["pull_request"]
            url = f"https://github.com/{repo}/pull/{n}"
            if (type(n) is not int or n < 1 or n == number or n in seen or state not in ("open", "closed")
                    or not isinstance(title, str) or not title.strip() or not isinstance(pr, dict)
                    or row["html_url"].lower() != url or row["repository_url"].lower() != API_PREFIX + repo):
                raise ValueError
            merged = pr.get("merged_at")
            if merged is not None:
                if state != "closed" or not isinstance(merged, str) or not datetime.fromisoformat(merged).tzinfo:
                    raise ValueError
            seen.add(n)
            items.append({"number": n, "state": "merged" if merged else state,
                          "title": title[:200], "url": url})
        except (KeyError, AttributeError, TypeError, ValueError):
            incomplete = True
    return {"items": items, "incomplete": bool(incomplete)}
