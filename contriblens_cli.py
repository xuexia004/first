"""Compare Git HEAD with a ContribLens patch. Use Docker for untrusted projects.
For a reviewed, trusted project only, --local runs on this host with explicit assertions.

Use a local Linux image containing /bin/sh, tar and the test dependencies:
python3 contriblens_cli.py --repo ./project --patch change.patch --image python:3.12-slim \
    --output result.json -- python -m unittest discover
"""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import uuid

from lab import validate_path
from contriblens_codex import MAX_PATCH as MAX_GIT_PATCH, _link, _save, validate_patch_path

MAX_PATCH = 1024 * 1024
MAX_RECORD = 256000
HANDOFF_SECONDS = 3600
MAX_FILES = 8
HUNK = re.compile(rb"@@ -[0-9]+(?:,([0-9]+))? \+[0-9]+(?:,([0-9]+))? @@(?: .*)?\n")


def _patch_paths(patch, *, changes=None):
    """Accept web unified diffs and ordinary Git text patches, never renames or links."""
    git_format = patch.startswith(b"diff --git ")
    if not patch or len(patch) > (MAX_GIT_PATCH if git_format else MAX_PATCH) or b"\0" in patch:
        raise ValueError("网页补丁限 1 MiB，Git 文本补丁限 2 MiB。")
    patch.decode("utf-8")
    stream = io.BytesIO(patch)
    line = stream.readline()
    paths = []
    while line:
        header = line if line.startswith(b"diff --git ") else None
        operation = "edit"
        if header:
            line = stream.readline()
            mode = re.fullmatch(rb"(new file|deleted file) mode 100(?:644|755)\n", line)
            if mode:
                operation = "add" if mode[1] == b"new file" else "delete"
                line = stream.readline()
            if re.fullmatch(rb"index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}(?: 100(?:644|755))?\n", line):
                line = stream.readline()
        old = line.removesuffix(b"\n").removesuffix(b"\t")
        new = stream.readline().removesuffix(b"\n").removesuffix(b"\t")
        name = (new if operation == "add" else old)[6:]
        if (old != (b"--- /dev/null" if operation == "add" else b"--- a/" + name)
                or new != (b"+++ /dev/null" if operation == "delete" else b"+++ b/" + name)
                or header and header != b"diff --git a/" + name + b" b/" + name + b"\n"):
            raise ValueError("补丁路径或操作不一致，不支持重命名、链接或修改文件权限。")
        path = name.decode("utf-8")
        validate_path(path)
        validate_patch_path(path)
        if path.casefold() in {p.casefold() for p in paths} or len(paths) >= (100 if git_format else MAX_FILES):
            raise ValueError("网页补丁最多 8 个文件，Git 补丁最多 100 个文件，路径不能重复。")
        paths.append(path)
        if changes is not None:
            changes[path] = operation
        line = stream.readline()
        if not line.startswith(b"@@ "):
            raise ValueError("缺少文本补丁内容。")
        while line.startswith(b"@@ "):
            hunk = HUNK.fullmatch(line)
            if not hunk:
                raise ValueError("无法读取补丁行号。")
            # A source line can itself look like a file header. Count each
            # side of the hunk instead of splitting on '---' or '+++'.
            old, new = (int(n or b"1") for n in hunk.groups())
            if (operation == "add" and old) or (operation == "delete" and new):
                raise ValueError("新增或删除文件的补丁内容无效。")
            line = stream.readline()
            while old or new:
                if line[:1] not in (b" ", b"-", b"+"):
                    raise ValueError("文本补丁内容不完整。")
                old -= line[:1] != b"+"
                new -= line[:1] != b"-"
                if old < 0 or new < 0:
                    raise ValueError("补丁行数不一致。")
                line = stream.readline()
                if line == b"\\ No newline at end of file\n":
                    line = stream.readline()
    return paths


