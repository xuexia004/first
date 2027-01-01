"""Isolated child of the loopback job supervisor. No browser-supplied commands."""
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import uuid

import contriblens_cli as verify_cli
import contriblens_codex as runner


PROFILES = {
    "unittest": ("python:3.13-slim", ["python", "-B", "-m", "unittest", "discover", "-s", "tests"]),
    "node": ("node:22-slim", ["node", "--test"]),
}


def validate(spec):
    if not isinstance(spec, dict):
        raise ValueError("任务格式无效。")
    kind = spec.get("kind")
    if kind == "codex" and set(spec) == {"kind", "task"} and isinstance(spec["task"], dict):
        runner.validate_task(spec["task"])
        if "initialPatch" in spec["task"]:
            verify_cli._patch_paths(spec["task"]["initialPatch"].encode())
    elif kind == "verify" and set(spec) == {"kind", "profile", "repo", "issue", "baseSha", "patch", "patchSha256"}:
        if not isinstance(spec["profile"], str) or spec["profile"] not in PROFILES:
            raise ValueError("仅支持内置的隔离复测方案。")
        runner.validate_task({**spec, "id": "0"*32, "schema": "contriblens.codex.task.v1",
                              "title": "verify", "prompt": "verify", "baseBranch": "HEAD",
                              "initialPatch": spec["patch"], "initialSha256": spec["patchSha256"]})
        verify_cli._patch_paths(spec["patch"].encode())
    else:
        raise ValueError("任务类型或字段无效。")
    if runner.SENSITIVE.search(json.dumps(spec, ensure_ascii=False)):
        raise ValueError("任务疑似包含凭证。")
    return spec.get("task", spec)


def workspace_base(root, agent):
    if agent and os.name == "nt":
        return runner.default_checkout(root).parent
    return root


def cleanup(root, agent, *, stopped=False):
    """Reap only worker-created resources, including after forced process termination."""
    path = root / "resources.json"
    if not path.is_file() or runner._link(path):
        return
    resources = runner._load(path, 512)
    name = resources.get("container", "")
    if stopped and not agent and re.fullmatch(r"contriblens-[a-f0-9]{32}", name):
        # Killing the Docker client does not guarantee that the daemon stopped the test.
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=12)
    base = workspace_base(root, agent)
    folder = resources.get("folder", "")
    if not re.fullmatch(r"job-[a-f0-9]{32}", folder) or runner._link(base):
        return
    workspace = base / folder
    if workspace.is_dir() and not runner._link(workspace) and workspace.resolve().parent == base.resolve():
        def retry_readonly(fn, path, error):
            # Git for Windows marks objects read-only. Never chmod an external link.
            entry = Path(path)
            if (os.name != "nt" or not isinstance(error[1], PermissionError)
                    or runner._link(entry) or not entry.resolve().is_relative_to(workspace.resolve())
                    or not entry.is_file() or entry.stat().st_nlink != 1):
                raise error[1]
            entry.chmod(stat.S_IWRITE)
            fn(path)
        shutil.rmtree(workspace, onerror=retry_readonly)
    path.unlink(missing_ok=True)


def execute(root, spec):
    task = validate(spec)
    status = {"commands": 0, "edits": 0}

    def progress(phase):
        if phase == "command_execution":
            status["commands"] += 1
        elif phase == "file_change":
            status["edits"] += 1
        else:
            status["phase"] = phase
        runner._save(root / "progress.json", json.dumps(status).encode())

    agent = spec["kind"] == "codex"
    if not shutil.which("codex" if agent else "docker"):
        raise ValueError("请先安装并登录 Codex CLI。" if agent else "未安装 Docker，请使用 CLI 导入独立复测记录。")
    if not agent:
        image, command = PROFILES[spec["profile"]]
        progress("environment")
        if subprocess.run(["docker", "image", "inspect", image], timeout=15, capture_output=True).returncode:
            raise ValueError("请先启动 Docker 并准备本机镜像 " + image + "，或导入独立复测记录。")
    progress("checkout")
    # Windows' restricted Codex token needs an ordinary developer directory.
    # Only the immutable public checkout is placed outside the private job store.
    workspace = workspace_base(root, agent) / ("job-" + uuid.uuid4().hex)
    workspace.mkdir()

    def track(name=""):
        runner._save(root / "resources.json", json.dumps({"folder": workspace.name, "container": name}).encode())

    track()
    try:
        repo = workspace / "repo"
        runner.checkout(repo, task)
        runner.check_repo(repo, task)
        if agent:
            if runner._changes(repo, runner._checkout_eol(repo)):
                raise ValueError("基线检出不干净，已停止。")
            if task.get("initialPatch"):
                progress("applying")
                runner.apply_initial(repo, task)
            progress("codex")
            report = runner.run_codex(repo, task, 1800, progress=progress)
            progress("collect")
            result = runner.result_bytes(repo, task, report, "codex")
        else:
            record = verify_cli.verify(repo, spec["patch"].encode(), image, command,
                                       progress=progress, on_container=track)
            result = json.dumps(record, ensure_ascii=False).encode()
        runner._save(root / "result.json", result)
    finally:
        cleanup(root, agent)


if __name__ == "__main__":
    folder = Path(sys.argv[1])
    try:
        execute(folder, runner._load(folder / "input.json", 4 * 1024 * 1024))
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        # Only return application diagnostics, never raw stderr, secrets or private paths.
        text = str(exc) if type(exc) is ValueError else ""
        if "--collect" in text:
            text = "Codex 未返回可用结果。请检查 CLI 登录和沙盒状态，或下载任务包手动执行。"
        if not text or runner.SENSITIVE.search(text) or len(text) > 260 or "\n" in text:
            text = "任务未完成，请检查基线、环境和网络后重试。"
        runner._save(folder / "error.json", json.dumps({"error": text}).encode())
        sys.exit(1)
