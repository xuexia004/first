"""Read the same PR as two accounts sharing a single browser and site storage."""
from pathlib import Path
import sys
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from journey import account, button, stored
from profile_tabs import running

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from feedback_desktop import Feedback, ROOT, link_pr


def exercise(context, url):
    fixture = Feedback(ROOT / "dist")

    def replies(route):
        parsed = urlsplit(route.request.url)
        if parsed.path in ("/api/session", "/api/sync"):
            return route.continue_()
        params = {k: v[0] for k, v in parse_qs(parsed.query).items()}
        fixture.calls.append((parsed.path, params))
        data = fixture.api(parsed.path, params)
        if parsed.path == "/api/discover":
            data["issues"] = data["issues"][:1]
        if data is None:
            return route.abort()
        return route.fulfill(json=data)

    context.route("**/api/**", replies)
    for username in ("FirstReader", "SecondReader"):
        context.clear_cookies()  # Deliberately keep the same IndexedDB.
        response = context.request.post(url + "/api/auth/local/register", headers={"Origin": url},
                                        data={"username": username, "password": "isolated-example"})
        assert response.status == 201, response.status
        headers = {"X-CSRF-Token": context.request.get(url + "/api/session").json()["csrf"]}
        page = context.new_page()
        page.goto(url)
        expect(account(page)).to_contain_text("已同步")
        link_pr(page)
        expect(button(page, "未读 6")).to_be_visible()
        if username == "FirstReader":
            button(page, "全部标为已读").click()
            expect(button(page, "未读 0")).to_be_visible()
            page.reload()
            expect(button(page, "未读 0")).to_be_visible()
        data = stored(page, url, headers, wait_for="Review PR 42")
        assert "Landed on main" not in str(data) and "Avoid retrying twice" not in str(data)
        page.close()
    ids = {(q["repo"], q["issue"], q["number"]) for path, q in fixture.calls if path == "/api/pr"}
    assert len(ids) == 1, ids


if __name__ == "__main__":
    with running() as site, sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else "/usr/bin/chromium")
        try:
            exercise(browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce"), site)
            print("PASS shared browser, separate SQLite accounts, local-only PR feedback and read state")
        finally:
            browser.close()
