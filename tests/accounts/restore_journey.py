"""Headless rollback regression. Use a fresh SQLite directory, never a live workspace."""
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import socket
import sqlite3
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time
from unittest.mock import patch

import uvicorn
from playwright.sync_api import expect, sync_playwright

from journey import account, button, draft, open_issue, resume, start, stored

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from backend.app import create_app


@contextmanager
def running(directory):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = "http://127.0.0.1:" + str(sock.getsockname()[1])
        with patch.dict(os.environ, APP_ORIGIN=url, DATABASE_URL="", GITHUB_CLIENT_ID="",
                        GITHUB_CLIENT_SECRET="", CONTRIBLENS_HTTPS_EDGE="", CONTRIBLENS_TRUSTED_PROXY=""):
            server = uvicorn.Server(uvicorn.Config(create_app(directory), access_log=False, log_level="warning"))
            thread = Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
            thread.start()
            try:
                while not server.started:
                    if not thread.is_alive():
                        raise RuntimeError("API failed to start")
                    time.sleep(0.02)
                yield url
            finally:
                server.should_exit = True
                thread.join(timeout=10)


def copy_database(source, target):
    with closing(sqlite3.connect(source)) as src, closing(sqlite3.connect(target)) as dst:
        src.backup(dst)


def auth(page, url, action):
    response = page.request.post(url + "/api/auth/local/" + action, headers={"Origin": url},
                                 data={"username": "RestoreQA", "password": "local-test-only"})
    assert response.ok, response.status
    session = page.request.get(url + "/api/session").json()
    return {"X-CSRF-Token": session["csrf"]}, "contriblens:tasks:" + session["user"]["id"]


def queue_size(page, db_name):
    return page.evaluate("""name => new Promise((resolve, reject) => {
      const req = indexedDB.open(name)
      req.onerror = () => reject(req.error)
      req.onsuccess = () => {
        const db = req.result
        const count = db.transaction('outbox').objectStore('outbox').count()
        count.onsuccess = () => { db.close(); resolve(count.result) }
      }
    })""", db_name)


def exercise(browser, url, root):
    db = root / "workspace.sqlite3"
    page = browser.new_page(viewport={"width": 1440, "height": 960})
    headers, db_name = auth(page, url, "register")
    copy_database(db, root / "empty")
    start(page, url)
    open_issue(page, 218)
    draft(page, "Before restore")
    stored(page, url, headers, wait_for="Before restore")
    copy_database(db, root / "early")
    dialog = page.get_by_role("dialog", name="这条任务存在多个版本")

    for snapshot, keep in [("empty", True), ("early", False)]:
        draft(page, "Newer version " + snapshot)
        stored(page, url, headers, wait_for="Newer version " + snapshot)
        page.context.set_offline(True)
        copy_database(root / snapshot, db)
        local = "Edited AFTER restore " + snapshot
        draft(page, local)
        expect(account(page)).to_contain_text("离线", timeout=15000)
        page.context.set_offline(False)
        expect(dialog).to_contain_text("版本回退", timeout=15000)
        assert queue_size(page, db_name) == 1
        with page.expect_download() as download:
            button(dialog, "备份两个版本").click()
        versions = json.loads(download.value.path().read_text(encoding="utf-8"))
        assert versions["local"]["draft"] == local
        assert versions.get("remote", {}).get("draft") == (None if keep else "Before restore")
        button(dialog, "保留本机版本" if keep else "使用云端版本").click()
        expect(dialog).not_to_be_visible()
        expected = local if keep else "Before restore"
        expect(page.locator(".draft-body")).to_have_text(expected)
        stored(page, url, headers, wait_for=expected)
        assert queue_size(page, db_name) == 0
        other = browser.new_page(viewport={"width": 1440, "height": 960})
        auth(other, url, "login")
        start(other, url)
        expect(account(other)).to_contain_text("已同步")
        resume(other, 218)
        expect(other.locator(".draft-body")).to_have_text(expected)
        other.context.close()
        print(f"PASS restore {snapshot}, backup, resolve, independent browser")
    page.context.close()


if __name__ == "__main__":
    with TemporaryDirectory() as root, running(Path(root)) as url, sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1])
        try:
            exercise(browser, url, Path(root))
        finally:
            browser.close()
