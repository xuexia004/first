"""Desktop cover, simultaneous heatmaps and inline news filters without remote traffic."""
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from feed_desktop import Offline, ORIGIN, ISSUES, UPDATED


class Home(Offline):
    def api(self, path, params):
        if path == "/api/news":
            sources = [dict(name=f"source{i}", state="ok") for i in range(2)]
            items = [dict(title=f"story {i}", url=f"https://example.org/{params['topic']}/{i}",
                          source=f"source{i % 2}", published=UPDATED) for i in range(10)]
            return dict(items=items, sources=sources)
        if path == "/api/search":
            assert params["q"] == "repo:owner/project"
            return dict(query=params["q"], issues=ISSUES[:2], total=2, incomplete=False, scannedAt=UPDATED)
        if path == "/api/repositories":
            assert params["q"] == "owner"
            return dict(items=[dict(repo="owner/project", stars=4, forks=0, language="Python",
                                    description="example", pushed=UPDATED)], total=1, more=False)
        return super().api(path, params)


def exercise(page, backend):
    page.context.route("**/*", backend)
    page.goto(ORIGIN)
    page.locator(".issue").first.wait_for()
    maps = page.locator(".heat-cells")
    expect(maps).to_have_count(2)
    assert maps.first.bounding_box()["y"] == maps.last.bounding_box()["y"]
    for m in maps.all():
        assert m.bounding_box()["width"] > 450 and m.bounding_box()["height"] > 90
        expect(m.locator("i")).to_have_count(168)
    news = page.locator(".news-desk")
    assert news.bounding_box()["y"] >= page.locator(".grid").bounding_box()["y"] + page.locator(".grid").bounding_box()["height"]
    page.locator(".news-jump").click()
    expect(news).to_be_focused()
    expect(news.locator(".headline-list a")).to_have_count(20)
    expect(news.locator(".board-head").first).to_be_in_viewport()
    expect(news.locator(".headline-list a").first).to_be_in_viewport()
    assert news.locator(".news-sources").first.bounding_box()["height"] < 96
    news.locator(".bulletin").first.get_by_role("button", name="source0").click()
    expect(news.locator(".headline-list a")).to_have_count(15)
    page.locator(".board-fold").click()
    expect(maps).to_have_count(0)
    expect(news.locator(".headline-list a")).to_have_count(15)
    scope = page.get_by_label("搜索范围", exact=True)
    field = page.get_by_label("主图搜索", exact=True)
    scope.select_option("repos")
    field.fill("owner")
    field.press("Enter")
    expect(page.locator(".repo-hits a")).to_have_text("owner/project")
    page.keyboard.press("Escape")
    scope.select_option("issues")
    field.fill("owner/project")
    field.press("Enter")
    expect(page.locator("h1")).to_have_text("GitHub 搜索结果")
    expect(page.locator(".issue")).to_have_count(2)
    assert not backend.unexpected, backend.unexpected


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "dist"
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        for w in (1280, 1440):
            page = browser.new_page(viewport={"width": w, "height": 900})
            exercise(page, Home(dist))
            page.context.close()
            print(f"PASS {w} cover, both maps, both feeds, source filters and both search modes")
        browser.close()
