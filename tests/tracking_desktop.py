"""Guard against delayed GitHub responses in both PR refresh paths (offline)."""
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from workflow_desktop import Workflow, ROOT, ORIGIN


class Delayed(Workflow):
    old = False

    def api(self, path, params):
        result = super().api(path, params)
        if path == "/api/pr":
            result.update(state="open" if self.old else "merged", comments=0 if self.old else 3,
                          updatedAt="2026-01-01T00:00:00Z" if self.old else "2026-02-01T00:00:00Z", reviews=[])
        return result


def exercise(page, fixture):
    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    page.context.route("**/*", fixture)
    page.set_default_timeout(15000)
    page.goto(ORIGIN + "/")
    button("核实并进入工作区").click()
    page.get_by_label("贡献步骤").get_by_role("button", name="PR 与跟进").click()
    page.get_by_label("PR 链接或编号").fill("42")
    button("关联 PR").click()
    record = page.locator(".pr-record")
    expect(record).to_contain_text("3 条评论")
    expect(page.locator(".pr-status")).to_have_text("已合并")
    original = record.locator("p").first.inner_text()
    fixture.old = True
    button("刷新状态").click()
    expect(page.locator(".workspace")).to_contain_text("GitHub 返回旧状态")
    button("Pi Agent 助手").click()
    page.get_by_label("助手模式").select_option("guided")
    field = page.get_by_label("向 Pi 提问")
    field.fill("跟进 PR #42")
    field.press("Enter")
    expect(page.locator(".pi-answer").last).to_contain_text("GitHub 返回旧状态")
    expect(button("在工作区跟进")).to_have_count(0)
    button("关闭助手").click()
    page.reload()
    expect(page.locator(".pr-status")).to_have_text("已合并")
    expect(record.locator("p").first).to_have_text(original)
    button("进行中").click()
    expect(page.get_by_text("还没有进行中的 Issue")).to_be_visible()
    expect(page.locator(".task-row")).to_have_count(0)
    assert not fixture.unexpected, fixture.unexpected


if __name__ == "__main__":
    dist = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "dist"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else "/usr/bin/chromium")
        try:
            exercise(browser.new_page(viewport={"width": 1620, "height": 940}, reduced_motion="reduce"), Delayed(dist))
            print("PASS merged PR, comments and date preserved after manual and Pi refresh")
        finally:
            browser.close()
