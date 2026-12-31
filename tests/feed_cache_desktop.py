"""Edge/Chromium regression for warm recommendations. No external requests or real profile.

After npm run build: python -B tests/feed_cache_desktop.py [edge_executable] [dist_path]
"""

from datetime import datetime, timezone
from pathlib import Path
import sys
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from feed_desktop import ISSUES, ORIGIN, Offline


def now():
    return datetime.now(timezone.utc).isoformat()


def batch(label, count=6, refreshing=False):
    issues = []
    for index, issue in enumerate(ISSUES[:count]):
        labels = (["good first issue"] if index < 3 else []) + (["help wanted"] if index >= 2 else [])
        prefix = "Trace" if index < 4 else "Other"
        issues.append({**issue, "labels": labels, "title": f"{prefix} {label} {index + 1}"})
    return {"issues": issues, "fetchedAt": now(), "partial": refreshing, "refreshing": refreshing}


class DeferredFeed(Offline):
    """Hold each request until the test has checked what the reader sees before its response."""

    def __init__(self, dist):
        super().__init__(dist)
        self.pending = []
        self.user = "local-101"

    def __call__(self, route):
        url = urlsplit(route.request.url)
        if route.request.url.startswith(ORIGIN + "/") and url.path == "/api/discover":
            params = {k: v[0] for k, v in parse_qs(url.query).items()}
            self.calls.append((url.path, params))
            self.pending.append((route, params))
            return
        return super().__call__(route)

    def deliver(self, data=None, *, manual=False):
        assert len(self.pending) == 1, self.calls
        route, params = self.pending.pop()
        assert params.get("refresh") == ("1" if manual else None), params
        if data is None:
            route.abort("internetdisconnected")
        else:
            route.fulfill(json=data)

    def api(self, path, params):
        if path == "/api/session":
            return {"configured": False, "local": True, "user": {"id": self.user, "login": self.user},
                    "csrf": "offline-fixture"}
        if path == "/api/sync":
            return {"records": []}
        if path == "/api/contributing":
            return dict(repo=params["repo"], ref="a" * 40, files=[], status="missing")
        if path == "/api/scan":
            assert params["repo"] == ISSUES[0]["repo"]
            quick = "quick" in params
            return {"scannedAt": now(), "issues": [{
                **ISSUES[0], "title": "Deferred verification" if quick else "Verified at scan",
                "pending": quick, "prs": None if quick else [], "discussion": None if quick else [],
            }]}
        return super().api(path, params)


def saved(page, label):
    # Wait for the actual IndexedDB transaction, not an arbitrary sleep before reload.
    page.wait_for_function("""async label => {
      const name = 'contriblens:recommendations'
      if (!(await indexedDB.databases()).some(db => db.name === name)) return false
      return await new Promise((resolve, reject) => {
        const open = indexedDB.open(name)
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const all = db.transaction('batches').objectStore('batches').getAll()
          all.onsuccess = () => resolve(all.result.some(row => row.feed.issues[0].title.includes(label)))
          all.onerror = () => reject(all.error)
          db.close()
        }
      })
    }""", arg=label)


