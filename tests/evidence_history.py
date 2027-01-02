"""Returning to a search/scan and bookmarking must not roll back workspace evidence."""
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from feed_desktop import ISSUES, ORIGIN, UPDATED
from search_journey import Search


class History(Search):
    linked = False

    def api(self, path, params):
        if path == "/api/scan":
            return {"issues": ISSUES[:1], "scannedAt": UPDATED}
        data = super().api(path, params)
        if not self.linked:
            if path == "/api/evidence":
                data["prs"] = []
            elif path == "/api/issue-status":
                data["events"] = [e for e in data["events"] if e["kind"] != "cross-referenced"]
        return data


def exercise(browser, dist, scan):
    fixture = History(dist)
    page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
    page.set_default_timeout(8000)
    page.route("**/*", fixture)
    page.goto(ORIGIN)

    def click(name):
        page.get_by_role("button", name=name, exact=True).click()

    def verify():
        for label in ("Issue 原文", "负责人和关联 PR", "近期讨论"):
            panel = page.locator(".evidence-list .disclosure").filter(has_text=label)
            if panel.get_attribute("aria-expanded") != "true":
                panel.click()
            page.get_by_role("checkbox", name="我已核对 " + label).check()
        expect(page.locator(".progress")).to_contain_text("3 / 3")

    def export():
        with page.expect_download() as download:
            click("导出记录")
        return download.value.path().read_text(encoding="utf-8")

    if scan:
        click("扫描仓库")
        page.get_by_placeholder("owner/repository 或 GitHub 仓库网址").fill(ISSUES[0]["repo"])
        click("开始扫描")
    else:
        page.get_by_label("主图搜索").fill(ISSUES[0]["repo"])
        click("开始检索")
        expect(page.locator("h1")).to_have_text("GitHub 搜索结果")
    expect(page.locator(".entry")).to_have_count(1)
    click("核实并进入工作区")
    verify()
    fixture.linked = True
    # The PR appears without any update to the issue timestamp. The search
    # route sees it first in the timeline, the scan route uses manual refresh.
    click("刷新证据" if scan else "刷新动态")
    expect(page.locator(".progress")).to_contain_text("0 / 3")
    expect(page.locator(".evidence-list")).to_contain_text("发现 1 个关联 PR")
    verify()
    assert "#72" in export()
    if scan:
        page.go_back()
    else:
        click("返回列表")
    expect(page.locator(".entry")).to_have_count(1)
    preview = page.locator(".detail")
    linked = "发现 1 个关联 PR" in preview.inner_text()
    save = page.locator(".entry .save")
    save.click()
    save.click()
    save.click()
    click("我的收藏")
    page.locator(".detail button.primary").click()
    expect(page.locator(".progress")).to_contain_text("3 / 3")
    page.reload()
    expect(page.locator(".progress")).to_contain_text("3 / 3")
    preserved = "#72" in export()
    calls = sum(path == "/api/evidence" for path, _ in fixture.calls)
    print("scan" if scan else "search", "list shows PR:", linked, "export keeps #72:", preserved,
          "evidence requests:", calls, flush=True)
    assert linked and preserved and calls == 2
    expect(page.locator(".evidence-list")).to_contain_text("发现 1 个关联 PR")
    click("发现 Issue")
    expect(page.locator(".detail")).to_contain_text("发现 1 个关联 PR")
    page.reload()
    expect(page.locator(".detail")).to_contain_text("发现 1 个关联 PR")
    page.locator(".detail button.primary").click()
    fixture.linked = False
    click("刷新证据")
    expect(page.locator(".progress")).to_contain_text("0 / 3")
    assert "#72" not in export()
    assert not fixture.unexpected, fixture.unexpected
    page.close()


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "dist"
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else "/usr/bin/chromium")
        try:
            for scan in (False, True):
                exercise(browser, dist, scan)
        finally:
            browser.close()
