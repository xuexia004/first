"""Bounded, account-scoped background jobs for direct loopback sessions."""
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
from threading import Event, Lock, Thread
import time

from contriblens_codex import MAX_RESULT, _link, _load, _save
from investigation import ScanError
from .job_worker import validate, cleanup


@dataclass
class Active:
    stop: Event
    binding: tuple
    thread: Thread | None = None


def _store(root, status):
    _save(root / "state.json", json.dumps(status).encode())


def _terminate(process):
    if process.poll() is not None:
        return
    if os.name == "nt":
        # Terminate the private worker and its descendants only, including the venv launcher.
        subprocess.run([str(Path(os.environ["SystemRoot"]) / "System32/taskkill.exe"),
                        "/PID", str(process.pid), "/T", "/F"], capture_output=True, timeout=15)
    else:
        os.killpg(process.pid, signal.SIGKILL)
    process.wait(timeout=10)


def launch(root):
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME",
        "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USER", "APPDATA", "LOCALAPPDATA",
        "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "LANG", "LC_ALL", "CODEX_HOME", "XDG_RUNTIME_DIR",
    }}
    return subprocess.Popen([sys.executable, "-B", "-m", "backend.job_worker", str(root)],
                            cwd=Path(__file__).resolve().parents[1], env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=os.name != "nt",
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)


class LocalJobs:
    def __init__(self, directory):
        self.base = Path(directory).resolve()
        self.lock = Lock()
        self.running = {}
        self.closing = False

    def close(self):
        with self.lock:
            self.closing = True
            pending = list(self.running.values())
            for job in pending:
                job.stop.set()
        for job in pending:
            job.thread.join(20)

    def request(self, uid, data):
        action, key = data.get("action"), data.get("id")
        if (not isinstance(key, str) or not re.fullmatch("[a-f0-9]{32}", key)
                or action not in ("start", "status", "cancel", "result")
                or set(data) != ({"action", "id", "spec"} if action == "start" else {"action", "id"})):
            raise ScanError(400, "任务编号或操作无效。")
        try:
            with self.lock:
                root = self.base
                for part in ("jobs", str(uid), key):
                    root = root / part
                    if _link(root):
                        raise ScanError(400, "任务目录无效。")
                    if action == "start" and part != key:
                        root.mkdir(mode=0o700, exist_ok=True)
                if action == "start":
                    return self._start(root, data["spec"])
                if not root.is_dir() or not (root / "state.json").is_file():
                    raise ScanError(404, "找不到本账号的任务，请重新启动。")
                state = _load(root / "state.json", 4096)
                job = self.running.get(root)
                if state["state"] == "running" and not job:
                    state.update(state="interrupted", error="服务曾中断，请检查后重新启动。")
                    _store(root, state)
                    (root / "input.json").unlink(missing_ok=True)
                if action == "cancel" and job:
                    job.stop.set()
                if action == "result":
                    if state["state"] != "done":
                        raise ScanError(409, "任务尚未产生可用结果。")
                    return _load(root / "result.json", MAX_RESULT)
                if (root / "progress.json").is_file():
                    state.update(_load(root / "progress.json", 1024))
                return state
        except ValueError as exc:
            raise ScanError(400, "补丁、任务或执行参数无效，请检查版本和文件内容。") from exc
        except OSError as exc:
            raise ScanError(503, "无法读写本机任务。") from exc

    def _start(self, root, spec):
        task = validate(spec)
        if self.closing or len(self.running) >= 2:
            raise ScanError(429, "已有两个本机任务在执行，请稍后再试。")
        binding = (root.parent, task["repo"].lower(), task["issue"])
        if root.exists() or any(job.binding == binding for job in self.running.values()):
            raise ScanError(409, "任务编号已使用或当前 Issue 已有执行中的任务。")
        root.mkdir(mode=0o700)
        _save(root / "input.json", json.dumps(spec, ensure_ascii=False).encode())
        state = {"state": "running", "id": root.name, "kind": spec["kind"], "started": time.time()}
        _store(root, state)
        job = Active(Event(), binding)
        job.thread = Thread(target=self._run, args=(root, job, dict(state)), daemon=True)
        self.running[root] = job
        job.thread.start()
        return state

    def _run(self, root, job, state):
        deadline = time.monotonic() + (1800 if state["kind"] == "codex" else 900)
        state.update(state="failed", error="本机任务未能完成，请检查环境后重试。")
        try:
            process = launch(root)
            while process.poll() is None:
                if job.stop.wait(0.25) or time.monotonic() > deadline:
                    _terminate(process)
                    cleanup(root, state["kind"] == "codex", stopped=True)
                    state.update(error="执行超时，已终止本机任务。")
                    break
            else:
                if process.returncode == 0 and (root / "result.json").is_file():
                    state.update(state="done", error=None)
                elif (root / "error.json").is_file():
                    state.update(_load(root / "error.json", 4096))
            if job.stop.is_set():
                state.update(state="cancelled", error=None)
        except (OSError, subprocess.SubprocessError, ValueError):
            pass
        finally:
            with self.lock:
                try:
                    state["finished"] = time.time()
                    _store(root, state)
                    (root / "input.json").unlink(missing_ok=True)
                finally:
                    self.running.pop(root, None)
