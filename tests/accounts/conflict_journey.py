"""Exercise draft conflicts and expired sessions with the same app as run_journey.py."""
import json
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from journey import account, button, draft, login, open_issue, records, resume, space, start, stored
from run_journey import running


def exercise(browser, url, output: Path):
    output.mkdir(parents=True, exist_ok=True)
    first, second = [browser.new_page(viewport={"width": 1440, "height": 960}) for _ in range(2)]
    errors = []
    for page in (first, second):
        page.set_default_timeout(15000)
        page.on("pageerror", lambda error: errors.append(str(error)))
    try:
        start(first, url)
        first_token = login(first, url, "Alice")
        open_issue(first, 218)
        baseline = "Let's document the default read timeout."
        draft(first, baseline)
        stored(first, url, first_token, wait_for=baseline)

        start(second, url)
        second_token = login(second, url, "Alice")
        resume(second, 218)
        expect(second.locator(".draft-body")).to_have_text(baseline)

        # Both branches diverge from one revision. Repeating the edit after accepting
        # the server copy also checks that the original conflict has been cleared.
        for index, choice in enumerate(["使用云端版本", "保留本机版本"], start=1):
            local = f"Offline revision {index} with an override example."
            remote = f"Online revision {index} with a link to the session docs."
            second.context.set_offline(True)
            draft(second, local)
            expect(account(second)).to_contain_text("离线", timeout=15000)
            draft(first, remote)
            stored(first, url, first_token, wait_for=remote)

            second.context.set_offline(False)
            dialog = second.get_by_role("dialog", name="这条任务存在多个版本")
            expect(dialog).to_be_visible(timeout=15000)
            expect(dialog.get_by_role("article").first).to_contain_text(local)
            expect(dialog.get_by_role("article").last).to_contain_text(remote)
            assert local not in json.dumps(stored(first, url, first_token))
            with second.expect_download() as download:
                button(dialog, "备份两个版本").click()
            versions = json.loads(download.value.path().read_text(encoding="utf-8"))
            assert versions["local"]["draft"] == local and versions["remote"]["draft"] == remote
            second.screenshot(path=output / f"conflict-{index}.png", full_page=True)
            button(dialog, choice).click()
            expect(dialog).not_to_be_visible()
            kept, rejected = (remote, local) if index == 1 else (local, remote)
            expect(second.locator(".draft-body")).to_have_text(kept)
            rows = stored(second, url, second_token, wait_for=kept)
            assert rejected not in json.dumps(rows)

        # Wait for consent before replacing the original device's active editor.
        first.bring_to_front()
        first.evaluate("window.dispatchEvent(new Event('focus'))")
        expect(button(first, "载入最新版本")).to_be_visible(timeout=15000)
        expect(first.locator(".draft-body")).to_have_text(remote)
        button(first, "载入最新版本").click()
        expect(first.locator(".draft-body")).to_have_text(kept)

        # Force a real 401 without mocking sync responses or changing server time.
        second.bring_to_front()
        panel = space(second, "账户与同步")
        second.context.clear_cookies()
        with second.expect_response(lambda r: r.url == url + "/api/sync" and r.status == 401):
            button(panel, "立即同步").click()
        expect(account(second)).to_contain_text("游客模式")
        records(second, 0)
        second.screenshot(path=output / "expired-session.png", full_page=True)
        login(second, url, "Bob")
        records(second, 0)
        expect(first.locator(".draft-body")).to_have_text(kept)
        assert not errors, errors
    finally:
        first.context.close()
        second.context.close()


if __name__ == "__main__":
    with running() as url, sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1])
        try:
            exercise(browser, url, Path(sys.argv[2]))
            print("PASS offline draft → conflict → backup → keep remote/local → session expiry")
        finally:
            browser.close()
