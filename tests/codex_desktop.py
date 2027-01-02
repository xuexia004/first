"""After npm run build: python tests/codex_desktop.py [Chromium executable]."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic, sleep
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright
import uvicorn

from workflow_desktop import ROOT, Workflow
from test_codex_results import DATA, URL
from contriblens_cli import handoff
from backend.app import create_app
import server


@contextmanager
def guest():
    with server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as app:
        thread = Thread(target=app.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{app.server_port}"
        finally:
            app.shutdown()
            thread.join()


@contextmanager
def full(local_dir):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        with patch.dict(os.environ, APP_ORIGIN=url, DATABASE_URL="", GITHUB_CLIENT_ID="", GITHUB_CLIENT_SECRET="",
                        GITHUB_APP_SETUP_DIR="", CONTRIBLENS_HTTPS_EDGE="", CONTRIBLENS_TRUSTED_PROXY=""):
            app = uvicorn.Server(uvicorn.Config(create_app(local_dir), access_log=False, log_level="warning"))
            thread = Thread(target=app.run, kwargs={"sockets": [sock]}, daemon=True)
            thread.start()
            try:
                deadline = monotonic() + 10
                while not app.started:
                    assert thread.is_alive() and monotonic() < deadline
                    sleep(0.02)
                yield url
            finally:
                app.should_exit = True
                thread.join(timeout=10)


def exercise(browser, origin, home, local):
    fixture = Workflow(ROOT / "dist")
    page = browser.new_page()
    page.set_default_timeout(10000)
    reads = []

    def route_request(route):
        if not route.request.url.startswith(origin + "/"):
            return route.abort()
        request = urlsplit(route.request.url)
        if request.path == URL:
            reads.append(route.request.method)
            return route.continue_()
        if request.path in ("/api/session", "/api/verification/result") or not request.path.startswith("/api/"):
            return route.continue_()
        if request.path == "/api/related-prs":
            return route.fulfill(json={"items": [], "incomplete": False})
        params = {k: v[0] for k, v in parse_qs(request.query).items()}
        response = fixture.api(request.path, params)
        return route.abort() if response is None else route.fulfill(json=response)

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    page.route("**/*", route_request)
    page.goto(origin)
    button("核实并进入工作区").click()
    for label in ("Issue 原文", "负责人和关联 PR", "近期讨论"):
        row = page.locator(".evidence-list .disclosure").filter(has_text=label)
        if row.get_attribute("aria-expanded") != "true":
            row.click()
        page.locator(".evidence input").check()
    page.get_by_label("贡献步骤").get_by_role("button", name="源码调查").click()
    button("准备任务包").click()
    button("生成 Codex 任务包").click()
    with page.expect_download() as download:
        button("下载任务包").click()
    task = json.loads(download.value.path().read_text(encoding="utf-8"))
    read = button("读取本机结果")
    if local:
        read.click()
        expect(page.locator(".codex-grid")).to_contain_text("尚未找到本机执行结果")
    else:
        expect(read).to_have_count(0)
    result = {**DATA, **{key: task[key] for key in ("id", "repo", "issue", "baseSha")}}
    path = home / ".contriblens" / "codex" / task["id"] / "result.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(result), encoding="utf-8")
    preview = button("接收补丁，进入验证")
    if local:
        read.click()
        expect(preview).to_be_enabled()
        button("取消预览").click()
    with page.expect_file_chooser() as chooser:
        button("导入 result.json").click()
    chooser.value.set_files(path)
    expect(preview).to_be_enabled()
    assert reads == (["POST", "POST"] if local else []), reads
    preview.click()
    code = page.get_by_label("本机回传码")
    expect(button("导入回归记录")).to_be_visible()
    if local:
        expect(code).to_be_visible()
        record = {"version": 1, "commit": result["baseSha"], "patchSha256": result["patchSha256"],
                  "image": "python", "command": "pytest -q",
                  "baseline": {"passed": False, "exitCode": 1, "output": "AssertionError: private"},
                  "result": {"passed": True, "exitCode": 0, "output": "7 passed, 2 skipped in 0.48s"}}
        code.fill(handoff(record))
        button("读取本机记录").click()
        expect(page.locator(".run-origin")).to_contain_text("容器记录")
        expect(code).to_have_value("")
        button("根据复测记录填入英文摘要").click()
        summary = page.get_by_label("公开验证摘要").input_value()
        assert "private" not in summary and "7 passed, 2 skipped" in summary and "AssertionError" in summary
        assert "pytest -q" in summary
    else:
        expect(code).to_have_count(0)
    page.close()


if __name__ == "__main__":
    with TemporaryDirectory() as tmp, sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
        home = Path(tmp).resolve()
        try:
            with patch.object(Path, "home", return_value=home):
                with guest() as url:
                    exercise(browser, url, home, False)
                with full(None) as url:
                    exercise(browser, url, home, False)
                with full(home / "data") as url:
                    exercise(browser, url, home, True)
            print("PASS guest, non-local and local Codex result collection and manual import")
        finally:
            browser.close()
