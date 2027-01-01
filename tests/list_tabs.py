"""Keep discovery history per browser tab even when the default changes elsewhere."""
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from search_journey import ORIGIN, Search


def exercise(browser, dist):
    fixture = Search(dist)
    context = browser.new_context(viewport={"width": 1440, "height": 960}, reduced_motion="reduce")
    context.route("**/*", fixture)

    def tab(suffix=""):
        page = context.new_page()
        page.set_default_timeout(10000)
        page.goto(ORIGIN + "/" + suffix)
        return page

    def click(page, label):
        page.get_by_role("button", name=label, exact=True).click()

    def verify_search(page):
        expect(page.locator("h1")).to_have_text("GitHub 搜索结果")
        expect(page.locator(".query-edit")).to_contain_text("repo:fixture/project-1")
        expect(page.locator(".entry")).to_contain_text("Timeout after retry")
        expect(page.locator(".demo-mark")).to_have_count(0)

    a = tab()
    a.get_by_label("主图搜索").fill("fixture/project-1")
    click(a, "开始检索")
    verify_search(a)
    a.reload()
    verify_search(a)
    b = tab()
    verify_search(b)
    click(b, "演示练习")
    expect(b.locator(".demo-mark").first).to_be_visible()
    a.reload()
    verify_search(a)
    b.reload()
    expect(b.locator(".demo-mark").first).to_be_visible()
    click(a, "我的收藏")
    a.go_back()
    verify_search(a)
    b.go_back()
    verify_search(b)
    b.go_forward()
    expect(b.locator(".demo-mark").first).to_be_visible()
    a.go_forward()
    expect(a.locator("h1")).to_have_text("我的收藏")
    a.go_back()
    verify_search(a)
    expect(tab().locator(".demo-mark").first).to_be_visible()
    expect(tab("?demo=1").locator(".demo-mark").first).to_be_visible()
    print("PASS independent reload, explicit demo link, new tab default, back and forward")

    # Simulate storage eviction in this throwaway browser. A newer last search
    # in another tab must not be combined with this entry's old filters.
    a.evaluate("sessionStorage.clear()")
    a.reload()
    expect(a.get_by_label("主图搜索")).to_be_visible()
    expect(a.locator(".query-edit")).to_have_count(0)
    expect(a.locator(".demo-mark")).to_have_count(0)
    print("PASS expired scan falls back to discovery")

    # At startup an entry owned by a previous login cannot restore its scan
    # or fall through to the demo default from a different tab.
    b.go_back()
    verify_search(b)
    b.add_init_script("history.replaceState({...history.state, owner: 'other'}, '')")
    b.reload()
    expect(b.get_by_label("主图搜索")).to_be_visible()
    expect(b.locator(".query-edit")).to_have_count(0)
    expect(b.locator(".demo-mark")).to_have_count(0)
    assert not fixture.unexpected, fixture.unexpected
    context.close()
    print("PASS entry from another account falls back to discovery")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else "/usr/bin/chromium")
        try:
            exercise(browser, Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "dist")
        finally:
            browser.close()
