"""Compare a local Git HEAD and a ContribLens patch in two offline Docker containers.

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
import shlex
import subprocess
import sys
import tarfile
import tempfile
import threading
import uuid

from lab import validate_path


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


def _run_container(directory, image, command):
    name = "contriblens-" + uuid.uuid4().hex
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
    no_tests = re.search(r"\b(?:Ran 0 tests|no tests ran|collected 0 items)\b", output, re.I)
    return {"passed": code == 0 and not no_tests, "exitCode": code, "output": output}


def verify(repo, patch, image, command):
    if not command or not command[0] or command[0].startswith("-"):
        raise ValueError("请在 -- 后显式指定容器内要运行的回归命令。")
    if not image or image.startswith("-") or any(c.isspace() for c in image):
        raise ValueError("请输入本地镜像名称。")
    if len(patch) > 1024 * 1024 or not patch.startswith(b"--- a/"):
        raise ValueError("请选择非空的 ContribLens 单文件文本补丁（最多 1 MiB）。")
    with tempfile.TemporaryDirectory(prefix="contriblens-") as tmp:
        directory = Path(tmp)
        commit = _export_head(repo.resolve(), directory)
        stat = _git(directory, "apply", "--numstat", "-z", "-", data=patch)
        if not re.fullmatch(rb"\d+\t\d+\t[^\x00]+\x00", stat):
            raise ValueError("仅支持单文件文本补丁。")
        path = stat.split(b"\t", 2)[2][:-1].decode()
        validate_path(path)
        if not (directory / path).is_file():
            raise ValueError("补丁目标必须是 HEAD 中可供测试的文件。")
        _git(directory, "apply", "--check", "-", data=patch)
        baseline = _run_container(directory, image, command)
        _git(directory, "apply", "-", data=patch)
        result = _run_container(directory, image, command)
    return {
        "version": 1, "commit": commit, "patchSha256": hashlib.sha256(patch).hexdigest(),
        "command": shlex.join(command), "image": image, "baseline": baseline, "result": result,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--patch", type=Path, required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    try:
        if args.output.exists():
            raise ValueError("结果文件已存在，请指定新路径。")
        with args.patch.open("rb") as handle:
            patch = handle.read(1024 * 1024 + 1)
        command = args.command[1:] if args.command[:1] == ["--"] else args.command
        record = verify(args.repo, patch, args.image, command)
        with args.output.open("x", encoding="utf-8") as output:
            json.dump(record, output, ensure_ascii=False, indent=2)
        print(f"回归记录已写入 {args.output}，请核对测试输出。")
        return 0 if record["result"]["passed"] else 1
    except subprocess.CalledProcessError as exc:
        print("Git 检查失败：" + exc.stderr.decode("utf-8", "replace")[-1000:], file=sys.stderr)
    except subprocess.TimeoutExpired:
        print("Git 或 Docker 操作超时，未生成回归记录。", file=sys.stderr)
    except (OSError, ValueError) as exc:
        print(f"无法验证补丁（需 Git、Docker 和本地镜像）：{exc}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
