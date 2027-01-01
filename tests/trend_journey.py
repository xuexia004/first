"""Offline Chromium test for trend discovery and Star filters.

Usage: python -B tests/trend_journey.py [chromium_path] [dist_path]
"""

from pathlib import Path
import sys
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from feed_desktop import ISSUES, ORIGIN, UPDATED, Offline


class Fixture(Offline):
    def __init__(self, dist):
        super().__init__(dist)
        self.fail_once = {"/api/repositories", "/api/trends", "/api/search", "/api/repo-stars"}
        self.counts = {i["repo"]: n for i, n in zip(ISSUES, (0, 99, 100, 503, 1000, 1001, 0))}
        self.unknown = ISSUES[3]["repo"]

    def __call__(self, route):
        path = urlsplit(route.request.url).path
        if route.request.url.startswith(ORIGIN + "/") and path in self.fail_once:
            self.fail_once.remove(path)
            return route.fulfill(status=503, json={"error": "离线模拟服务中断"})
        return super().__call__(route)

    def api(self, path, params):
        if path == "/api/repositories":
            assert params["sort"] == "stars"
            page = int(params["page"])
            assert page in (1, 2)
            if "q" in params:
                assert params["q"] == "stars:100..999" and "stars" not in params
                stars = 830
            else:
                assert params["stars"] == "10000"
                stars = 22000
            items = [{"repo": f"ranking/project-{n + 1}", "language": params.get("language", "Go"),
                      "stars": stars - n, "forks": 123, "description": "A public repository.", "pushed": UPDATED}
                     for n in range((page - 1) * 12, page * 12)]
            return {"items": items, "partial": page == 2, "more": page == 1, "total": 24}
        if path == "/api/trends":
            days, metric = int(params["days"]), params["metric"]
            periods = 24 if days == 1 else days
            items = []
            repos = ["fixture/bulk", ISSUES[0]["repo"], "long-owner/" + "z" * 98]
            for i, (repo, actors) in enumerate(zip(repos, (1, 5, 24))):
                count = days * 100 + (50 if metric == "stars" else 0) - i
                items.append({"repo": repo, "url": "https://github.com/" + repo,
                              "count": count, "actors": actors, "bins": [0] * (periods - 1) + [count]})
            return {"days": days, "metric": metric, "items": items, "stale": days == 30,
                    "startAt": "2026-02-01T12:00:00Z", "endAt": UPDATED, "fetchedAt": UPDATED}
        if path == "/api/discover":
            return {"issues": ISSUES[:6], "fetchedAt": UPDATED, "partial": False}
        if path == "/api/star-repos":
            assert params["minStars"] == "10000"
            return {"items": [{"repo": "sample/large", "language": "Python", "stars": 35000}],
                    "incomplete": False}
        if path == "/api/repo-stars":
            repos = params["repos"].split(",")
            return {"stars": {name: self.counts[name] for name in repos if name != self.unknown}}
        if path == "/api/search":
            if params["q"] == "repo:fixture/project-1":
                issues = ISSUES[:1]
            elif params["q"] == "repo:ranking/project-1":
                issues = []
            elif params["q"] == "Trace":
                # The first issue has a verified linked PR. Keep a second
                # zero-star repo in the candidate tab for the sort checks.
                issues = ISSUES[:7]
            else:
                return None
            return {"issues": issues, "query": params["q"], "incomplete": False,
                    "total": len(issues), "scannedAt": UPDATED}
        if path == "/api/repository":
            return {**super().api(path, params), "stars": self.counts[params["repo"]]}
        return super().api(path, params)


