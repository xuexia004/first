"""Fetch Star totals and discover public repositories within a Star range."""

from functools import lru_cache
import re
import threading
import time
from urllib.parse import urlencode

from server import GitHub, ScanError, valid_repo

_BATCH = 24
_LOCKS = [threading.Lock() for _ in range(8)]


class _PartialLookup(Exception):
    """Return verified totals without caching incomplete search responses."""


def repo_stars(repos):
    names = repos.split(",") if isinstance(repos, str) else []
    if not 1 <= len(names) <= _BATCH or not all(valid_repo(name) for name in names):
        raise ScanError(400, "每批请提供 1 至 24 个有效的公开仓库名。")
    keys = tuple(sorted({name.lower() for name in names}))
    with _LOCKS[hash(keys) % len(_LOCKS)]:
        try:
            return _lookup(keys, int(time.monotonic() // 600))
        except _PartialLookup as exc:
            return {"stars": exc.args[0]}


@lru_cache(maxsize=96)
def _lookup(keys, window):
    # GitHub Issue search interprets stars: as free text. Qualify repository
    # search explicitly and never infer a count for missing or renamed repos.
    if len(keys) == 1:
        from backend.discovery import repository
        meta = repository(keys[0])
        return {"stars": {keys[0]: meta["stars"]}}
    query = " ".join(f"repo:{key}" for key in keys) + " fork:true is:public"
    params = urlencode({"q": query, "per_page": len(keys)})
    data, _ = GitHub().get("/search/repositories?" + params)
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        raise ScanError(502, "无法核实仓库 Star 数，请稍后重试。")
    counts = {}
    for row in data["items"]:
        if not isinstance(row, dict) or row.get("private") is not False:
            continue
        repo, stars = row.get("full_name"), row.get("stargazers_count")
        if valid_repo(repo) and repo.lower() in keys and type(stars) is int and stars >= 0:
            counts[repo.lower()] = stars
    if len(counts) < len(keys):
        raise _PartialLookup(counts)
    return {"stars": counts}


def search_repos(minStars="", maxStars="", language=""):
    """Discover repositories before narrowing down to Issues in one of them."""
    from backend.discovery import _LANGUAGES

    if not all(isinstance(v, str) and re.fullmatch(r"[0-9]{0,9}", v) for v in (minStars, maxStars)):
        raise ScanError(400, "Star 数请填写不超过 9 位的非负整数。")
    if not minStars and not maxStars:
        raise ScanError(400, "请至少填写最低或最高 Star 数。")
    lower, upper = int(minStars or 0), int(maxStars) if maxStars else None
    if upper is not None and lower > upper:
        raise ScanError(400, "最低 Star 数不能高于最高值。")
    lang = _LANGUAGES.get(language.lower()) if isinstance(language, str) else None
    if language != "" and not lang:
        raise ScanError(400, "请从支持的编程语言中选择。")
    with _LOCKS[hash((lower, upper, lang)) % len(_LOCKS)]:
        return _search(lower, upper, lang, int(time.monotonic() // 600))


@lru_cache(maxsize=96)
def _search(lower, upper, lang, window):
    bounds = f">={lower}" if upper is None else f"{lower}..{upper}"
    query = f"stars:{bounds} is:public archived:false"
    if lang:
        query += " language:" + lang
    # Fetch one page with some headroom for disabled projects or Issue trackers.
    params = urlencode({"q": query, "sort": "stars", "order": "desc", "per_page": 30})
    data, _ = GitHub().get("/search/repositories?" + params)
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        raise ScanError(502, "GitHub 未返回有效的公开仓库列表。")
    items, seen = [], set()
    for row in data["items"][:30]:
        if not isinstance(row, dict) or row.get("has_issues") is not True:
            continue
        if any(row.get(field) is not False for field in ("private", "archived", "disabled")):
            continue
        repo, count = row.get("full_name"), row.get("stargazers_count")
        if not valid_repo(repo) or repo.lower() in seen:
            continue
        if type(count) is not int or count < lower or (upper is not None and count > upper):
            continue
        language = row.get("language")
        if language is None:
            language = ""
        if not isinstance(language, str) or (lang and language.lower() != lang.lower()):
            continue
        seen.add(repo.lower())
        items.append({"repo": repo, "stars": count, "language": language})
    items.sort(key=lambda item: item["stars"], reverse=True)
    return {"items": items[:12], "incomplete": data.get("incomplete_results") is not False}
