"""Public GitHub discovery plus read-only repository and Issue history snapshots."""

from collections import Counter
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import lru_cache
from itertools import zip_longest
import re
import threading
import time
from urllib.parse import urlencode

from github_search import _issue
from server import GitHub, REPOSITORY, ScanError, cached_error, valid_repo

# Match the language controls in src/search.ts. A filter can never introduce
# another search qualifier or change the public/open constraints.
_LANGUAGES = {v.lower(): v for v in (
    "Python", "TypeScript", "JavaScript", "Rust", "Go", "Java", "C++", "C", "C#",
    "Kotlin", "Swift", "PHP", "Ruby", "Dart", "Scala", "Shell", "HTML", "CSS",
    "Vue", "Lua", "Elixir",
)}
_ROTATE = ("Rust", "Go", "JavaScript", "Java", "C++", "Kotlin", "Ruby", "Swift")
# Only the fixed, anonymous GitHub queries below may share these snapshots.
# One pending job per supported language; returning early never spawns a new pool.
_POOL = ThreadPoolExecutor(max_workers=3, thread_name_prefix="discover")
_LOCK = threading.Lock()
_REPOSITORY_LOCKS = tuple(threading.Lock() for _ in range(64))
_FRESH = 300
_STALE = 3600
_REFRESH_GAP = 30
_FIRST_BATCH_GRACE = 0.15
_WAIT_LIMIT = 9
_INVALID = (KeyError, TypeError, AttributeError, ValueError)
_RELATED = re.compile(rf"https://github\.com/{REPOSITORY.pattern}/(issues|pull)/([1-9][0-9]*)")
_PAGE_SIZE = 50
_PAGE_LIMIT = 1000


def _now():
    return datetime.now(timezone.utc).isoformat()


def _text(value):
    if not isinstance(value, str):
        raise ValueError
    return value


def _count(value):
    if type(value) is not int or value < 0:
        raise ValueError
    return value


def _load_stream(language):
    expression = (
        f'is:issue is:open is:public archived:false no:assignee language:{language} '
        'label:"good first issue","help wanted","documentation"'
    )
    query = urlencode({"q": expression, "sort": "updated", "order": "desc", "per_page": 30})
    data, _ = GitHub().get("/search/issues?" + query)
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        raise ScanError(502, "GitHub 未返回有效的推荐列表。")
    partial = data.get("incomplete_results") is not False
    items = []
    for row in data["items"][:30]:
        try:
            # Match manual search validation. PRs and timeline coverage remain
            # unknown until /api/evidence checks the selected candidate.
            issue = _issue(row, language)
            if (row.get("repository") or {}).get("private"):
                partial = True
                continue
            if issue["assignees"]:
                continue
            if len(issue["body"]) > 2000:
                issue["body"] = issue["body"][:2000] + "…"
            items.append({**issue, "pending": True})
        except _INVALID:
            partial = True
    if not items and (data["items"] or partial):
        raise ScanError(502, "GitHub 未返回可用的公开 Issue。")
    return items, partial, _now()


@dataclass
class _Snapshot:
    data: tuple[list, bool, str] | None = None
    loaded: float = 0
    pending: Future | None = None
    retry: float = 0
    error: tuple[int, str, int] | None = None


@lru_cache(maxsize=len(_LANGUAGES))
def _stream(language):
    return _Snapshot()


def _refresh(language, entry):
    # Never hold the cache lock across network I/O. A failed fetch leaves the
    # previous snapshot and its original fetchedAt intact.
    result = None
    error = (502, "GitHub 未返回有效的推荐列表。", 0)
    try:
        result = _load_stream(language)
    except ScanError as exc:
        error = exc.status, str(exc), exc.retry_after
    finally:
        with _LOCK:
            entry.pending = None
            if result is not None:
                entry.data = result
                entry.loaded = time.monotonic()
                entry.error = None
                entry.retry = 0
            else:
                entry.error = error
                # Do not hammer rate-limited GitHub on every partial-result poll.
                entry.retry = time.monotonic() + (error[2] or (60 if error[0] == 429 else 15))


