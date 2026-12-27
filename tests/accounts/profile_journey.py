"""Verify Personal Space, guest privacy, cross-device edits and account isolation."""
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from journey import button, leave_space, login, logout, space, start, stored
from run_journey import running


def exercise(browser, url, output):
    output.mkdir(parents=True, exist_ok=True)
    first = browser.new_page(viewport={"width": 1440, "height": 900})
    second = browser.new_page(viewport={"width": 1024, "height": 768})
    errors = []
    for page in first, second:
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.set_default_timeout(10000)
        start(page, url)

    try:
        guest = space(first)
        guest.get_by_label("显示名称").fill("Guest")
        button(guest, "保存资料").click()
        leave_space(first)
        first.reload()
        expect(space(first).get_by_label("显示名称")).to_have_value("Guest")
        alice = login(first, url, "Alice")
        profile = space(first)
        expect(profile.get_by_label("显示名称")).to_have_value("")
        profile.get_by_label("显示名称").fill("小雪")
        profile.get_by_label("个人简介").fill("AI Agent 与开源协作")
        button(profile, "保存资料").click()
        stored(first, url, alice, wait_for="小雪")

        prefs = space(first, "推荐偏好")
        for tag in ["首次贡献", "半天", "Go"]:
            button(prefs, tag).click()
        prefs.get_by_label("其他技术栈").fill("React")
        button(prefs, "添加").click()
        button(prefs, "保存偏好").click()
        rows = stored(first, url, alice, wait_for="React")
        data, = [r["value"] for r in rows if r["kind"] == "profile"]
        assert data["displayName"] == "小雪" and data["bio"] == "AI Agent 与开源协作"
        assert data["experience"] == "beginner" and data["timeBudget"] == "medium"

        other = login(second, url, "Alice")
        panel = space(second)
        expect(panel.get_by_label("显示名称")).to_have_value("小雪")
        expect(panel.get_by_label("个人简介")).to_have_value("AI Agent 与开源协作")
        for section in ["个人资料", "推荐偏好", "账户与同步"]:
            space(second, section)
            assert second.evaluate("document.body.scrollWidth <= innerWidth")
            if section == "推荐偏好":
                for tag in ["首次贡献", "半天", "Go", "React"]:
                    expect(button(panel, tag)).to_have_attribute("aria-pressed", "true")
                second.screenshot(path=output / "preferences-1024.png", full_page=True, animations="disabled")

        # A poll must not replace unsaved fields, even when both devices are online.
        space(first).get_by_label("显示名称").fill("正在编辑")
        space(second).get_by_label("显示名称").fill("Alice 云端")
        button(panel, "保存资料").click()
        stored(second, url, other, wait_for="Alice 云端")
        first.bring_to_front()
        first.evaluate("window.dispatchEvent(new Event('focus'))")
        expect(button(profile, "载入最新版本")).to_be_visible(timeout=15000)
        expect(profile.get_by_label("显示名称")).to_have_value("正在编辑")
        button(profile, "载入最新版本").click()
        expect(profile.get_by_label("显示名称")).to_have_value("Alice 云端")
        first.screenshot(path=output / "profile.png", animations="disabled")

        logout(second)
        login(second, url, "Bob")
        expect(space(second).get_by_label("显示名称")).to_have_value("")
        expect(panel.get_by_label("个人简介")).to_have_value("")
        space(second, "推荐偏好")
        expect(button(panel, "首次贡献")).to_have_attribute("aria-pressed", "false")
        expect(button(panel, "React")).to_have_count(0)
        logout(first)
        expect(space(first).get_by_label("显示名称")).to_have_value("Guest")
        assert not errors, errors
    finally:
        first.context.close()
        second.context.close()


if __name__ == "__main__":
    with running() as url, sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1])
        try:
            exercise(browser, url, Path(sys.argv[2]))
            print("PASS guest profile → synced profile and preferences → concurrent edit → Bob isolation")
        finally:
            browser.close()