def _git(directory, *args, data=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="",
               GIT_NO_LAZY_FETCH="1", GIT_CEILING_DIRECTORIES=str(directory.parent))
    return subprocess.run(
        ["git", "--no-replace-objects", *args], cwd=directory, env=env, input=data,
        capture_output=True, check=True, timeout=60,
    ).stdout


def _export_head(repo, dest):
    """Read raw Git blobs only. No checkout filters, hooks, untracked files or .git."""
    commit = _git(repo, "rev-parse", "--verify", "HEAD^{commit}").decode().strip()
    files = []
    total = 0
    for item in _git(repo, "ls-tree", "--full-tree", "-rlz", commit).split(b"\0"):
        if not item:
            continue
        metadata, name = item.split(b"\t", 1)
        mode, _, oid, size = metadata.split()
        path = name.decode()
        validate_path(path)
        if any(part.lower() in {".env", ".netrc", ".npmrc", ".pypirc", ".ssh", ".aws", "id_rsa"}
               or part.lower().startswith(".env.") for part in path.split("/")):
            continue
        if mode not in (b"100644", b"100755"):
            raise ValueError(f"仅支持普通文件，请先检查符号链接或子模块：{path}")
        total += int(size)
        if total > 128 * 1024 * 1024 or len(files) >= 20_000:
            raise ValueError("当前版本仅支持最多 128 MiB、20,000 个文件的仓库。")
        files.append((oid, int(size), dest / path, mode))
    batch = b"".join(oid + b"\n" for oid, *_ in files)
    blobs = io.BytesIO(_git(repo, "cat-file", "--batch", data=batch))
    for oid, size, path, mode in files:
        if blobs.readline().split() != [oid, b"blob", str(size).encode()]:
            raise ValueError("Git 文件与提交中的记录不一致。")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(blobs.read(size))
        if blobs.read(1) != b"\n":
            raise ValueError("Git 文件不完整。")
        if mode == b"100755":
            path.chmod(0o755)
    return commit


def _no_tests(output):
    """unittest counts skipped cases in 'Ran' and can exit zero without running a test."""
    text = re.sub(r"\x1b\[[0-9;]*m", "", output)
    node = re.search(r"^(?:#|ℹ)\s+tests\s+(\d+)\s*$", text, re.M)
    if node and (node[1] == "0" or re.search(r"^(?:#|ℹ)\s+pass\s+0\s*$", text, re.M)):
        return True
    if re.search(r"\b(?:Ran 0 tests|no tests ran|collected 0 items)\b", text, re.I):
        return True
    if (re.search(r"^(?:=+ )?\d+ skipped(?:, \d+ warnings?)? in [\d.]+s(?: =+)?\s*$", text, re.M)
            and not re.search(r"\b[1-9]\d* passed\b", text)):
        return True
    runs = re.findall(r"\bRan (\d+) tests?\b[^\r\n]{0,80}?\s+OK\b(?:[ \t]*\(([^)\r\n]*)\))?", text)
    return bool(runs) and all(
        (skipped := re.search(r"\bskipped=(\d+)\b", stats)) and skipped[1] == count
        for count, stats in runs
    )


