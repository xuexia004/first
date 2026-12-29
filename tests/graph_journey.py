"""Offline Chromium regression for the Pi planner, graph and Markdown report.

Run after building with python -B tests/graph_journey.py [chromium] [dist].
Only the network is simulated. The application runs the real Pi and graph planner.
"""

from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from feed_desktop import ISSUES, ORIGIN, UPDATED, Offline

REF = "a" * 40
REPO = ISSUES[0]["repo"]
PROJECT = "https://github.com/" + REPO
TEST = "tests/test_tracing.py"


def symbol(key, name, path, line):
    return {"id": "function:" + key * 32, "name": name, "kind": "function", "path": path, "line": line}


ENTRY = symbol("1", "trace_request", "src/client.py", 10)
MIDDLE = symbol("2", "record_span", "src/tracing.py", 402)
LEAF = symbol("3", "commit_batch", "src/writer.py", 17)
CHAIN = [ENTRY, MIDDLE, LEAF]


class Graph(Offline):
    def __init__(self, dist, guide):
        super().__init__(dist)
        self.guide = guide
        self.posts = []
        self.pause = False
        self.pending = None
        self.fail = False

    def __call__(self, route):
        req = route.request
        if req.method != "POST" or req.url != ORIGIN + "/api/graph":
            return super().__call__(route)
        payload = req.post_data_json
        self.posts.append(payload)
        action = payload["action"]
        if action == "prepare":
            if self.pause:
                self.pending = route
                return
            return route.fulfill(json={"repo": REPO, "ref": REF, "files": 42, "nodes": 99, "edges": 103,
                                       "warnings": [], "cached": len(self.posts) > 1})
        if action == "search":
            # The next two definitions can only be discovered through inspect responses.
            return route.fulfill(json={"nodes": [ENTRY] if ENTRY["name"] in payload["terms"] else []})
        if action == "inspect":
            if self.fail:
                self.fail = False
                return route.fulfill(status=503, json={"error": "离线模拟索引读取失败"})
            i = next(i for i, node in enumerate(CHAIN) if node["id"] == payload["id"])
            node = dict(CHAIN[i], snippet="def " + CHAIN[i]["name"] + "():  # LOCAL-SNIPPET")
            return route.fulfill(json={
                "node": node, "callers": CHAIN[max(0, i - 1):i],
                "callees": CHAIN[i + 1:i + 2], "truncated": False,
            })
        self.unexpected.append(payload)
        route.abort()

    def api(self, path, params):
        if path == "/api/discover":
            return {"issues": ISSUES[:1], "fetchedAt": UPDATED, "partial": False}
        if path == "/api/context":
            return {"branch": "main", "ref": REF, "guide": self.guide, "truncated": False,
                    "paths": [n["path"] for n in CHAIN] + [TEST]}
        if path == "/api/related-prs":
            return {"items": [{"number": 29, "title": "Old tracing attempt", "state": "closed",
                               "url": PROJECT + "/pull/29"}], "incomplete": False}
        if path == "/api/file":
            name = params["path"]
            text = "\n" * 401 + "def record_span():" if name == MIDDLE["path"] else "def test_tracing():"
            if name == self.guide:
                text = "# Contribution policy\nWe do not accept external pull requests."
            return {"path": name, "content": text, "url": PROJECT + "/blob/" + REF + "/" + name}
        return super().api(path, params)


