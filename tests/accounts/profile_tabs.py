"""Offline two-tab edits against a disposable SQLite server. Pass a Chromium executable."""
from contextlib import contextmanager
import os
from pathlib import Path
import socket
import sys
import tempfile
from threading import Thread
from time import monotonic, sleep
from unittest.mock import patch

from playwright.sync_api import expect, sync_playwright
import uvicorn

from journey import account, button, space, start, stored

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from backend.app import create_app


@contextmanager
def running():
    with tempfile.TemporaryDirectory() as root, socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with patch.dict(os.environ, APP_ORIGIN=url, DATABASE_URL="", GITHUB_CLIENT_ID="", GITHUB_CLIENT_SECRET="",
                        GITHUB_APP_SETUP_DIR="", CONTRIBLENS_HTTPS_EDGE="", CONTRIBLENS_TRUSTED_PROXY=""):
            server = uvicorn.Server(uvicorn.Config(create_app(Path(root)), access_log=False, log_level="warning"))
            thread = Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
            thread.start()
            try:
                deadline = monotonic() + 10
                while not server.started:
                    assert thread.is_alive() and monotonic() < deadline
                    sleep(0.02)
                yield url
            finally:
                server.should_exit = True
                thread.join(timeout=10)


def exercise(context, url, username, reverse=False, conflict=False, resolve_early=False):
    registration = context.request.post(url + "/api/auth/local/register", headers={"Origin": url},
                                        data={"username": username, "password": "local-only-example"})
    assert registration.status == 201, registration.text()
    headers = {"X-CSRF-Token": context.request.get(url + "/api/session").json()["csrf"]}

    def tab(section):
        page = context.new_page()
        page.set_default_timeout(10000)
        start(page, url)
        expect(account(page)).to_contain_text("已同步")
        return page, space(page, section)

    a, profile = tab("个人资料")
    b, prefs = tab("个人资料" if conflict else "推荐偏好")
    expect(profile.get_by_label("个人简介")).to_have_value("")
    context.set_offline(True)
    profile.get_by_label("个人简介").fill("A: docs and tests")
    if conflict:
        prefs.get_by_label("个人简介").fill("B: writing")
    else:
        button(prefs, "2 小时内").click()
    saves = [(a, profile, "保存资料"), (b, prefs, "保存资料" if conflict else "保存偏好")]
    for index, (page, panel, label) in enumerate(reversed(saves) if reverse else saves):
        if conflict and index == 1:
            button(panel, label).click()
            expect(account(page)).to_contain_text("版本冲突")
        else:
            with page.expect_event("requestfailed", predicate=lambda r: r.method == "PUT" and "/api/sync" in r.url):
                button(panel, label).click()
    if resolve_early:
        # A has not loaded B's pending conflict yet. A further edit must not
        # overwrite either choice, and A should be able to resolve it once.
        profile.get_by_label("个人简介").fill("third edit")
        button(profile, "保存资料").click()
        versions = a.locator(".space-conflict")
        expect(versions).to_contain_text("B: writing")
        with a.expect_event("requestfailed", predicate=lambda r: r.method == "PUT" and "/api/sync" in r.url):
            button(versions, "使用另一标签页版本").click()
        expect(versions).to_have_count(0)
    a.close()
    b.close()
    context.set_offline(False)
    page = context.new_page()
    start(page, url)
    if conflict and not resolve_early:
        panel = space(page, "账户与同步")
        versions = panel.locator(".space-conflict")
        expect(versions).to_contain_text("A: docs and tests")
        expect(versions).to_contain_text("B: writing")
        assert not context.request.get(url + "/api/sync", headers=headers).json()["records"]
        button(versions, "使用另一标签页版本").click()
    expect(account(page)).to_contain_text("已同步")
    panel = space(page, "个人资料")
    expect(panel.get_by_label("个人简介")).to_have_value("A: docs and tests")
    rows = stored(page, url, headers, wait_for="A: docs and tests")
    data, = [r["value"] for r in rows if r["kind"] == "profile"]
    assert data["bio"] == "A: docs and tests", data
    if not conflict:
        assert data["timeBudget"] == "short", data
        expect(button(space(page, "推荐偏好"), "2 小时内")).to_have_attribute("aria-pressed", "true")
    page.close()
    context.clear_cookies()


if __name__ == "__main__":
    with running() as url, sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1])
        try:
            context = browser.new_context()
            exercise(context, url, "Alice")
            exercise(context, url, "Bob", reverse=True)
            exercise(context, url, "Carol", conflict=True)
            exercise(context, url, "Diana", conflict=True, resolve_early=True)
            print("PASS offline profile and preference edits in both orders, same-field conflict, account isolation")
        finally:
            browser.close()