def _run_container(directory, image, command, *, on_container=None):
    name = "contriblens-" + uuid.uuid4().hex
    if on_container:
        on_container(name)
    # No bind mount, inherited environment, implicit image pull or host command.
    args = [
        "docker", "run", "--rm", "--name", name, "--pull=never", "--network=none",
        "--user=65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        "--pids-limit=128", "--memory=512m", "--cpus=1", "--read-only", "--log-driver=none",
        "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m,mode=1777",
        "--tmpfs", "/work:rw,nosuid,nodev,exec,size=256m,mode=1777",
        "--env", "HOME=/tmp", "-i", "--entrypoint", "/bin/sh", image,
        "-c", 'cd /work && tar -xf - || exit 125; exec "$@"', "contriblens", *command,
    ]
    with tempfile.TemporaryFile() as archive:
        with tarfile.open(fileobj=archive, mode="w") as tar:
            for entry in directory.iterdir():
                tar.add(entry, arcname=entry.name)
        archive.seek(0)
        with subprocess.Popen(args, stdin=archive, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
            # Retain only the tail, even for very verbose test runs.
            tail = bytearray()

            def drain():
                while chunk := proc.stdout.read(8192):
                    tail.extend(chunk)
                    del tail[:-8192]

            reader = threading.Thread(target=drain, daemon=True)
            reader.start()
            try:
                code = proc.wait(timeout=120)
            except (subprocess.TimeoutExpired, KeyboardInterrupt):
                proc.kill()
                subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=15)
                raise
            finally:
                reader.join(timeout=5)
    output = tail.decode("utf-8", "replace")
    if code < 0 or code in (125, 126, 127):
        raise ValueError(f"Docker 或回归命令未能正常启动（{code}）：{output[-1000:]}")
    return {"passed": code == 0 and not _no_tests(output), "exitCode": code, "output": output}


