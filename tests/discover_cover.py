"""Desktop cover, simultaneous heatmaps and inline news filters without remote traffic."""
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from feed_desktop import Offline, ORIGIN, ISSUES, UPDATED


class Home(Offline):
    def api(self, path, params):
        if path == "/api/news":
            now = datetime.now(timezone.utc)
            sources = [dict(name=f"source{i}", state="ok") for i in range(3)]
            items = [dict(title=f"story {i} " + "超长标题" * 25, url=f"https://example.org/{params['topic']}/{i}",
                          source=f"source{i % 2}", published=(now - timedelta(hours=i+1)).isoformat()) for i in range(15)]
            items.append(dict(items[0], title="expired", published=(now - timedelta(days=8)).isoformat()))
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
    page.emulate_media(reduced_motion="no-preference")
    cover = page.locator(".discover-cover")
    field = page.get_by_label("主图搜索", exact=True)
    box = field.bounding_box()
    layers = cover.locator(".cover-scene span")
    expect(layers).to_have_count(3)
    cover.hover(position={"x": 12, "y": 16})
    page.wait_for_function("""() => {
      const x = Array.from(document.querySelectorAll('.cover-scene span'),
        el => new DOMMatrixReadOnly(getComputedStyle(el).transform).m41)
      return x[2] > 10 && x[2] > x[1] && x[1] > x[0] && x[0] > 0
    }""", timeout=3500)
    assert field.bounding_box() == box
    page.emulate_media(reduced_motion="reduce")
    expect(layers.last).to_have_css("transform", "none")
    assert field.bounding_box() == box
    maps = page.locator(".heat-cells")
    expect(maps).to_have_count(2)
    assert maps.first.bounding_box()["y"] == maps.last.bounding_box()["y"]
    for m in maps.all():
        assert m.bounding_box()["width"] > 450 and m.bounding_box()["height"] > 90
        expect(m.locator("i")).to_have_count(168)
    expect(maps.first).to_have_attribute("aria-label", re.compile("每格 1 小时"))
    cell = maps.first.locator("i").first
    cell.hover()
    tip = page.get_by_role("tooltip")
    expect(tip).to_be_in_viewport(ratio=1)
    expect(tip).to_contain_text("未采集到更新")
    page.keyboard.press("Escape")
    expect(tip).to_have_count(0)
    cell.focus()
    page.keyboard.press("ArrowRight")
    expect(maps.first.locator("i").nth(1)).to_be_focused()
    expect(tip).to_be_in_viewport(ratio=1)
    news = page.locator(".news-desk")
    assert news.bounding_box()["y"] >= page.locator(".grid").bounding_box()["y"] + page.locator(".grid").bounding_box()["height"]
    page.locator(".news-jump").click()
    expect(news).to_be_focused()
    expect(news.locator(".headline-list a")).to_have_count(12)
    expect(news.locator(".board-head").first).to_be_in_viewport()
    expect(news.locator(".headline-list a").first).to_be_in_viewport()
    assert news.locator(".news-sources").first.bounding_box()["height"] < 96
    left = news.locator(".bulletin").first
    right = news.locator(".bulletin").last
    height = news.bounding_box()["height"]
    assert height < 600
    next_page = left.get_by_role("button", name="开源动态下一页")
    next_page.click()
    expect(left.locator(".headline-list a").first).to_contain_text("story 6 ")
    expect(right.locator(".headline-list a").first).to_contain_text("story 0 ")
    next_page.click()
    expect(next_page).to_be_disabled()
    expect(left.locator(".headline-list a")).to_have_count(3)
    expect(left).not_to_contain_text("expired")
    left.locator(".headline-list a").first.hover()
    expect(tip).to_contain_text("story 12")
    expect(tip).to_be_in_viewport(ratio=1)
    assert news.bounding_box()["height"] == height
    left.get_by_role("button", name="source2").click()
    expect(left).to_contain_text("近 7 天暂无资讯")
    assert news.bounding_box()["height"] == height
    left.get_by_role("button", name="source0").click()
    expect(left.locator(".news-pages")).to_contain_text("1–6 / 8 条")
    next_page.click()
    expect(left.locator(".headline-list a")).to_have_count(2)
    expect(right.locator(".headline-list a")).to_have_count(6)
    assert news.bounding_box()["height"] == height
    page.locator(".board-fold").click()
    expect(maps).to_have_count(0)
    expect(left.locator(".news-pages")).to_contain_text("7–8 / 8 条")
    scope = page.get_by_label("搜索范围", exact=True)
    expect(scope).to_have_class("picker-input")
    scope.click()
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Enter")
    field.fill("owner")
    field.press("Enter")
    expect(page.locator(".repo-hits a")).to_have_text("owner/project")
    page.keyboard.press("Escape")
    scope.click()
    page.keyboard.press("ArrowUp")
    page.keyboard.press("Enter")
    field.fill("owner/project")
    field.press("Enter")
    expect(page.locator("h1")).to_have_text("GitHub 搜索结果")
    expect(page.locator(".issue")).to_have_count(2)
    assert not backend.unexpected, backend.unexpected


class Hourly(Offline):
    def api(self, path, params):
        if path == "/api/discover":
            stamp = self.now.isoformat()
            return dict(issues=[dict(i, updatedAt=stamp) for i in ISSUES[:self.size]],
                        fetchedAt=stamp, partial=False)
        return super().api(path, params)


def hourly_reload(page, backend):
    page.context.route("**/*", backend)
    # Switch batches twice, once in the same hour and once across an hour boundary.
    for minutes, size, expected in [(10, 4, [0, 4]), (40, 6, [0, 4]), (70, 3, [4, 3])]:
        backend.now = datetime(2026, 3, 2, 12, tzinfo=timezone.utc) + timedelta(minutes=minutes)
        backend.size = size
        page.clock.set_fixed_time(backend.now)
        page.goto(ORIGIN)
        expect(page.locator(".issue")).to_have_count(size)
        page.wait_for_function("""expected => {
          const key = Object.keys(localStorage).find(k => k.includes(':heat:hourly:'))
          if (!key) return false
          const counts = JSON.parse(localStorage[key]).counts
          return counts.length === 168 && expected.every((n, i) => n === counts[i + 166])
        }""", arg=expected, timeout=4000)
        expect(page.locator(".heat-cells").first.locator("i").last).to_have_attribute(
            "aria-label", re.compile(f"· {expected[1]} 条推荐更新"))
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
        page = browser.new_page(timezone_id="UTC")
        hourly_reload(page, Hourly(dist))
        print("PASS hourly heat survives reloads, ignores same-hour changes and rolls forward")
        browser.close()
