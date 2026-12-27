"""Offline axe and keyboard smoke test. Pass a local axe-core 4.11.1 axe.min.js file.

After npm run build: python tests/contrast.py path/to/axe.min.js [--chromium /usr/bin/chromium]
The test dependency is injected only into the offline browser, never into shipped assets.
"""

import argparse
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from feed_desktop import Offline, ORIGIN

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from lab import run_lab


AUDIT = """async () => {
  const result = await axe.run({
    runOnly: ['color-contrast', 'link-in-text-block', 'button-name', 'select-name',
              'label', 'aria-dialog-name', 'aria-allowed-attr']
  })
  return {
    failures: result.violations.flatMap(v => v.nodes.map(n => [v.id, n.target, n.failureSummary])),
    incomplete: result.incomplete.reduce((sum, rule) => sum + rule.nodes.length, 0)
  }
}"""


def check_focus(page, target):
    """Move by keyboard to trigger :focus-visible, including the wrapper of invisible selects."""
    target.focus()
    page.keyboard.press("Shift+Tab")
    page.keyboard.press("Tab")
    expect(target).to_be_focused()
    assert target.evaluate("""el => {
      const ring = el.closest('.input, .picker, .pi-base form') || el
      const style = getComputedStyle(ring)
      return style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) >= 2 &&
        style.opacity === '1' && style.outlineColor !== 'transparent'
    }"""), target


def exercise(page, args):
    offline = Offline(args.dist)
    page.context.route("**/*", offline)
    page.route("**/api/assistant", lambda route: route.fulfill(json={"model": "Offline"}))
    page.route("**/api/lab", lambda route: route.fulfill(json=run_lab(route.request.post_data_json)))
    page.set_default_timeout(15000)
    page.goto(ORIGIN + "/")
    page.add_script_tag(path=args.axe)
    failures, checks = [], []

    def audit(name):
        page.mouse.move(0, 0)
        page.evaluate("document.fonts.ready")
        result = page.evaluate(AUDIT)
        failures.extend((name, issue) for issue in result["failures"])
        checks.append(name)
        print(f"{name}: {len(result['failures'])} violations, {result['incomplete']} manual checks", flush=True)

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def step(name):
        page.get_by_label("贡献步骤").get_by_role("button", name=name).click()

    page.locator(".repo-metrics").wait_for()
    audit("推荐")
    check_focus(page, page.get_by_label("搜索 Issue", exact=True))
    check_focus(page, page.get_by_role("combobox", name="排序"))
    check_focus(page, page.locator(".issue").first)
    button("核实并进入工作区").click()
    page.locator("#thread ol").wait_for()
    audit("讨论")
    button("发现 Issue").click()
    button("演示练习").click()
    page.locator(".tabs b").first.wait_for()
    audit("演示")
    for title in ("筛选", "GitHub 搜索", "扫描仓库"):
        button(title).click()
        audit(title)
        button("关闭").click()

    button("Pi Agent 助手").click()
    page.locator(".pi-intro").wait_for()
    check_focus(page, page.get_by_label("向 Pi 提问"))
    audit("Pi")
    button("关闭助手").click()
    opener = page.locator(".pi-toggle")
    expect(opener).to_be_focused()
    page.set_viewport_size({"width": 390, "height": 844})
    opener.click()
    modal = page.locator("dialog.pi-shell:modal")
    expect(modal).to_be_visible()
    expect(button("关闭助手")).to_be_focused()
    opener.evaluate("el => el.focus()")
    expect(button("关闭助手")).to_be_focused()  # background should remain inert
    audit("手机 Pi")
    search = button("打开搜索条件")
    search.click()
    expect(page.locator("dialog:has(.github-search):modal")).to_be_visible()
    page.keyboard.press("Escape")
    expect(modal).to_be_visible()
    expect(search).to_be_focused()
    page.keyboard.press("Escape")
    expect(opener).to_be_focused()
    page.set_viewport_size({"width": 1440, "height": 930})
    button("个人空间").click()
    for title in ("个人资料", "推荐偏好", "账户与同步"):
        button(title).click()
        audit(title)
    button("发现 Issue").click()
    page.get_by_label("搜索 Issue").fill("#218")
    button("进入贡献工作区").click()
    check_focus(page, page.locator(".evidence input").first)
    audit("核对")
    step("源码调查")
    button("载入演示文件").click()
    page.locator(".source-lines").wait_for()
    audit("源码调查")
    step("复现与修改")
    button("运行原文检查").click()
    page.locator(".log.before").wait_for()
    button("采用示例修改").click()
    button("生成补丁并检查").click()
    page.locator(".diff").wait_for()
    audit("复现与修改")
    step("回归验证")
    audit("回归验证")
    step("PR 与跟进")
    audit("PR 与跟进")
    for title in ("进行中", "贡献记录"):
        button(title).click()
        audit(title)
    for filename in ("404.html", "privacy.html", "terms.html"):
        page.goto(ORIGIN + "/" + filename)
        page.add_script_tag(path=args.axe)
        audit(filename)
    assert not offline.unexpected, offline.unexpected
    assert not failures, failures
    print(f"Passed {len(checks)} views and keyboard focus checks")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("axe", type=Path)
    parser.add_argument("--dist", type=Path, default=ROOT / "dist")
    parser.add_argument("--chromium", default="/usr/bin/chromium")
    options = parser.parse_args()
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=options.chromium)
        try:
            exercise(browser.new_page(viewport={"width": 1440, "height": 930}, reduced_motion="reduce"), options)
        finally:
            browser.close()