def exercise(page, feed):
    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def discover():
        return page.expect_request(lambda request: urlsplit(request.url).path == "/api/discover")

    refresh = button("刷新 GitHub 推荐")
    accept = button("查看新推荐")
    titles = page.locator(".issue .row-body b")
    counts = page.locator(".feed-tabs b")
    stats = page.locator(".hero .stats")
    detail = page.locator(".detail h2")

    def reload_cached(label):
        with discover():
            page.reload(wait_until="domcontentloaded")
        expect(titles.first).to_contain_text(label)
        expect(stats).to_contain_text("缓存于")
        expect(refresh).to_be_disabled()
        # No response has been released. A blocking implementation cannot pass.
        assert len(feed.pending) == 1
        print(f"Cached list visible after {page.evaluate('Math.round(performance.now())')} ms while offline request is held")

    with discover():
        page.goto(ORIGIN, wait_until="domcontentloaded")
    expect(counts).to_have_text(["–", "–", "–"])
    expect(refresh).to_be_disabled()
    with discover():  # A scheduled retry from the app, not a refresh click.
        feed.deliver(batch("Initial", count=1, refreshing=True))
        expect(titles).to_have_count(1)
        expect(stats).to_contain_text("正在补全")
    expect(refresh).to_be_disabled()
    feed.deliver(batch("Ready"))
    expect(counts).to_have_text(["6", "3", "4"])
    expect(stats).not_to_contain_text("正在补全")
    saved(page, "Ready")

    reload_cached("Ready")
    feed.deliver(batch("Quiet"))
    expect(titles.first).to_contain_text("Quiet")
    expect(accept).to_have_count(0)
    expect(stats).to_contain_text("更新于")
    saved(page, "Quiet")

    reload_cached("Quiet")
    feed.deliver()  # Simulate a network outage rather than a made-up successful response.
    expect(page.locator(".feed-notice")).to_contain_text("保留上次结果")
    expect(titles.first).to_contain_text("Quiet")
    expect(refresh).to_be_enabled()

    # Opening the default preview directly also counts as reading this Issue.
    reload_cached("Quiet")
    page.locator(".policy-switch").click()
    expect(page.locator(".contributing")).to_contain_text("未发现指南")
    feed.deliver(batch("Guide"))
    expect(accept).to_be_visible()
    expect(detail).to_contain_text("Quiet")
    expect(page.locator(".policy-switch")).to_have_attribute("aria-expanded", "true")
    accept.click()
    saved(page, "Guide")

    reload_cached("Guide")
    page.locator(".issue").nth(1).click()
    page.locator(".issue").nth(3).click()
    selected = titles.nth(3).inner_text()
    expect(detail).to_have_text(selected)
    # Same repo, number, timestamp and count. Edited text alone can change which
    # Issue matches a filter, so a passive update must still wait for consent.
    feed.deliver(batch("Newer"))
    expect(accept).to_be_visible()
    expect(detail).to_have_text(selected)
    expect(counts).to_have_text(["6", "3", "4"])
    accept.click()
    expect(titles.first).to_contain_text("Newer")
    expect(accept).to_have_count(0)

    search = page.get_by_label("搜索 Issue", exact=True)
    search.fill("Trace")
    tab = page.locator(".feed-tabs button").nth(1)
    tab.click()
    expect(counts).to_have_text(["4", "3", "2"])
    expect(titles).to_have_count(3)
    with discover():
        refresh.click()
    expect(refresh).to_be_disabled()
    feed.deliver(batch("Manual"), manual=True)
    expect(titles.first).to_contain_text("Manual")
    expect(search).to_have_value("Trace")
    expect(tab).to_have_attribute("aria-pressed", "true")
    expect(counts).to_have_text(["4", "3", "2"])
    expect(accept).to_have_count(0)
    with discover():
        refresh.click()
    expect(refresh).to_be_disabled()
    feed.deliver(manual=True)
    expect(page.locator(".feed-notice")).to_contain_text("保留上次结果")
    expect(titles.first).to_contain_text("Manual")
    expect(tab).to_have_attribute("aria-pressed", "true")
    expect(search).to_have_value("Trace")
    assert not any(path == "/api/repo-stars" for path, _ in feed.calls)

    for full, expected in ((False, "Deferred verification"), (True, "Verified at scan")):
        page.locator(".navbar .scan").click()
        dialog = page.get_by_role("dialog")
        dialog.get_by_role("textbox").fill(ISSUES[0]["repo"])
        verify = dialog.get_by_role("checkbox", name="扫描时逐条核查讨论和关联 PR")
        expect(verify).not_to_be_checked()
        if full:
            verify.check()
        button("开始扫描").click()
        expect(titles).to_have_text([expected])
    assert [params for path, params in feed.calls if path == "/api/scan"] == [
        {"repo": ISSUES[0]["repo"], "quick": "1"}, {"repo": ISSUES[0]["repo"]},
    ]
    # Switch identity in the same browser. A second account must not inherit
    # the first account's warm batch or saved scan, even if the network fails.
    feed.user = "local-102"
    with discover():
        page.goto(ORIGIN, wait_until="domcontentloaded")
    expect(counts).to_have_text(["–", "–", "–"])
    feed.deliver()
    expect(page.get_by_text("暂时无法获取推荐", exact=True)).to_be_visible()
    expect(titles).to_have_count(0)
    assert not feed.pending


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "dist"
    expect.set_options(timeout=8000)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            feed = DeferredFeed(dist)
            page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
            page.set_default_timeout(12000)
            page.context.route("**/*", feed)
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            exercise(page, feed)
            assert not errors, errors
            assert not feed.unexpected, feed.unexpected
            print("PASS warm feed, offline recovery, protected selection, manual filters and both scan modes")
        finally:
            browser.close()
