"""Recover from session interruptions and revoke Pi consent across two live tabs."""

import sys
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

from playwright.sync_api import expect, sync_playwright

from journey import account, button, draft, login, open_issue, pi, resume, space, start, stored, sync
from privacy_journey import sharing
from run_journey import running


def consent(browser, url, output):
    device = browser.new_context(viewport={"width": 1440, "height": 930})
    try:
        first = device.new_page()
        start(first, url)
        headers = login(first, url, "Alice")
        sharing(first, True)

        other = device.new_page()
        start(other, url)
        expect(account(other)).to_contain_text("已同步")
        open_issue(other, 218)
        assistant = pi(other)
        expect(assistant).to_contain_text("已开启同步")
        uploads = []

        def observe(request):
            if request.url == url + "/api/sync" and request.method == "PUT":
                if request.post_data_json["kind"] == "conversation":
                    uploads.append(True)

        other.on("request", observe)
        first.bring_to_front()
        with other.expect_request(lambda r: r.url == url + "/api/sync" and
                                  r.headers.get("x-omit-conversations") == "1"):
            sharing(first, False)
        other.bring_to_front()
        expect(assistant).not_to_contain_text("已开启同步")
        assistant.get_by_label("助手模式").select_option("openai")
        assistant.get_by_label("向 Pi 提问").fill("分析当前 Issue")
        assistant.get_by_label("向 Pi 提问").press("Enter")
        expect(assistant.locator(".pi-answer")).to_have_count(1)
        other.screenshot(path=output / "revoked-tab.png", animations="disabled")
        sync(other)
        assert not uploads
        assert not any(r["kind"] == "conversation" for r in stored(first, url, headers))

        # Re-enabling must not upload turns made locally during the opt-out.
        sharing(first, True)
        expect(pi(other)).to_contain_text("已开启同步")
        expect(pi(other).locator(".pi-answer")).to_have_count(0)
        assert not any(r["kind"] == "conversation" for r in stored(first, url, headers))
        print("PASS turning off Pi sync applies to open tabs and protects new local messages")
    finally:
        device.close()


def expired_conflict(browser, url, output):
    first, second = [browser.new_page(viewport={"width": 1440, "height": 930}) for _ in range(2)]
    try:
        start(first, url)
        headers = login(first, url, "Alice")
        open_issue(first, 218)
        draft(first, "Baseline draft.")
        stored(first, url, headers, wait_for="Baseline draft.")
        start(second, url)
        login(second, url, "Alice")
        resume(second, 218)
        second.context.set_offline(True)
        draft(second, "Offline device draft.")
        expect(account(second)).to_contain_text("离线")
        draft(first, "Remote device draft.")
        stored(first, url, headers, wait_for="Remote device draft.")
        second.context.set_offline(False)
        conflict = second.get_by_role("dialog", name="这条任务存在多个版本")
        expect(conflict).to_be_visible(timeout=15000)

        # Force a real expiration response. Dismiss the first browser navigation
        # warning, then explicitly continue from the recovery screen.
        prompts = []

        def confirm(dialog):
            prompts.append(dialog.type)
            if len(prompts) == 1:
                dialog.dismiss()
            else:
                dialog.accept()

        second.on("dialog", confirm)
        second.context.clear_cookies()
        second.evaluate("window.dispatchEvent(new Event('focus'))")
        retry = button(second, "返回首页")
        expect(retry).to_be_visible()
        assert prompts == ["beforeunload"]
        expect(second.locator("body")).not_to_contain_text("device draft.")
        second.screenshot(path=output / "expired-conflict.png", animations="disabled")
        retry.click()
        expect(account(second)).to_contain_text("游客模式")
        button(space(second), "GitHub 登录").click()
        button(second, "Alice").click()
        expect(conflict).to_be_visible(timeout=15000)
        expect(conflict).to_contain_text("Offline device draft.")
        expect(conflict).to_contain_text("Remote device draft.")
        button(conflict, "使用云端版本").click()
        expect(conflict).not_to_be_visible()
        print("PASS cancelling navigation on expiry hides private work and both drafts recover on sign-in")
    finally:
        first.context.close()
        second.context.close()


def interrupted(browser, url, output):
    page = browser.new_page(viewport={"width": 1440, "height": 930})
    try:
        start(page, url)
        button(space(page), "GitHub 登录").click()
        page.wait_for_url(url + "/fake/github**")
        state = parse_qs(urlsplit(page.url).query)["state"][0]
        page.goto(url + "/api/auth/github/callback?" + urlencode({"state": state, "error": "access_denied"}))
        expect(page.get_by_text("GitHub 授权未完成，请重新登录。")).to_be_visible()
        headers = login(page, url, "Alice")
        open_issue(page, 218)
        page.locator("main").get_by_role("checkbox").check()
        text = "A checked draft survives the connection failure."
        draft(page, text)
        page.reload()
        expect(page.locator(".draft-body")).to_have_text(text)
        expect(page.locator(".progress")).to_contain_text("1 / 3")
        stored(page, url, headers, wait_for=text)

        page.route("**/api/session", lambda route: route.fulfill(status=503, json={"error": "temporary"}))
        page.reload()
        panel = space(page, "账户与同步")
        expect(panel).to_contain_text("暂时无法确认登录状态")
        expect(panel).not_to_contain_text("此站点尚未启用 GitHub 登录")
        expect(button(panel, "重新连接")).to_be_visible()
        page.screenshot(path=output / "session-unavailable.png", animations="disabled")
        page.unroute("**/api/session")
        page.evaluate("window.dispatchEvent(new Event('online'))")
        expect(account(page)).to_contain_text("已同步", timeout=15000)
        resume(page, 218)
        expect(page.locator(".draft-body")).to_have_text(text)
        expect(page.locator(".progress")).to_contain_text("1 / 3")
        print("PASS denied authorization, reload, temporary session outage and automatic reconnection")

        page.route("**/api/session", lambda route: route.fulfill(status=401, content_type="text/html", body="Sign in"))
        page.reload()
        panel = space(page, "账户与同步")
        expect(panel).to_contain_text("需要重新登录站点")
        expect(panel).not_to_contain_text("暂时无法确认登录状态")
        page.unroute("**/api/session")
        button(panel, "重新连接").click()
        expect(account(page)).to_contain_text("已同步", timeout=15000)
        print("PASS hosting sign-in page and manual reconnection")
    finally:
        page.context.close()


if __name__ == "__main__":
    output = Path(sys.argv[2])
    output.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1])
        try:
            for check in (consent, expired_conflict, interrupted):
                with running() as url:
                    check(browser, url, output)
        finally:
            browser.close()
