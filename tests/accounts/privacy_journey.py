"""Cross-device opt-in conversations, revocation, preference conflicts and multi-tab sign-out."""
import json
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright

from journey import account, button, draft, login, logout, open_issue, pi, stored
from run_journey import running


def sharing(page, enabled):
    account(page).click()
    dialog = page.get_by_role("dialog")
    toggle = dialog.get_by_role("checkbox", name="在此设备同步 Pi 对话")
    with page.expect_response(lambda r: r.url.endswith("/api/sync") and r.request.method == 'GET'
                              and (r.request.headers.get("x-omit-conversations") == "1") != enabled):
        toggle.set_checked(enabled)
    button(dialog, "关闭").click()
    expect(account(page)).to_contain_text("已同步")


def pull(page):
    account(page).click()
    dialog = page.get_by_role("dialog")
    with page.expect_response(lambda r: r.url.endswith("/api/sync") and r.request.method == "GET"):
        button(dialog, "立即同步").click()
    button(dialog, "关闭").click()


def set_pref(page, name):
    button(page, "推荐偏好").click()
    dialog = page.get_by_role("dialog")
    button(dialog, name).click()
    button(dialog, "保存偏好").click()


def exercise(browser, url, output):
    output.mkdir(parents=True, exist_ok=True)
    a = browser.new_context(viewport={"width": 1280, "height": 800}).new_page()
    b = browser.new_page(viewport={"width": 1024, "height": 768})
    errors = []
    for page in (a, b):
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.set_default_timeout(10000)
        page.goto(url)
    headers = login(a, url, "Alice")
    open_issue(a, 218)
    local = pi(a)
    button(local, "分析当前 Issue").click()
    expect(local.locator(".pi-answer")).to_have_count(1)
    assert not [r for r in stored(a, url, headers) if r["kind"] == "conversation"]
    sharing(a, True)
    expect(local.locator(".pi-answer")).to_have_count(0)
    expect(local).to_contain_text("云端对话")
    button(local, "演练修复与验证").click()
    expect(local.locator(".pi-answer")).to_have_count(1)
    rows = stored(a, url, headers, wait_for="演练修复与验证")
    conversation, = [r["value"] for r in rows if r["kind"] == "conversation"]
    turn, = conversation["turns"]
    assert set(turn) == {"q", "mode", "answer"} and turn["q"] == "演练修复与验证"
    button(local, "关闭助手").click()
    account(a).click()
    assert a.get_by_role("dialog").evaluate("el => el.scrollWidth <= el.clientWidth")
    a.screenshot(path=output / "account.png", animations="disabled")
    button(a.get_by_role("dialog"), "关闭").click()

    other = login(b, url, "Alice")
    assert b.evaluate("document.body.scrollWidth <= innerWidth")
    open_issue(b, 218)
    cloud = pi(b)
    expect(cloud.locator(".pi-answer")).to_have_count(0)
    sharing(b, True)
    expect(cloud.locator(".pi-answer")).to_have_text(turn["answer"])
    button(cloud, "清空当前对话").click()
    expect(account(b)).to_contain_text("已同步")
    assert not [r for r in stored(b, url, other) if r["kind"] == "conversation"]
    pull(a)
    expect(pi(a).locator(".pi-answer")).to_have_count(0)
    sharing(a, False)
    expect(pi(a).locator(".pi-answer")).to_have_count(1)
    expect(pi(a).locator(".pi-turn")).to_contain_text("分析当前 Issue")
    print("PASS opt-in Pi history, local history separation, remote deletion, desktop layout")

    a.context.set_offline(True)
    set_pref(a, "Go")
    set_pref(b, "Rust")
    stored(b, url, other, wait_for="Rust")
    a.context.set_offline(False)
    expect(account(a)).to_contain_text("版本冲突", timeout=15000)
    account(a).click()
    dialog = a.get_by_role("dialog")
    expect(dialog).to_contain_text("Go")
    expect(dialog).to_contain_text("Rust")
    button(dialog, "使用云端版本").click()
    button(dialog, "关闭").click()
    expect(account(a)).to_contain_text("已同步")
    button(a, "推荐偏好").click()
    expect(button(dialog, "Rust")).to_have_attribute("aria-pressed", "true")
    expect(button(dialog, "Go")).to_have_attribute("aria-pressed", "false")
    button(dialog, "关闭").click()
    print("PASS profile conflict, explicit selection and reconciliation")
    same_device = a.context.new_page()
    same_device.goto(url)
    expect(account(same_device)).to_contain_text("已同步")
    a.bring_to_front()
    button(pi(a), "关闭助手").click()
    draft(a, "Last edit before signing out.")
    logout(a)
    expect(button(same_device, "GitHub 登录")).to_be_visible()
    assert a.context.request.get(url + "/api/sync", headers=headers).status == 401
    final = json.dumps(stored(b, url, other))
    assert "Rust" in final and "Last edit before signing out." in final
    assert not errors, errors
    print("PASS logout propagates to tabs, other device remains signed in")


if __name__ == "__main__":
    with running() as url, sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1])
        try:
            exercise(browser, url, Path(sys.argv[2]))
        finally:
            browser.close()