def _snapshots(languages, force):
    with _LOCK:
        now = time.monotonic()
        entries = [_stream(lang) for lang in languages]
        for language, entry in zip(languages, entries):
            age = now - entry.loaded
            if age > _STALE:
                entry.data = None
            due = not entry.data or entry.error is not None or age >= (_REFRESH_GAP if force else _FRESH)
            if due and entry.pending is None and now >= entry.retry:
                entry.pending = _POOL.submit(_refresh, language, entry)
        pending = {e.pending for e in entries if e.pending is not None}
        ready = any(e.data and e.data[0] for e in entries)

    if pending and force:
        wait(pending, timeout=_WAIT_LIMIT)
    elif pending and not ready:
        # A cold visit needs at least one usable language. Allow nearly
        # simultaneous replies to join it, but don't wait for the slowest.
        deadline = time.perf_counter() + _WAIT_LIMIT
        while pending and (remaining := deadline - time.perf_counter()) > 0:
            _, pending = wait(pending, timeout=remaining, return_when=FIRST_COMPLETED)
            with _LOCK:
                ready = any(e.data and e.data[0] for e in entries)
            if ready:
                wait(pending, timeout=_FIRST_BATCH_GRACE)
                break

    with _LOCK:
        snapshots = [e.data for e in entries if e.data]
        errors = [(e.error, e.retry) for e in entries if e.error]
        refreshing = any(e.pending is not None for e in entries)
        now = time.monotonic()
        stale = any(e.data and (e.error or now - e.loaded >= _FRESH) for e in entries)
    if not any(data[0] for data in snapshots):
        if errors:
            error, retry = errors[0]
            raise cached_error(error, retry - now)
        if refreshing:
            raise ScanError(504, "GitHub 请求超时，请稍后重试。")
    return snapshots, refreshing, stale, bool(errors)