def _run_local(source, command, expected, artifact):
    """Only for trusted code. Fresh copies prevent baseline outputs passing the second run."""
    with tempfile.TemporaryDirectory(prefix="contriblens-run-") as tmp:
        work = Path(tmp) / "source"
        shutil.copytree(source, work)
        if artifact:
            validate_path(artifact)
            target = work / artifact
            if target.exists():
                raise ValueError("断言产物必须是测试新生成的文件。")
        env = {k: v for k, v in os.environ.items()
               if k.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG", "LC_ALL", "PATHEXT"}}
        env.update(HOME=tmp, USERPROFILE=tmp, PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1")
        with tempfile.TemporaryFile() as stream:
            run = subprocess.run(command, cwd=work, env=env, stdin=subprocess.DEVNULL,
                                 stdout=stream, stderr=subprocess.STDOUT, timeout=120)
            stream.seek(max(0, stream.tell() - 8192))
            output = stream.read().decode("utf-8", "replace")
        checks = []
        if expected:
            checks.append({"name": "输出包含 " + expected, "passed": expected in output})
        if artifact:
            exists = (target.is_file() and not target.is_symlink()
                      and target.resolve().is_relative_to(work.resolve()) and target.stat().st_size > 0)
            checks.append({"name": "生成非空文件 " + artifact, "passed": exists})
        passed = run.returncode == 0 and not _no_tests(output) and all(c["passed"] for c in checks)
        return {"passed": passed, "exitCode": run.returncode, "output": output, "assertions": checks}


def verify(repo, patch, image, command, *, local=False, expected=None, artifact=None, progress=None,
           on_container=None):
    if not command or not command[0] or command[0].startswith("-"):
        raise ValueError("请在 -- 后显式指定要运行的回归命令。")
    if local:
        if image or not ((expected or "").strip() or artifact) or (expected and len(expected) > 512):
            raise ValueError("本机验证需要 --expect-output 或 --expect-file 断言。")
        if expected is not None and not expected.strip():
            raise ValueError("输出断言不能为空。")
    elif expected or artifact:
        raise ValueError("产物断言仅适用于 --local 模式。")
    elif not image or image.startswith("-") or any(c.isspace() for c in image):
        raise ValueError("请输入本地镜像名称。")
    changes = {}
    paths = _patch_paths(patch, changes=changes)
    with tempfile.TemporaryDirectory(prefix="contriblens-") as tmp:
        directory = Path(tmp)
        commit = _export_head(repo.resolve(), directory)
        for path in paths:
            target = directory / path
            if changes[path] == "add":
                if target.exists() or target.is_symlink():
                    raise ValueError("新增目标在基线中已存在。")
                continue
            if not target.is_file() or target.is_symlink():
                raise ValueError("补丁目标必须是 HEAD 中可供测试的普通文件。")
            original = target.read_bytes()
            if b"\0" in original:
                raise ValueError("不支持修改二进制文件。")
            original.decode("utf-8")
        stat = _git(directory, "apply", "--numstat", "-z", "-", data=patch)
        records = stat.split(b"\0")
        if (records[-1] or len(records) != len(paths) + 1 or
                any(not re.fullmatch(rb"[0-9]+\t[0-9]+\t" + re.escape(path.encode()), row)
                    for path, row in zip(paths, records))):
            raise ValueError("Git 识别的修改与补丁中的文件列表不一致。")
        _git(directory, "apply", "--check", "-", data=patch)
        def run():
            if local:
                return _run_local(directory, command, expected, artifact)
            if on_container:
                return _run_container(directory, image, command, on_container=on_container)
            return _run_container(directory, image, command)

        if progress:
            progress("baseline")
        baseline = run()
        _git(directory, "apply", "-", data=patch)
        if progress:
            progress("regression")
        result = run()
    return {
        "version": 2 if local else 1, "commit": commit, "patchSha256": hashlib.sha256(patch).hexdigest(),
        "command": shlex.join(command), "image": image, "baseline": baseline, "result": result,
    }


def handoff(record):
    """Offer a short-lived copy only on explicit request. Never move the user's output."""
    raw = json.dumps(record, ensure_ascii=False).encode()
    if len(raw) > MAX_RECORD:
        raise ValueError("回归记录过大。")
    directory = Path.home()
    for part in (".contriblens", "verification"):
        directory /= part
        if _link(directory):
            raise ValueError("不允许使用链接目录。")
        directory.mkdir(mode=0o700, exist_ok=True)
    for path in directory.glob("run-*.json"):
        if re.fullmatch(r"run-[a-f0-9]{32}\.json", path.name) and not _link(path):
            try:
                if path.lstat().st_mtime < time.time() - HANDOFF_SECONDS:
                    path.unlink()
            except OSError:
                pass
    code = secrets.token_hex(16)
    _save(directory / f"run-{code}.json", raw)
    return code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--patch", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--image")
    mode.add_argument("--local", action="store_true", help="仅用于可信项目，直接在本机运行，非沙箱")
    parser.add_argument("--expect-output", help="要求输出最后 8 KiB 包含此文本")
    parser.add_argument("--expect-file", help="要求新生成指定相对路径的非空文件")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--handoff", action="store_true", help="另存本机临时副本，生成一小时有效的一次性回传码")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    try:
        if args.output.exists():
            raise ValueError("结果文件已存在，请指定新路径。")
        with args.patch.open("rb") as handle:
            patch = handle.read(MAX_GIT_PATCH + 1)
        command = args.command[1:] if args.command[:1] == ["--"] else args.command
        record = verify(args.repo, patch, args.image, command, local=args.local,
                        expected=args.expect_output, artifact=args.expect_file)
        with args.output.open("x", encoding="utf-8") as output:
            json.dump(record, output, ensure_ascii=False, indent=2)
        print(f"回归记录已写入 {args.output}，请核对测试输出。")
        if args.handoff:
            try:
                print("本机回传码（1 小时内使用一次，请勿分享）", handoff(record))
            except (OSError, ValueError):
                print("无法生成本机回传码，仍可直接导入输出文件。", file=sys.stderr)
        if not record["result"]["exitCode"] and _no_tests(record["result"]["output"]):
            print("未验证。未发现测试或所有用例均已跳过，请检查环境和测试选择。", file=sys.stderr)
        return 0 if record["result"]["passed"] else 1
    except subprocess.CalledProcessError as exc:
        print("Git 检查失败：" + exc.stderr.decode("utf-8", "replace")[-1000:], file=sys.stderr)
    except subprocess.TimeoutExpired:
        print("Git 或验证命令超时，未生成回归记录。", file=sys.stderr)
    except (OSError, ValueError) as exc:
        print(f"无法验证补丁（需 Git、Docker 和本地镜像）：{exc}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