def exercise(browser, width, dist):
    fixture = Graph(dist, "CONTRIBUTING.md" if width < 640 else None)
    page = browser.new_page(viewport={"width": width, "height": 930}, reduced_motion="reduce")
    page.route("**/*", fixture)
    page.set_default_timeout(15000)
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))

    def button(label):
        return page.get_by_role("button", name=label, exact=True)

    def export():
        with page.expect_download() as download:
            button("导出报告").click()
        return download.value.path().read_text(encoding="utf-8")

    page.goto(ORIGIN)
    page.locator(".issue").first.click()
    button("核实并进入工作区").click()
    page.get_by_label("贡献步骤").get_by_role("button", name="源码调查").click()
    page.get_by_label("调查线索").fill(ENTRY["name"])
    assert not fixture.posts
    button("Pi 深度调查").click()
    focus = page.locator(".cg-focus")
    expect(focus).to_contain_text(ENTRY["name"])
    files = [params["path"] for path, params in fixture.calls if path == "/api/file"]
    if fixture.guide:
        assert files == [fixture.guide]
        expect(page.locator(".cg-guide")).to_contain_text("限制外部投稿")
        expect(page.locator(".cg-guide a")).to_have_attribute("href", f"{PROJECT}/blob/{REF}/{fixture.guide}#L2")
        page.locator(".cg-guide summary").click()
        expect(page.locator(".cg-guide details")).to_contain_text("We do not accept external pull requests")
    else:
        assert not files
    assert [x["id"] for x in fixture.posts if x["action"] == "inspect"] == [n["id"] for n in CHAIN]
    expect(page.locator(".cg-related a")).to_have_attribute("href", PROJECT + "/pull/29")
    expect(page.locator(".cg-related")).to_contain_text("已关闭")
    page.locator(".cg-trace summary").click()
    expect(page.locator(".cg-trace")).to_contain_text("追查定义 · 第 3 轮")
    expect(page.locator(".cg-trace [data-state=running]")).to_have_count(0)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    first = export()
    assert "静态调用关系" in first and "验证计划" in first and PROJECT + "/pull/29" in first
    assert "LOCAL-SNIPPET" not in first
    if fixture.guide:
        assert f"{PROJECT}/blob/{REF}/{fixture.guide}#L2" in first
    for n in CHAIN:
        assert f'{PROJECT}/blob/{REF}/{n["path"]}#L{n["line"]}' in first

    count = len(fixture.posts)
    page.reload()
    expect(focus).to_contain_text(ENTRY["name"])
    assert export() == first and len(fixture.posts) == count
    button("调用目标 record_span src/tracing.py:402").click()
    expect(focus).to_contain_text(MIDDLE["name"])
    expect(page.locator(".cg-evidence")).to_contain_text("def record_span()")
    button("查看源码").click()
    expect(page.locator(".source-lines .highlight-line")).to_contain_text("def record_span()")
    assert page.locator(".stage-panel header a").get_attribute("href").endswith(f"/{REF}/src/tracing.py#L402")
    page.locator(".cg-report summary").filter(has_text="候选测试文件").click()
    page.locator(".cg-test").filter(has_text=TEST).click()
    expect(page.locator(".source-lines .highlight-line")).to_contain_text("def test_tracing()")
    button("返回上个符号").click()
    expect(focus).to_contain_text(ENTRY["name"])
    button("调用目标 record_span src/tracing.py:402").click()

    # A failed or cancelled run cannot replace the last complete report.
    fixture.fail = True
    button("继续调查").click()
    expect(page.locator(".cg-failed")).to_contain_text("离线模拟索引读取失败")
    assert export() == first
    offset = len(fixture.posts)
    button("重试调查").click()
    expect(button("重新调查")).to_be_visible()
    expect(focus).to_contain_text(MIDDLE["name"])
    expect(page.locator(".cg-failed")).to_have_count(0)
    assert next(p["id"] for p in fixture.posts[offset:] if p["action"] == "inspect") == MIDDLE["id"]
    second = export()
    assert second != first
    fixture.pause = True
    with page.expect_request("**/api/graph"):
        button("重新调查").click()
    expect(page.locator(".cg-progress")).to_contain_text("准备索引")
    button("停止调查").click()
    expect(button("导出报告")).to_be_visible()
    fixture.pending.abort()
    assert export() == second
    button("收起报告").click()
    expect(focus).not_to_be_visible()
    button("展开报告").click()
    expect(focus).to_be_visible()
    assert all(p["repo"] == REPO and p["ref"] == REF for p in fixture.posts)
    assert all(params["ref"] == REF for path, params in fixture.calls if path == "/api/file")
    assert not errors and not fixture.unexpected, (errors, fixture.unexpected)
    page.close()
    print(f"PASS {width}px Pi graph traversal, line jumps, export, persistence, retry and cancellation")


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "dist"
    expect.set_options(timeout=15000)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else "/usr/bin/chromium")
        try:
            for width in (1440, 390):
                exercise(browser, width, dist)
        finally:
            browser.close()
