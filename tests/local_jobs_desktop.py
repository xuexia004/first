"""Edge on a real temporary account and job server, with offline GitHub, Codex and Docker fixtures."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from codex_desktop import ROOT, Workflow, full
from backend import job_worker
import contriblens_codex as runner

BASE = "def retry():\n    return 0\n"
WEB = BASE.replace("0", "1")
AGENT = BASE.replace("0", "2")


def baseline(seed):
    seed.mkdir()
    runner._git(seed, "init", "-q", "--template=")
    runner._git(seed, "config", "core.autocrlf", "false")
    (seed / "client.py").write_bytes(BASE.encode())
    (seed / "tests").mkdir()
    (seed / "tests/test_base.py").write_bytes(
        b"import unittest\nfrom client import retry\nclass T(unittest.TestCase):\n def test_retry(self): self.assertEqual(retry(), 2)\n")
    runner._git(seed, "add", ".")
    runner._git(seed, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial")
    return runner._git(seed, "rev-parse", "HEAD").decode().strip()


def worker(folder, home):
    spec = runner._load(folder / "input.json", 4 * 1024 * 1024)

    def checkout(repo, task):
        shutil.copytree(home / "seed", repo)
        runner._git(repo, "remote", "add", "origin", "https://github.com/" + task["repo"] + ".git")

    def agent(repo, task, timeout, *, progress):
        assert (repo / "client.py").read_bytes() == WEB.encode()
        assert "PRIVATE" not in json.dumps(task)
        progress("command_execution")
        deadline = monotonic() + 60
        while not (home / "release").exists():
            assert monotonic() < deadline
            sleep(.05)
        (repo / "client.py").write_bytes(AGENT.encode())
        (repo / "tests/test_extra.py").write_bytes(b"# Added coverage\n")
        progress("file_change")
        return dict(summary="调整重试次数", risks=[], verification="Rechecked.",
                    tests=[dict(command="unittest", status="failed", stage="baseline", detail="before"),
                           dict(command="unittest", status="passed", stage="regression", detail="after")])

    run = subprocess.run

    def process(cmd, *args, **kwargs):
        if cmd[:3] == ["docker", "image", "inspect"]:
            return subprocess.CompletedProcess(cmd, 0 if (home / "docker").exists() else 1)
        return run(cmd, *args, **kwargs)

    def container(directory, image, command, *, on_container):
        # Only run our own fixed fixture. Never execute JS, project commands or imported user code.
        assert (directory / "client.py").read_bytes() in (BASE.encode(), AGENT.encode())
        assert command == ["python", "-B", "-m", "unittest", "discover", "-s", "tests"]
        result = run([sys.executable, *command[1:]], cwd=directory, capture_output=True, timeout=10)
        return dict(exitCode=result.returncode, passed=result.returncode == 0, output=result.stderr.decode())

    with patch.object(job_worker, "workspace_base", lambda root, agent: root), \
         patch.object(runner, "checkout", checkout), patch.object(runner, "run_codex", agent), \
         patch.object(job_worker.verify_cli, "_run_container", container), \
         patch.object(shutil, "which", return_value="fixture"), patch.object(subprocess, "run", process):
        job_worker.execute(folder, spec)


def exercise(browser, url, home, sha):
    fixture = Workflow(ROOT / "dist")
    page = browser.new_page(reduced_motion="reduce", viewport={"width": 1600, "height": 1000})
    page.set_default_timeout(15000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    result = page.request.post(url + "/api/auth/local/register", headers={"Origin": url},
                               data={"username": "EdgeQA", "password": "local-only-example"})
    assert result.status == 201

    def handle(route):
        if not route.request.url.startswith(url + "/"):
            return route.abort()
        request = urlsplit(route.request.url)
        path = request.path
        if not path.startswith("/api/") or path in {"/api/local-jobs", "/api/lab", "/api/session", "/api/sync"}:
            return route.continue_()
        if path == "/api/related-prs":
            return route.fulfill(json={"items": [], "incomplete": False})
        if path == "/api/tree":
            return route.fulfill(json=dict(branch="main", ref=sha, path="", truncated=False,
                                           entries=[dict(name="client.py", kind="file", size=len(BASE))]))
        params = {k: v[0] for k, v in parse_qs(request.query).items()}
        response = fixture.api(path, params)
        if path == "/api/context":
            response["ref"] = sha
        if path == "/api/file":
            assert params["ref"] == sha
            response["url"] = response["url"].replace("a" * 40, sha)
        return route.abort() if response is None else route.fulfill(json=response)

    def button(text):
        return page.get_by_role("button", name=text, exact=True)

    def step(text):
        page.get_by_label("贡献步骤").get_by_role("button", name=text).click()

    def start():
        button("交给本机 Codex").click()
        button("确认启动 Codex").click()
        expect(page.locator(".local-job")).to_contain_text("完成 1 条命令", timeout=20000)

    page.route("**/*", handle)
    page.goto(url)
    button("核实并进入工作区").click()
    for label in ("Issue 原文", "负责人和关联 PR", "近期讨论"):
        row = page.locator(".evidence-list .disclosure").filter(has_text=label)
        if row.get_attribute("aria-expanded") != "true":
            row.click()
        page.locator(".evidence input").check()
    step("源码调查")
    button("浏览目录").click()
    button("文件 client.py").click()
    button("设为修改目标").click()
    page.get_by_label("调查结论与修改计划").fill("Web test")
    step("复现与修改")
    editor = page.get_by_label("文件内容")
    editor.fill(WEB)
    page.get_by_label("修改前的现象").fill("PRIVATE baseline")
    step("源码调查")
    button("准备任务包").click()
    button("生成 Codex 任务包").click()
    expect(page.locator(".codex-grid")).to_contain_text("已附网页改动")
    start()
    button("停止任务").click()
    expect(page.locator(".local-job")).to_contain_text("任务已停止", timeout=15000)
    start()
    page.reload()
    expect(page.locator(".local-job")).to_contain_text("完成 1 条命令", timeout=15000)
    (home / "release").touch()
    expect(button("接收补丁，进入验证")).to_be_visible(timeout=25000)
    expect(page.locator(".external-tests")).to_contain_text("原版复现 · 失败")
    expect(page.locator(".external-tests")).to_contain_text("修改后复测 · 通过")
    button("取消预览").click()
    button("重新审阅上次本机结果").click()
    button("接收补丁，进入验证").click()
    expect(page.locator(".result")).to_contain_text("待验证")
    button("运行独立复测").click()
    button("确认运行测试").click()
    expect(page.locator(".local-job")).to_contain_text("请先启动 Docker", timeout=20000)
    button("返回手动流程").click()
    expect(button("导入回归记录")).to_be_enabled()
    (home / "docker").touch()
    button("运行独立复测").click()
    button("确认运行测试").click()
    expect(page.locator(".result")).to_contain_text("已通过", timeout=25000)
    assert page.get_by_role("textbox", name="修改前", exact=True).input_value().startswith("Exit 1\n")
    assert page.get_by_label("修改后或跳过原因").input_value().startswith("Exit 0\n")
    expect(page.locator(".flow-footer")).to_contain_text("3 / 4")
    button("补充英文公开验证摘要").click()
    expect(page.locator("#public-verification")).to_be_focused()
    button("根据复测记录填入英文摘要").click()
    expect(page.locator(".flow-footer")).to_contain_text("4 / 4")
    button("查看任务包与继续编辑").click()
    button("在网页继续编辑").click()
    expect(editor).to_have_value(AGENT)
    expect(page.locator(".patch-files strong")).to_contain_text("2 / 2")
    expect(page.locator(".flow-footer")).not_to_contain_text("4 / 4")
    button("准备任务包").click()
    button("生成 Codex 任务包").click()
    with page.expect_download() as task_file:
        button("下载任务包").click()
    task = json.loads(task_file.value.path().read_text(encoding="utf-8"))
    assert "new file mode 100644" in task["initialPatch"] and "return 2" in task["initialPatch"]
    button("退出外部任务").click()
    button("确认退出").click()
    step("复现与修改")
    expect(editor).to_have_value(AGENT)
    assert not errors, errors
    page.close()


if __name__ == "__main__":
    if sys.argv[1:2] == ["--worker"]:
        try:
            worker(Path(sys.argv[2]), Path(sys.argv[3]))
        except ValueError as error:
            runner._save(Path(sys.argv[2]) / "error.json", json.dumps({"error": str(error)}).encode())
            sys.exit(1)
    else:
        with TemporaryDirectory() as tmp, sync_playwright() as driver:
            home = Path(tmp).resolve()
            sha = baseline(home / "seed")

            def launch(folder):
                return subprocess.Popen([sys.executable, "-B", __file__, "--worker", str(folder), str(home)],
                                        start_new_session=sys.platform != "win32")

            browser = driver.chromium.launch(executable_path=sys.argv[1] if len(sys.argv) > 1 else None)
            try:
                with patch("backend.local_jobs.launch", launch), patch.object(job_worker, "workspace_base", lambda root, agent: root), full(home / "account") as url:
                    exercise(browser, url, home, sha)
                assert not list((home / "account/jobs").rglob("job-*"))
                print("PASS Edge local account, Web handoff, cancellation, reload, review, independent run and return")
            finally:
                browser.close()