def exercise(page, fixture):
    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def fits():
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), page.url
        dialog = page.locator("dialog[open]")
        if dialog.count():
            assert dialog.evaluate("d => d.scrollWidth <= d.clientWidth"), "Overflowing dialog"

    page.goto(ORIGIN)
    titles = page.locator(".issue .row-body b")
    expect(titles).to_have_count(6)
    assert not any(path == "/api/repo-stars" for path, _ in fixture.calls)
    button("GitHub 热榜").click()
    expect(page.locator(".trend-wait")).to_contain_text("离线模拟服务中断")
    button("重试").click()
    rows = page.locator(".trend-board tbody tr")
    expect(rows).to_have_count(12)
    expect(button("Star 总榜")).to_have_attribute("aria-pressed", "true")
    expect(rows.first.locator(".trend-total")).to_have_text("22,000")
    expect(rows.first.locator(".trend-forks")).to_have_text("123")
    expect(rows.first.locator("a")).to_have_attribute("href", "https://github.com/ranking/project-1")
    fits()
    button("下一页").click()
    expect(rows.first.locator(".trend-index")).to_have_text("13")
    expect(page.locator(".trend-info")).to_contain_text("部分结果")
    page.get_by_label("热榜语言").select_option("Python")
    expect(rows.first.locator(".trend-language")).to_have_text("Python")
    expect(rows.first.locator(".trend-index")).to_have_text("01")
    page.get_by_label("热榜 Star 范围").select_option("100..999")
    expect(rows.first.locator(".trend-total")).to_have_text("830")
    before = len(fixture.calls)
    page.reload()
    expect(rows.first.locator(".trend-total")).to_have_text("830")
    expect(rows.first.locator(".trend-language")).to_have_text("Python")
    assert not any(path in ("/api/repositories", "/api/repo-stars") for path, _ in fixture.calls[before:])
    find_top = button("查看 ranking/project-1 的开放 Issue")
    find_top.click()
    expect(page.locator(".trend-error")).to_contain_text("离线模拟服务中断")
    find_top.click()
    expect(page.locator(".trend-error")).to_contain_text("暂未查到开放的 Issue")
    expect(rows).to_have_count(12)
    fixture.fail_once.add("/api/search")
    button("新建 Issue").click()
    expect(page.locator(".trend-wait")).to_contain_text("离线模拟服务中断")
    button("重试").click()
    expect(rows).to_have_count(2)
    expect(button("近一周")).to_have_attribute("aria-pressed", "true")
    multi = page.get_by_role("checkbox", name="至少 5 个账号参与")
    expect(multi).to_be_checked()
    multi.uncheck()
    expect(rows).to_have_count(3)
    expect(rows.first).to_contain_text("fixture/bulk")
    multi.check()
    expect(rows.first.locator("a")).to_have_attribute("href", "https://github.com/fixture/project-1")
    for metric, extra in (("新建 Issue", 0), ("新增 Star", 50)):
        button(metric).click()
        for days, label in ((7, "近一周"), (1, "近一天"), (30, "近一月")):
            button(label).click()
            expect(rows.first.locator(".trend-total")).to_have_text(f"{days * 100 + extra - 1:,}")
            expect(rows.first.locator(".trend-bars rect")).to_have_count(24 if days == 1 else days)
            expect(page.locator(".trend-info strong")).to_have_count(int(days == 30))
            fits()
    assert {(p["days"], p["metric"]) for path, p in fixture.calls if path == "/api/trends"} == {
        (days, metric) for days in ("1", "7", "30") for metric in ("issues", "stars")
    }
    find = button("查看 fixture/project-1 的开放 Issue")
    find.click()
    expect(page.locator(".trend-error")).to_contain_text("离线模拟服务中断")
    find.click()
    expect(titles).to_have_text(["Trace sample 1"])
    expect(page.locator(".query-edit")).to_have_text("repo:fixture/project-1")
    fits()
    button("返回热榜").click()
    expect(button("新增 Star")).to_have_attribute("aria-pressed", "true")
    expect(button("近一月")).to_have_attribute("aria-pressed", "true")
    expect(rows.first.locator(".trend-total")).to_have_text("3,049")
    find.click()
    page.locator(".issue").first.click()
    button("核实并进入工作区").click()
    expect(page.locator(".story-summary")).to_contain_text("GitHub 热榜")
    button("返回列表").click()
    button("返回推荐").click()
    expect(titles).to_have_count(6)

    # Inclusive thresholds, invalid bounds, a transient failure, and one missing count.
    button("GitHub 搜索").click()
    button("重置").click()
    button("10k+").click()
    button("先按 Star 找仓库").click()
    expect(page.locator(".repo-choices")).to_contain_text("35,000")
    fits()
    button("选择仓库 sample/large").click()
    expect(page.locator("#github-query")).to_have_value("repo:sample/large")
    expect(button("搜索 Issue")).to_be_enabled()
    button("重置").click()
    page.locator("#github-query").fill("Trace")
    minimum = page.get_by_label("最低 Star 数", exact=True)
    maximum = page.get_by_label("最高 Star 数", exact=True)
    minimum.fill("1e3")
    expect(button("搜索 Issue")).to_be_disabled()
    minimum.fill("100")
    maximum.fill("10")
    expect(button("搜索 Issue")).to_be_disabled()
    expect(page.locator(".star-field")).to_contain_text("最低 Star 数不能高于最高值")
    maximum.fill("1000")
    fits()
    button("搜索 Issue").click()
    status = page.locator(".star-status")
    expect(status).to_contain_text("离线模拟服务中断")
    button("重试").click()
    expect(status).to_contain_text("1 个仓库的 Star 数未知")
    expect(page.locator(".issue .star-value")).to_have_count(0)
    assert sorted(titles.all_text_contents()) == ["Trace sample 3", "Trace sample 5"]
    fits()
    missing, fixture.unknown = fixture.unknown, None
    button("重试").click()
    expect(titles).to_have_count(3)
    assert [params["repos"] for path, params in fixture.calls if path == "/api/repo-stars"][-1] == missing
    sort = page.get_by_label("排序", exact=True)
    sort.select_option("stars")
    expect(titles).to_have_text(["Trace sample 5", "Trace sample 4", "Trace sample 3"])
    expect(page.locator(".issue .star-value")).to_have_count(0)
    button("清除 Star 条件").click()
    expect(status).to_have_count(0)
    expect(titles).to_have_count(6)
    button("已有相关工作 1").click()
    expect(titles).to_have_text(["Trace sample 1"])
    button("候选任务 6").click()
    expect(titles).to_have_count(6)
    button("筛选").click()
    minimum.fill("-1")
    expect(button("应用筛选")).to_be_disabled()
    button("1k+").click()
    expect(minimum).to_have_value("1000")
    fits()
    button("应用筛选").click()
    expect(titles).to_have_count(2)
    assert sorted(titles.all_text_contents()) == ["Trace sample 5", "Trace sample 6"]
    button("清除 Star 条件").click()
    button("筛选").click()
    maximum.fill("0")
    button("应用筛选").click()
    expect(titles).to_have_text(["Trace sample 7"])
    fits()

    # Sort alone must keep unknowns visible below confirmed zero-Star projects.
    button("清除 Star 条件").click()
    fixture.unknown = missing
    page.reload()
    expect(titles).to_have_count(6)
    sort.select_option("stars")
    expect(status).to_contain_text("排在末尾")
    expect(titles).to_have_text([f"Trace sample {n}" for n in (6, 5, 3, 2, 7, 4)])
    fits()


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "dist"
    expect.set_options(timeout=15000)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        try:
            for width in (320, 1280):
                fixture = Fixture(dist)
                page = browser.new_page(viewport={"width": width, "height": 844}, reduced_motion="reduce",
                                        is_mobile=width < 800, has_touch=width < 800)
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.route("**/*", fixture)
                try:
                    exercise(page, fixture)
                    assert not errors, errors
                    assert not fixture.unexpected, fixture.unexpected
                    print("PASS", width, "trend controls, search, provenance, Star ranges, retries and sorting")
                finally:
                    page.close()
        finally:
            browser.close()