def discover(language="", refresh="0"):
    preferred = _LANGUAGES.get(language.lower()) if isinstance(language, str) else None
    if language != "" and not preferred:
        raise ScanError(400, "请从支持的编程语言中选择。")
    if refresh not in ("0", "1"):
        raise ScanError(400, "刷新参数无效。")
    rotation = _ROTATE[int(time.time() // 3600) % len(_ROTATE)]
    languages = list(dict.fromkeys((preferred or "Python", "TypeScript", rotation, "Python")))[:3]
    snapshots, refreshing, stale, failed = _snapshots(languages, refresh == "1")
    streams, incomplete, dates = zip(*snapshots)

    seen = set()
    per_repo = Counter()
    issues = []
    for batch in zip_longest(*streams):
        for issue in batch:
            if issue is None:
                continue
            repo = issue["repo"].lower()
            identity = (repo, issue["number"])
            if identity in seen or per_repo[repo] >= 2:
                continue
            seen.add(identity)
            per_repo[repo] += 1
            issues.append(issue)
    return {"issues": issues, "fetchedAt": min(dates), "partial": any(incomplete) or failed or refreshing,
            "refreshing": refreshing, "stale": stale}


def search_repositories(q="", language="", topic="", stars="0", sort="best", page="1"):
    q, topic = q.strip(), topic.strip().lower()
    if (len(q) > 180 or any(ord(c) < 32 for c in q)
            or (language and language not in _LANGUAGES.values())
            or (topic and not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,49}", topic))
            or not re.fullmatch(r"[0-9]{1,8}", stars) or not re.fullmatch(r"[1-9]|[1-7][0-9]|8[0-3]", page)
            or sort not in ("best", "stars", "updated", "forks")):
        raise ScanError(400, "请检查仓库检索条件、主题或页码。")
    terms = [q, "is:public", "archived:false"]
    if language:
        terms.append(f"language:{language}")
    if topic:
        terms.append(f"topic:{topic}")
    if int(stars) or not (q or language or topic):
        terms.append(f"stars:>={int(stars) or 1}")
    params = dict(q=" ".join(t for t in terms if t), page=page, per_page=12)
    if sort != "best":
        params.update(sort=sort, order="desc")
    return _repositories(urlencode(params), int(time.monotonic() // 120))


@lru_cache(maxsize=80)
def _repositories(query, window):
    raw, more = GitHub().get("/search/repositories?" + query)
    if not isinstance(raw, dict) or not isinstance(raw.get("items"), list):
        raise ScanError(502, "GitHub 未返回有效的仓库列表。")
    rows = []
    partial = raw.get("incomplete_results") is not False
    for repo in raw["items"][:12]:
        try:
            name = repo["full_name"]
            if not valid_repo(name) or repo["private"] is not False or repo["archived"] is not False:
                partial = True
                continue
            rows.append(dict(repo=name, description=_text(repo.get("description") or "")[:280],
                             stars=_count(repo["stargazers_count"]), forks=_count(repo["forks_count"]),
                             language=_text(repo.get("language") or ""), pushed=_text(repo["pushed_at"]),
                             topics=[_text(t) for t in repo.get("topics", [])[:5]]))
        except _INVALID:
            partial = True
    return {"items": rows, "total": raw.get("total_count", len(rows)), "more": more, "partial": partial}


def repository(repo):
    if not valid_repo(repo):
        raise ScanError(400, "请按 owner/repo 格式输入 GitHub 仓库名。")
    # A detail preview and the guide panel can need the same metadata at once.
    key = repo.lower()
    with _REPOSITORY_LOCKS[hash(key) % len(_REPOSITORY_LOCKS)]:
        return _repository(key, int(time.monotonic() // 600))


@lru_cache(maxsize=96)
def _repository(repo, window):
    row, _ = GitHub().get(f"/repos/{repo}")
    try:
        name = row["full_name"]
        if row["private"] is not False or not valid_repo(name) or name.lower() != repo:
            raise ScanError(404, "无法核实该公开仓库。")
        license_info = row.get("license") or {}
        license_id = license_info.get("spdx_id")
        if license_id in (None, "NOASSERTION"):
            license_id = license_info.get("name") or ""
        topics = row.get("topics", [])
        if not isinstance(topics, list) or type(row["archived"]) is not bool:
            raise ValueError
        return {
            "repo": name, "description": _text(row.get("description") or ""),
            "language": _text(row.get("language") or ""), "stars": _count(row["stargazers_count"]),
            "forks": _count(row["forks_count"]), "openIssues": _count(row["open_issues_count"]),
            "updatedAt": _text(row["updated_at"]), "license": _text(license_id),
            "topics": [_text(t) for t in topics], "url": "https://github.com/" + name,
            "archived": row["archived"], "defaultBranch": _text(row["default_branch"]),
        }
    except _INVALID as exc:
        raise ScanError(502, "GitHub 返回的仓库信息不完整。") from exc


_ACTIONS = {
    "closed": "关闭了 Issue", "reopened": "重新打开了 Issue", "locked": "锁定了讨论",
    "unlocked": "解锁了讨论", "pinned": "置顶了 Issue", "unpinned": "取消了置顶",
    "marked_as_duplicate": "标记为重复 Issue", "unmarked_as_duplicate": "取消了重复标记",
    "transferred": "转移了 Issue", "mentioned": "提到了参与者", "subscribed": "订阅了更新",
    "unsubscribed": "取消了订阅", "comment_deleted": "删除了评论",
    "connected": "关联了其他任务", "disconnected": "取消了任务关联",
    "converted_to_discussion": "将 Issue 转为讨论",
}


def _event(row, repo, issue_url):
    pull = None
    kind = _text(row["event"])
    author = _text((row.get("actor") or row.get("user") or {}).get("login") or "")
    created = _text(row.get("created_at") or (row.get("committer") or {}).get("date") or "")
    url = ""
    if kind == "commented":
        body = _text(row.get("body") or "")
        link = row.get("html_url") or ""
        if re.fullmatch(re.escape(issue_url) + r"#issuecomment-[0-9]+", link, re.I):
            url = link
    elif kind == "cross-referenced":
        source = row["source"]["issue"]
        url = _text(source["html_url"])
        link = _RELATED.fullmatch(url)
        if not link or type(source["number"]) is not int or int(link[2]) != source["number"]:
            raise ValueError
        status = "merged" if (source.get("pull_request") or {}).get("merged_at") else source["state"]
        state = {"closed": "已关闭", "open": "开放中", "merged": "已合并"}[status]
        item = "PR" if link[1] == "pull" else "Issue"
        source_repo = url.removeprefix("https://github.com/").rsplit("/", 2)[0]
        if not valid_repo(source_repo):
            raise ValueError
        prefix = "" if source_repo.lower() == repo.lower() else source_repo + " "
        body = f"在 {prefix}{item} #{link[2]} 中引用了此任务 · {state} · " + _text(source["title"])
        if item == "PR":
            pull = {"url": url, "number": source["number"], "title": source["title"], "state": status}
    elif kind in ("labeled", "unlabeled"):
        body = ("添加标签 " if kind == "labeled" else "移除标签 ") + _text(row["label"]["name"])
    elif kind in ("assigned", "unassigned"):
        body = ("指派给 @" if kind == "assigned" else "取消指派 @") + _text(row["assignee"]["login"])
    elif kind in ("milestoned", "demilestoned"):
        body = ("加入里程碑 " if kind == "milestoned" else "移出里程碑 ") + _text(row["milestone"]["title"])
    elif kind == "renamed":
        body = "修改标题 · " + _text(row["rename"]["from"]) + " → " + _text(row["rename"]["to"])
    elif kind == "referenced":
        sha = _text(row["commit_id"])
        if not re.fullmatch(r"[a-fA-F0-9]{40}", sha):
            raise ValueError
        # Commit references can originate in another repository.
        origin = row.get("commit_url") or ""
        path = re.fullmatch(rf"https://api\.github\.com/repos/({REPOSITORY.pattern})/commits/{sha}", origin)
        if path and valid_repo(path[1]):
            url = f"https://github.com/{path[1]}/commit/{sha}"
        body = f"在提交 {sha[:8]} 中引用了此任务"
    else:
        body = _ACTIONS.get(kind, "GitHub 事件 · " + kind)
    result = {"kind": kind, "author": author, "createdAt": created, "body": body, "url": url}
    if pull:
        result["pull"] = pull
    if kind == "commented" and row.get("author_association") in ("OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"):
        result["association"] = row["author_association"]
    return result


def issue_status(repo, number, page="1"):
    if (not valid_repo(repo) or not re.fullmatch(r"[1-9][0-9]{0,9}", str(number))
            or not re.fullmatch(r"[1-9][0-9]{0,3}", str(page)) or int(page) > _PAGE_LIMIT):
        raise ScanError(400, "请检查仓库名、Issue 编号和时间线页码。")
    return _status(repo.lower(), int(number), int(page), int(time.monotonic() // 30))


@lru_cache(maxsize=32)
def _status(repo, number, page, window):
    client = GitHub()
    path = f"/repos/{repo}/issues/{number}"
    row, _ = client.get(path)
    try:
        canonical = _text(row["repository_url"]).removeprefix("https://api.github.com/repos/")
        url = f"https://github.com/{canonical}/issues/{number}"
        if (not valid_repo(canonical) or canonical.lower() != repo
                or row["repository_url"] != "https://api.github.com/repos/" + canonical
                or row["html_url"] != url or type(row["number"]) is not int or row["number"] != number
                or row["state"] not in ("open", "closed") or "pull_request" in row):
            raise ScanError(409, "该记录不是指定的 GitHub Issue。")
        if not isinstance(row["labels"], list) or not isinstance(row["assignees"], list):
            raise ValueError
        result = {
            "repo": canonical, "number": number, "url": url, "state": row["state"],
            "stateReason": _text(row.get("state_reason") or ""), "title": _text(row["title"]),
            "body": _text(row.get("body") or ""), "author": _text((row.get("user") or {}).get("login") or ""),
            "labels": [_text(v["name"]) for v in row["labels"]],
            "assignees": [_text(v["login"]) for v in row["assignees"]],
            "comments": _count(row["comments"]), "createdAt": _text(row["created_at"]),
            "updatedAt": _text(row["updated_at"]), "fetchedAt": _now(),
        }
    except _INVALID as exc:
        raise ScanError(502, "GitHub 返回的 Issue 信息不完整。") from exc

    events, partial, more = [], False, False
    try:
        rows, more = client.get(f"{path}/timeline?per_page={_PAGE_SIZE}&page={page}")
        if not isinstance(rows, list):
            raise ValueError
        for entry in rows[:_PAGE_SIZE]:
            try:
                events.append(_event(entry, canonical, url))
            except _INVALID:
                partial = True
    except (ScanError, ValueError):
        partial = True
    if page == 1 and not more and sum(e["kind"] == "commented" for e in events) < result["comments"]:
        partial = True
    if page == _PAGE_LIMIT and more:
        more, partial = False, True
    # GitHub emits UTC timestamps. Stable ordering preserves tied timestamps.
    events.sort(key=lambda e: (not e["createdAt"], e["createdAt"]))
    return {**result, "events": events, "page": page, "partial": partial, "hasNext": more}
