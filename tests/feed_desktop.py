"""Offline discovery and tracking regression. Run after npm run build.

Usage: python tests/feed_desktop.py [chromium_path] [dist_path]
"""

from pathlib import Path
import sys
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


ORIGIN = "https://contriblens.test"
UPDATED = "2026-03-02T12:00:00Z"
IMAGE = "https://images.example.invalid/screenshot.png"
BODY = f"""## Actual behavior
Missing trace on retry.

## Steps to reproduce
Start a second request.

## Expected behavior
Keep the same trace ID.

## Acceptance criteria
- [ ] Add a retry test.

## Logs
```python
retry(request)
```

![Example screenshot]({IMAGE})

End of report.
"""


def fixture(n):
    repo = f"fixture/project-{n}"
    return {
        "repo": repo, "number": n, "url": f"https://github.com/{repo}/issues/{n}",
        "title": f"Trace sample {n}" if n <= 20 else f"Other task {n}",
        "language": "Python", "labels": ["good first issue" if n <= 24 else "help wanted"],
        "body": "Truncated search result", "updatedAt": UPDATED, "comments": 2,
        "assignees": [], "prs": None, "discussion": None, "pending": True,
    }


ISSUES = [fixture(n) for n in range(1, 33)]


def thread(issue, page, closed):
    def event(kind, text, target, minute):
        return {
            "kind": kind, "body": text, "url": target, "author": "maintainer",
            "association": "MEMBER" if kind == "commented" else None,
            "createdAt": f"2026-03-02T11:{minute:02d}:00Z",
        }

    url = issue["url"]
    first = [
        event("labeled", "添加标签 good first issue", url, 1),
        event("commented", "Try **retrying** once.", url + "#issuecomment-12", 2),
        event("cross-referenced", "引用 PR #72", f"https://github.com/{issue['repo']}/pull/72", 3),
    ]
    second = [event("commented", "Confirmed on main.", url + "#issuecomment-13", 4)]
    return {
        **issue, "body": BODY, "author": "reporter", "createdAt": "2026-03-01T01:00:00Z",
        "title": "Fixed retry tracing" if closed else issue["title"],
        "state": "closed" if closed else "open", "stateReason": "completed" if closed else "",
        "updatedAt": "2026-03-03T01:00:00Z" if closed else UPDATED,
        "events": first if page == 1 else second, "partial": False,
        "page": page, "hasNext": page == 1, "fetchedAt": "2026-03-03T02:00:00Z",
    }


class Offline:
    """Serve the production assets in memory and allow only expected, read-only requests."""

    def __init__(self, dist):
        self.dist = dist.resolve()
        self.unexpected = []
        self.closed = False
        self.calls = []

    def __call__(self, route):
        request = route.request
        if request.url == ORIGIN + "/api/agent":
            from offline_agent import respond
            return respond(route)
        if request.method == "GET" and request.url.startswith(ORIGIN + "/"):
            parsed = urlsplit(request.url)
            if not parsed.path.startswith("/api/"):
                path = (self.dist / (parsed.path.lstrip("/") or "index.html")).resolve()
                if path.is_relative_to(self.dist) and path.is_file():
                    return route.fulfill(path=path)
            else:
                params = {k: v[0] for k, v in parse_qs(parsed.query).items()}
                self.calls.append((parsed.path, params))
                reply = self.api(parsed.path, params)
                if reply is not None:
                    return route.fulfill(json=reply)
        self.unexpected.append((request.method, request.url))
        route.abort()

    def api(self, path, params):
        if path == "/api/news":
            return {"items": [], "sources": []}
        if path == "/api/session":
            return {"configured": False, "user": None}
        if path == "/api/discover":
            return {"issues": ISSUES, "fetchedAt": UPDATED, "partial": False}
        repo = params.get("repo")
        if path == "/api/contributing":
            return dict(repo=repo, ref=params.get("ref", "a" * 40), status="missing", files=[])
        issue = next((i for i in ISSUES if i["repo"] == repo), None)
        if not issue:
            return None
        url = "https://github.com/" + repo
        if path == "/api/repository":
            return {
                "repo": repo, "description": f"Source of {repo}", "language": "Python",
                "stars": 1024, "forks": 32, "openIssues": 23, "updatedAt": UPDATED,
                "license": "MIT", "topics": ["testing"], "url": url, "archived": False,
                "defaultBranch": "main",
            }
        if params.get("number") != str(issue["number"]):
            return None
        if path == "/api/evidence":
            return {
                **issue, "body": BODY, "pending": False, "prCheck": {"timeline": "complete", "open": "complete"},
                "prs": [{"number": 72, "title": "Related change", "url": url + "/pull/72",
                         "state": "open", "reference": f"Closes #{issue['number']}"}],
                "discussion": [],
            }
        if path == "/api/issue-status" and params.get("page", "1") in ("1", "2"):
            return thread(issue, int(params.get("page", "1")), self.closed)


