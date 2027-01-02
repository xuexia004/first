"""ContribLens read-only GitHub scanner and static frontend server (Python 3.11+)."""

import argparse
import json
import mimetypes
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from functools import cache, lru_cache
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from math import ceil
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

import investigation
from pr_evidence import cross_check, open_pulls
from investigation import ScanError

DIST = Path(__file__).resolve().parent / "dist"
REPOSITORY = re.compile(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?/[a-zA-Z0-9_.-]{1,100}")
SCAN_SLOT = threading.BoundedSemaphore(1)
READ_SLOTS = threading.BoundedSemaphore(4)
MODEL_SLOT = threading.BoundedSemaphore(1)
POST_SLOTS = {"/api/graph": threading.BoundedSemaphore(2), "/api/lab": threading.BoundedSemaphore(1),
              "/api/contribution-checklist": MODEL_SLOT,
              "/api/assistant": MODEL_SLOT, "/api/agent": MODEL_SLOT, "/api/pr-draft": MODEL_SLOT}
BODY_LIMIT = 300 * 1024
ISSUE_LIMIT = 15


def valid_repo(name):
    return isinstance(name, str) and bool(REPOSITORY.fullmatch(name)) and name.split("/")[1] not in {".", ".."}


class NoRedirect(HTTPRedirectHandler):
    # A renamed repository may resolve elsewhere. Never follow a server-supplied URL.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def rate_delay(headers):
    headers = headers or {}
    retry = headers.get("Retry-After", "")
    reset = headers.get("X-RateLimit-Reset", "")
    if re.fullmatch(r"[0-9]{1,6}", retry):
        seconds = int(retry)
    else:
        try:
            seconds = ceil(parsedate_to_datetime(retry).timestamp() - time.time())
        except (TypeError, ValueError, OverflowError, OSError):
            seconds = int(reset) - int(time.time()) if re.fullmatch(r"[0-9]{1,12}", reset) else 0
    return seconds if 0 < seconds <= 86400 else 0


def rate_message(headers):
    seconds = rate_delay(headers)
    return (f"GitHub 请求频率超限，预计 {seconds} 秒后恢复。"
            if seconds else "GitHub 请求频率超限，请稍后重试。")


def cached_error(error, remaining):
    status, message, retry = error
    if status == 429 and retry:
        delay = max(1, ceil(remaining))
        return ScanError(status, rate_message({"Retry-After": str(delay)}), retry_after=delay)
    return ScanError(status, message)


# All requests here are anonymous. Respect GitHub's reset across client
# instances without letting a core API quota block the separate search quota.
_RATE_LOCK = threading.Lock()
_LIMITED_UNTIL = {"core": 0, "search": 0}


class GitHub:
    def __init__(self):
        self.deadline = time.monotonic() + 25
        self.limited = threading.Event()
        self.limit_notice = rate_message({})
        self.retry_after = 0
        self.last_pages = {}
        self.retry_transport = False

    def _limit(self, bucket, headers):
        self.retry_after = rate_delay(headers)
        self.limit_notice = rate_message(headers)
        if self.retry_after:
            with _RATE_LOCK:
                _LIMITED_UNTIL[bucket] = max(_LIMITED_UNTIL[bucket], time.monotonic() + self.retry_after)
        self.limited.set()

    def get(self, path):
        try:
            return self._get_once(path)
        except ScanError as exc:
            # Only selected idempotent reads retry, within the original deadline.
            reason = exc.__cause__
            transient = (reason.code in (500, 502, 503, 504) if isinstance(reason, HTTPError)
                         else isinstance(reason, (HTTPException, OSError)))
            if (not self.retry_transport or not transient or self.limited.is_set() or
                    exc.status not in (502, 504) or exc.retry_after or
                    self.deadline - time.monotonic() < 2):
                raise
        time.sleep(0.2)
        return self._get_once(path)

    def _get_once(self, path):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise ScanError(504, "GitHub 请求超时，请稍后重试。")
        bucket = "search" if path.startswith("/search/") else "core"
        with _RATE_LOCK:
            delay = ceil(_LIMITED_UNTIL[bucket] - time.monotonic())
        if delay > 0:
            self.retry_after = delay
            self.limit_notice = rate_message({"Retry-After": str(delay)})
            self.limited.set()
        if self.limited.is_set():
            raise ScanError(429, self.limit_notice, retry_after=self.retry_after)
        request = Request(
            "https://api.github.com" + path,
            headers={
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "ContribLens/0.7",
            },
        )
        try:
            with build_opener(NoRedirect()).open(request, timeout=min(7, remaining)) as response:
                data = json.loads(response.read(8 * 1024 * 1024))
                links = response.headers.get("Link", "")
                has_next = 'rel="next"' in links
                # GitHub lists reviews oldest first. Only use the page number,
                # never follow a response-supplied host or path.
                for url, rel in re.findall(r'<([^>]+)>;\s*rel="([^"]+)"', links):
                    if rel == "last":
                        value = parse_qs(urlsplit(url).query).get("page", [""])[0]
                        if re.fullmatch(r"[1-9][0-9]{0,5}", value):
                            self.last_pages[path] = int(value)
                if response.headers.get("X-RateLimit-Remaining") == "0":
                    self._limit(bucket, response.headers)
                return data, has_next
        except HTTPError as exc:
            exc.close()
            if exc.code == 404:
                raise ScanError(404, "找不到公开仓库或指定内容，请核对仓库名、编号或路径。") from exc
            if exc.code == 409:
                raise ScanError(409, "仓库可能还没有提交，暂时无法读取。") from exc
            if exc.code == 422:
                raise ScanError(422, "GitHub 无法处理这些参数，请检查搜索语法、仓库名及筛选条件。") from exc
            if exc.code in (403, 429):
                headers = exc.headers or {}
                if exc.code == 403 and not (headers.get("Retry-After") or headers.get("X-RateLimit-Remaining") == "0"):
                    # An inaccessible path is not evidence the whole API is exhausted.
                    raise ScanError(403, "GitHub 拒绝读取该公开内容，请核对仓库权限。") from exc
                self._limit(bucket, headers)
                raise ScanError(429, self.limit_notice, retry_after=self.retry_after) from exc
            if 300 <= exc.code < 400:
                raise ScanError(422, "仓库地址已变更，请使用最新的仓库名。") from exc
            if exc.code == 401:
                raise ScanError(403, "GitHub 拒绝读取该内容，请核对仓库权限。") from exc
            if 400 <= exc.code < 500:
                raise ScanError(422, f"GitHub 拒绝该查询（HTTP {exc.code}），请检查请求参数。") from exc
            if (exc.headers or {}).get("Retry-After"):
                raise ScanError(503, "GitHub 暂时不可用，请稍后重试。", retry_after=rate_delay(exc.headers)) from exc
            raise ScanError(502, f"GitHub 请求失败（HTTP {exc.code}），请稍后重试。") from exc
        except TimeoutError as exc:
            raise ScanError(504, "GitHub 请求超时，请稍后重试。") from exc
        except (URLError, HTTPException, OSError) as exc:
            raise ScanError(502, "无法连接 GitHub API，请检查网络后重试。") from exc
        except (ValueError, RecursionError) as exc:
            raise ScanError(502, "GitHub 返回的数据不完整，请稍后重试。") from exc


def read_evidence(client, issue, snapshot=None):
    """Combine explicit timeline evidence with references in this repository's open PRs."""
    prs = {}
    # Read the actual discussion before a large repository's open PR pages
    # can exhaust the request deadline. Batch scans already have a snapshot.
    timeline = read_timeline(client, issue, prs)
    if snapshot is None:
        snapshot = open_pulls(client, issue["repo"], [issue])
    cross_check(issue, prs, timeline, snapshot)


def read_timeline(client, issue, prs):
    path = f"/repos/{issue['repo']}/issues/{issue['number']}/timeline"
    comments = {}
    try:
        for page in (1, 2):
            events, more = client.get(f"{path}?per_page=100&page={page}")
            if not isinstance(events, list):
                return "unavailable"
            for event in events:
                if event["event"] == "cross-referenced":
                    source = event["source"]["issue"]
                    if not source.get("pull_request"):
                        continue
                    number = int(source["number"])
                    url = source["html_url"]
                    if not re.fullmatch(rf"https://github\.com/{REPOSITORY.pattern}/pull/{number}", url):
                        return "unavailable"
                    prs[url.lower()] = {
                        "number": number,
                        "title": source["title"],
                        "url": url,
                        "state": "merged" if source["pull_request"].get("merged_at") else source["state"],
                    }
                elif event["event"] == "commented":
                    url = event["html_url"]
                    if not re.fullmatch(re.escape(issue["url"]) + r"#issuecomment-\d+", url, re.I):
                        continue
                    comments[url] = {
                        "author": (event.get("user") or {}).get("login") or "ghost",
                        "body": event.get("body") or "",
                        "url": url,
                    }
            if not more:
                if len(comments) >= issue["comments"]:
                    issue["discussion"] = list(reversed(comments.values()))[:3]
                return "complete"
        return "limited"
    except (ScanError, KeyError, TypeError, ValueError, AttributeError):
        # The issue itself is still usable even if its evidence could not be checked.
        return "unavailable"


def scan_request(repo, quick="0"):
    if quick not in ("0", "1"):
        raise ScanError(400, "扫描模式无效。")
    if quick == "0":
        return scan(repo)
    if not valid_repo(repo):
        raise ScanError(400, "请按 owner/repo 格式输入 GitHub 仓库名。")
    return _quick_scan(repo.lower(), int(time.monotonic() // 60))


@lru_cache(maxsize=12)
def _quick_scan(repo, minute):
    # Only the public list preview may be reused. Full scans and per-issue
    # evidence checks always go back to GitHub.
    return scan(repo, quick=True)


def scan(repo, *, quick=False):
    if not valid_repo(repo):
        raise ScanError(400, "请按 owner/repo 格式输入 GitHub 仓库名。")
    client = GitHub()
    try:
        meta, _ = client.get(f"/repos/{repo}")
        if (meta["private"] is not False or not valid_repo(meta["full_name"])
                or meta["full_name"].lower() != repo.lower()):
            raise ScanError(404, "只能扫描公开的 GitHub 仓库。")
        repo = meta["full_name"]
        issues = []
        seen = set()
        for page in (1, 2):
            rows, more = client.get(
                f"/repos/{repo}/issues?state=open&sort=updated&direction=desc&per_page=60&page={page}"
            )
            if not isinstance(rows, list):
                raise TypeError
            for row in rows:
                number = int(row["number"])
                if "pull_request" in row or number in seen:
                    continue
                seen.add(number)
                issues.append({
                    "repo": repo,
                    "number": number,
                    "title": row["title"],
                    "body": row.get("body") or "",
                    "labels": [label["name"] for label in row["labels"]],
                    "updatedAt": row["updated_at"],
                    "comments": row["comments"],
                    "assignees": [user["login"] for user in row["assignees"]],
                    "prs": None,
                    "discussion": None,
                    "url": f"https://github.com/{repo}/issues/{number}",
                    "language": meta.get("language") or "",
                })
                if len(issues) == ISSUE_LIMIT:
                    break
            if len(issues) == ISSUE_LIMIT or not more:
                break
    except (TypeError, KeyError, ValueError, AttributeError) as exc:
        raise ScanError(502, "GitHub 返回的数据不完整，请稍后重试。") from exc
    if quick:
        for issue in issues:
            issue["pending"] = True
    elif issues:
        snapshot = open_pulls(client, repo, issues)
        with ThreadPoolExecutor(max_workers=3) as pool:
            list(pool.map(lambda issue: read_evidence(client, issue, snapshot), issues))
    return {"issues": issues, "scannedAt": datetime.now(timezone.utc).isoformat()}


def investigate(kind, repo, *, number=None, ref="", path="", fork="", branch="", base="",
                issue=None, source="", page=None):
    """Shared, read-only API for the browser and MCP clients."""
    if not valid_repo(repo):
        raise ScanError(400, "请按 owner/repo 格式输入 GitHub 仓库名。")
    if kind in ("file", "tree"):
        root = kind == "tree" and path == ""
        if not isinstance(ref, str) or not (investigation.SHA.fullmatch(ref) or (root and not ref)):
            raise ScanError(400, "请提供完整的 40 位提交 SHA。")
        if not root and not investigation.valid_path(path):
            raise ScanError(400, "请提供有效的仓库相对文件路径。")
    elif kind == "branch-pr":
        if (not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9-]{0,38}", fork)
                or any(not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}", value)
                       or ".." in value or "//" in value or value.endswith("/") for value in (branch, base))):
            raise ScanError(400, "请核对 Fork 名称和分支名。")
    elif kind in ("context", "pr", "feedback"):
        if issue is not None:
            if kind != "pr" or not re.fullmatch(r"[1-9][0-9]{0,9}", str(issue)) or str(issue) == str(number):
                raise ScanError(400, "请提供同一仓库中不同的 Issue 和 PR 编号。")
            issue = int(issue)
        if kind == "feedback":
            if source not in investigation.FEEDBACK_PATHS or not re.fullmatch(r"[1-9][0-9]{0,5}", str(page)):
                raise ScanError(400, "请检查回复来源和页码。")
            page = int(page)
        if ref and (kind != "context" or not isinstance(ref, str) or not investigation.SHA.fullmatch(ref)):
            raise ScanError(400, "请提供完整的 40 位提交 SHA。")
        if not re.fullmatch(r"[1-9][0-9]{0,9}", str(number)):
            raise ScanError(400, "Issue 或 PR 编号应为正整数。")
        number = int(number)
    else:
        raise ScanError(400, "不支持的调查类型。")

    if not READ_SLOTS.acquire(blocking=False):
        raise ScanError(429, "当前调查请求过多，请稍后重试。")
    try:
        client = GitHub()
        client.retry_transport = kind in ("pr", "feedback", "context", "tree", "file")
        meta, _ = client.get(f"/repos/{repo}")
        if meta["private"] or not valid_repo(meta["full_name"]) or meta["full_name"].lower() != repo.lower():
            raise ScanError(404, "只能调查公开的 GitHub 仓库。")
        repo = meta["full_name"]
        if kind == "context":
            return investigation.context(client, repo, meta, number, ref)
        if kind == "tree":
            return investigation.directory(client, repo, meta, ref, path)
        if kind == "file":
            return investigation.source_file(client, repo, ref, path)
        if kind == "branch-pr":
            return investigation.branch_pr(client, repo, fork, branch, base)
        if kind == "feedback":
            return investigation.feedback_page(client, repo, number, source, page)
        return investigation.pull_request(client, repo, number, issue)
    except (KeyError, IndexError, ValueError, TypeError, AttributeError) as exc:
        raise ScanError(502, "GitHub 返回的数据不完整，请稍后重试。") from exc
    finally:
        READ_SLOTS.release()


@cache
def _guest_feeds():
    # Keep the RSS cache across requests, without creating local account storage.
    from backend.bulletins import Bulletins
    return Bulletins(None)


class Handler(BaseHTTPRequestHandler):
    def log_request(self, code="-", size="-"):
        # Search text and source file paths belong to the caller, not access logs.
        self.log_message("%s %s %s", self.command, getattr(self, "path", "").partition("?")[0], code)

    def respond(self, status, content, mime, retry_after=0):
        self.send_response(status)
        if retry_after:
            self.send_header("Retry-After", str(retry_after))
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store" if mime.startswith("application/json") else "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)

    def send_json(self, status, data, retry_after=0):
        self.respond(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8",
                     retry_after)

    def read_json(self):
        if self.headers.get_content_type() != "application/json":
            raise ScanError(415, "请使用 application/json。")
        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get("Transfer-Encoding") or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0]):
            raise ScanError(400, "请求正文长度无效。")
        length = int(lengths[0])
        if length > BODY_LIMIT:
            raise ScanError(413, "请求正文不能超过 300 KiB。")
        self.connection.settimeout(10)
        try:
            body = self.rfile.read(length)
            if len(body) != length:
                raise ScanError(400, "请求正文不完整。")
            payload = json.loads(body.decode("utf-8"))
            if not isinstance(payload, dict):
                raise ScanError(400, "请求正文必须是 JSON 对象。")
            return payload
        except TimeoutError as exc:
            raise ScanError(408, "读取请求超时。") from exc
        except (ValueError, RecursionError) as exc:
            raise ScanError(400, "请求正文需要有效的 UTF-8 JSON。") from exc

    def do_POST(self):
        route = urlsplit(self.path).path
        if route not in POST_SLOTS:
            self.send_json(404, {"error": "找不到该接口。"})
            return
        slot = POST_SLOTS[route]
        if not slot.acquire(blocking=False):
            self.send_json(429, {"error": "已有任务在运行，请稍后重试。"})
            return
        status = 200
        try:
            payload = self.read_json()
            if route == "/api/graph":
                from backend.codegraph import graph
                if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                    raise ScanError(403, "请从本站提交请求。")
                result = graph(payload)
            elif route == "/api/lab":
                from lab import run_lab
                result = run_lab(payload)
            elif route == "/api/agent":
                from assistant_local import chat
                result = chat(payload)
            elif route == "/api/contribution-checklist":
                from backend.checklist import analyze
                result = analyze(payload)
            elif route == "/api/pr-draft":
                from assistant_local import pr_draft
                result = pr_draft(payload)
            else:
                from assistant_local import propose
                result = propose(payload)
        except ScanError as exc:
            status, result = exc.status, {"error": str(exc)}
        except ValueError as exc:
            status, result = 400, {"error": str(exc)}
        except Exception:
            status, result = 500, {"error": "任务执行失败，请检查本地服务配置。"}
        finally:
            # Release before sending even an error, so the next request can retry immediately.
            slot.release()
        self.send_json(status, result)

    def do_GET(self):
        request = urlsplit(self.path)
        if request.path in ("/sitemap.xml", "/robots.txt"):
            from backend.pages import Site
            site = Site(f"http://127.0.0.1:{self.server.server_port}")
            if request.path == "/sitemap.xml":
                self.respond(200, site.sitemap().encode(), "application/xml")
            else:
                self.respond(200, site.robots().encode(), "text/plain")
            return
        if request.path == "/api/session":
            self.send_json(200, {"configured": False, "user": None})
            return
        if request.path in ("/api/graph", "/api/lab", "/api/agent", "/api/pr-draft", "/api/contribution-checklist"):
            self.send_json(405, {"error": "仅支持 POST 请求。"})
            return
        if request.path == "/api/assistant":
            from assistant_local import capabilities
            try:
                self.send_json(200, capabilities())
            except ValueError as exc:
                self.send_json(400, {"error": str(exc)})
            return
        if request.path in ("/api/search", "/api/evidence", "/api/discover", "/api/trends", "/api/repo-stars",
                            "/api/star-repos", "/api/related-prs", "/api/repository", "/api/issue-status",
                            "/api/news", "/api/repositories", "/api/contributing"):
            if self.command != "GET":
                self.send_json(405, {"error": "仅支持 GET 请求。"})
                return
            # Import after startup: both modules use the GitHub client in this file.
            from backend import contributing, discovery, stars, trends
            from github_search import evidence, related_prs, search
            action, required, optional = {
                "/api/search": (lambda q: search(q), {"q"}, set()),
                "/api/evidence": (evidence, {"repo", "number"}, set()),
                "/api/discover": (discovery.discover, set(), {"language", "refresh"}),
                "/api/contributing": (contributing.read, {"repo"}, {"ref", "refresh"}),
                "/api/news": (lambda topic: _guest_feeds().read(topic), {"topic"}, set()),
                "/api/repositories": (discovery.search_repositories, set(),
                                      {"q", "language", "topic", "stars", "sort", "page"}),
                "/api/trends": (trends.trends, set(), {"days", "metric"}),
                "/api/repo-stars": (stars.repo_stars, {"repos"}, set()),
                "/api/star-repos": (stars.search_repos, set(), {"minStars", "maxStars", "language"}),
                "/api/related-prs": (related_prs, {"repo", "number"}, set()),
                "/api/repository": (discovery.repository, {"repo"}, set()),
                "/api/issue-status": (discovery.issue_status, {"repo", "number"}, {"page"}),
            }[request.path]
            params = parse_qs(request.query, keep_blank_values=True)
            if not required <= params.keys() <= required | optional or any(len(v) != 1 for v in params.values()):
                self.send_json(400, {"error": "查询参数缺失、重复或不受支持。"})
                return
            slot = SCAN_SLOT if request.path in ("/api/search", "/api/repositories") else READ_SLOTS
            if not slot.acquire(blocking=False):
                self.send_json(429, {"error": "正在查询 GitHub，请稍后重试。"})
                return
            try:
                result = action(**{key: values[0] for key, values in params.items()})
            except ScanError as exc:
                status, result, delay = exc.status, {"error": str(exc)}, exc.retry_after
            else:
                status, delay = 200, 0
            finally:
                slot.release()
            self.send_json(status, result, delay)
            return
        if request.path in ("/api/context", "/api/file", "/api/tree", "/api/pr", "/api/branch-pr", "/api/feedback"):
            if self.command != "GET":
                self.send_json(405, {"error": "仅支持 GET 请求。"})
                return
            kind = request.path.removeprefix("/api/")
            params = parse_qs(request.query, keep_blank_values=True)
            keys = {"repo", "ref", "path"} if kind in ("file", "tree") else {"repo", "number"}
            if kind == "branch-pr":
                keys = {"repo", "fork", "branch", "base"}
            if kind == "feedback":
                keys |= {"source", "page"}
            if kind == "pr" and "issue" in params:
                keys.add("issue")
            if kind == "context" and params.get("ref"):
                keys.add("ref")
            if params.keys() != keys or any(len(values) != 1 for values in params.values()):
                self.send_json(400, {"error": "查询参数缺失、重复或不受支持。"})
                return
            try:
                result = investigate(kind, **{key: values[0] for key, values in params.items()})
            except ScanError as exc:
                self.send_json(exc.status, {"error": str(exc)}, exc.retry_after)
                return
            self.send_json(200, result)
            return
        if request.path == "/api/scan":
            if self.command != "GET":
                self.send_json(405, {"error": "仅支持 GET 请求。"})
                return
            params = parse_qs(request.query, keep_blank_values=True)
            if not {"repo"} <= params.keys() <= {"repo", "quick"} or any(len(v) != 1 for v in params.values()):
                self.send_json(400, {"error": "扫描参数缺失、重复或不受支持。"})
                return
            if not SCAN_SLOT.acquire(blocking=False):
                self.send_json(429, {"error": "正在扫描其他仓库，请稍后重试。"})
                return
            try:
                result = scan_request(**{key: values[0] for key, values in params.items()})
            except ScanError as exc:
                status, result, delay = exc.status, {"error": str(exc)}, exc.retry_after
            else:
                status, delay = 200, 0
            finally:
                SCAN_SLOT.release()
            self.send_json(status, result, delay)
            return

        try:
            path = (DIST / (unquote(request.path).lstrip("/") or "index.html")).resolve()
            if not path.is_relative_to(DIST.resolve()) or not path.is_file():
                raise FileNotFoundError
            content = path.read_bytes()
            if path.name in ("index.html", "terms.html", "privacy.html"):
                from backend.pages import Site
                site = Site(f"http://127.0.0.1:{self.server.server_port}")
                route = "/" if path.name == "index.html" else "/" + path.name
                content = site.page(content.decode(), route, bool(request.query)).encode()
        except (OSError, RuntimeError, ValueError):
            error = DIST / "404.html"
            if request.path.startswith("/api/"):
                self.send_json(404, {"error": "找不到该接口。"})
            elif error.is_file():
                self.respond(404, error.read_bytes(), "text/html")
            else:
                self.send_error(404)
            return
        self.respond(200, content, mimetypes.guess_type(path)[0] or "application/octet-stream")

    do_HEAD = do_GET


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=3000)
    options = parser.parse_args()
    with ThreadingHTTPServer((options.host, options.port), Handler) as server:
        print(f"ContribLens http://{options.host}:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    # Share one client, exception type and set of request slots with lazy imports.
    sys.modules.setdefault("server", sys.modules[__name__])
    main()
