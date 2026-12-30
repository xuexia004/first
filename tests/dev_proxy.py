"""Exercise the actual Vite dev proxy and built app with a disposable Edge/Chromium profile."""
from contextlib import contextmanager
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import URLError
from urllib.request import build_opener, ProxyHandler

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@contextmanager
def service(port, explicit=False, built=False):
    origin = f"http://127.0.0.1:{port}"
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GITHUB_", "CONTRIBLENS_"))
           and k not in ("APP_ORIGIN", "DATABASE_URL")}
    if explicit:
        env["APP_ORIGIN"] = origin
    with tempfile.TemporaryDirectory() as home:
        cmd = [sys.executable, "dev.py", "--host", "127.0.0.1"]
        if built:
            cmd = [sys.executable, "-m", "backend.app", "--data-dir", home]
        if built or port != 5173:
            cmd += ["--port", str(port)]
        proc = subprocess.Popen(cmd, env=env, cwd=ROOT, start_new_session=os.name != "nt")
        try:
            opener = build_opener(ProxyHandler({}))
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise RuntimeError("Test server stopped")
                try:
                    with opener.open(origin + "/api/health", timeout=5) as response:
                        if response.status == 200:
                            break
                except (URLError, TimeoutError):
                    time.sleep(.1)
            else:
                raise RuntimeError("Test server did not become ready")
            yield origin
        finally:
            if proc.poll() is None:
                if os.name == "nt":
                    subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], check=True,
                                   stdout=subprocess.DEVNULL)
                else:
                    os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(timeout=10)


def exercise(browser, origin):
    page = browser.new_page()
    try:
        page.goto(origin + "/?demo=1", wait_until="domcontentloaded", timeout=60000)
        page.get_by_label("搜索 Issue", exact=True).fill("#218")
        page.get_by_role("button", name="进入贡献工作区", exact=True).click()
        page.get_by_role("button", name="源码调查", exact=True).click()
        with page.expect_response(lambda r: r.url == origin + "/api/lab") as response:
            page.get_by_role("button", name="载入演示文件").click()
        assert response.value.status == 200, (origin, response.value.status)
        expect(page.locator(".workspace")).to_contain_text("docs/client.md")
        for source, status in ((origin, 400), ("https://other.example", 403)):
            res = page.request.post(origin + "/api/graph", data={}, headers={"Origin": source})
            assert res.status == status, (source, res.status)
        print("PASS", origin, "demo loaded, invalid input 400, other origin 403")
    finally:
        page.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else "/usr/bin/chromium",
                                     args=["--no-proxy-server"])
        try:
            for args in [(5173,), (free_port(),), (free_port(), True), (free_port(), False, True)]:
                with service(*args) as origin:
                    exercise(browser, origin)
        finally:
            browser.close()