def exercise(page, offline):
    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    page.set_default_timeout(20000)
    expect.set_options(timeout=20000)
    page.goto(ORIGIN)
    expect(page.locator(".feed-tabs b")).to_have_text(["32", "24", "8"])
    expect(page.locator(".feed-tabs button").first).to_have_attribute("aria-pressed", "true")
    expect(page.locator(".stats")).to_contain_text("32 个仓库")
    expect(page.locator(".detail .status")).to_have_text("待核实")
    titles = page.locator(".issue .row-body b")
    expect(titles).to_have_count(8)
    initial = titles.all_text_contents()
    button("换一批").click()
    assert set(initial).isdisjoint(titles.all_text_contents())
    assert not any(path in ("/api/evidence", "/api/issue-status") for path, _ in offline.calls)

    search = page.get_by_label("搜索 Issue")
    search.fill("Trace")
    expect(page.locator(".feed-tabs b")).to_have_text(["20", "20", "0"])
    button("下一页").click()
    expect(page.locator(".pagination")).to_contain_text("第 9–16 条")
    page.locator(".issue").nth(2).click()
    order = titles.all_text_contents()
    selected = next(i for i in ISSUES if i["title"] == order[2])
    repo_url = "https://github.com/" + selected["repo"]
    expect(page.locator(".detail h2")).to_have_text(selected["title"])
    expect(page.locator(".repo-heading a")).to_have_attribute("href", repo_url)
    expect(page.locator(".repo-metrics")).to_contain_text("23 开放项")
    expect(page.locator('.repo-metrics [data-tip="Star"]')).not_to_be_visible()
    button("核实并进入工作区").click()
    expect(page.locator(".review h1")).to_have_text(selected["title"])
    progress = button("进行中")
    expect(progress).to_have_attribute("aria-current", "page")
    expect(page.locator(".repo-full")).to_contain_text("Source of " + selected["repo"])
    expect(page.locator(".story-summary")).to_contain_text("首页推荐")
    expect(page.locator(".brief-content p")).to_have_text([
        "Missing trace on retry.", "Start a second request.", "Keep the same trace ID.",
    ])
    expect(page.locator(".brief-content li")).to_have_text("Add a retry test.")
    original = page.locator("#original")
    expect(original).to_contain_text("@reporter")
    button("展开完整原文").click()
    expect(button("收起原文")).to_have_attribute("aria-expanded", "true")
    expect(original.locator("pre code")).to_contain_text("retry(request)")
    expect(original.locator(".issue-markdown a")).to_have_attribute("href", IMAGE)
    expect(original).to_contain_text("End of report.")
    expect(page.locator("#related a")).to_have_attribute("href", repo_url + "/pull/72")

    # Keep the true reason visible inside the Issue even after a toast is gone.
    page.route("**/api/evidence?*", lambda route: route.fulfill(
        status=429, headers={"Retry-After": "72"}, json={"error": "limited"}), times=1)
    button("刷新证据").click()
    alert = page.locator(".evidence [role=alert]")
    expect(alert).to_contain_text("GitHub 请求受限")
    expect(alert).to_contain_text("后可重试")
    button("刷新证据").click()
    expect(alert).to_have_count(0)

    events = page.locator("#thread ol > li")
    expect(events).to_have_count(3)
    expect(events.first).to_contain_text("添加标签 good first issue")
    expect(events.nth(1)).to_contain_text("组织成员")
    expect(events.nth(1).locator(".issue-markdown strong")).to_have_text("retrying")
    expect(events.nth(1).locator("a")).to_have_attribute("href", selected["url"] + "#issuecomment-12")
    expect(events.last).to_contain_text("引用 PR #72")
    button("仅看评论").click()
    expect(events).to_have_count(1)
    expect(events).to_contain_text("Try retrying once.")
    button("下一页").click()
    expect(events).to_contain_text("Confirmed on main.")
    expect(button("下一页")).to_be_disabled()
    button("上一页").click()
    expect(events).to_contain_text("Try retrying once.")
    button("仅看评论").click()
    expect(events).to_have_count(3)

    button("发现 Issue").click()
    expect(search).to_have_value("Trace")
    expect(page.locator(".pagination")).to_contain_text("第 9–16 条")
    expect(titles).to_have_text(order)
    expect(page.locator(".detail h2")).to_have_text(selected["title"])
    progress.click()
    row = page.locator(".task-row")
    expect(row).to_have_count(1)
    expect(row).to_contain_text("首页推荐")
    expect(row).to_contain_text(selected["title"])
    expect(row.locator(".task-info a").last).to_have_attribute("href", selected["url"])
    offline.closed = True
    button("追踪最新状态").click()
    expect(row).to_contain_text("Fixed retry tracing")
    expect(row).to_contain_text("已关闭")
    expect(row).to_contain_text("有变化，请核对")
    button("继续").click()
    expect(original.locator(".thread-notice")).to_contain_text("这条 Issue 已关闭")


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "dist"
    if not (dist / "index.html").is_file():
        raise SystemExit("Run npm run build first.")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 980}, reduced_motion="reduce")
            offline = Offline(dist)
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.context.route("**/*", offline)
            try:
                exercise(page, offline)
            except Exception:
                print("API calls:", offline.calls, "Blocked:", offline.unexpected, "Errors:", errors)
                raise
            assert not errors, errors
            assert not offline.unexpected, offline.unexpected
            print("Desktop discovery, issue history and tracking passed")
        finally:
            browser.close()
