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

MAX_PATCH = 1024 * 1024
MAX_FILES = 8
HUNK = re.compile(rb"@@ -[0-9]+(?:,([0-9]+))? \+[0-9]+(?:,([0-9]+))? @@(?: .*)?\n")


def _patch_paths(patch):
    """Accept concatenated unified diffs for distinct, existing UTF-8 files only."""
    if not patch or len(patch) > MAX_PATCH or b"\0" in patch:
        raise ValueError("请选择非空的 ContribLens 文本补丁（最多 1 MiB）。")
    patch.decode("utf-8")
    stream = io.BytesIO(patch)
    line = stream.readline()
    paths = []
    while line:
        if not line.startswith(b"--- a/") or stream.readline() != b"+++ b/" + line[6:]:
            raise ValueError("补丁只能修改已有文件，不支持新增、删除、重命名或更改文件模式。")
        path = line[6:-1].decode("utf-8")
        validate_path(path)
        if path in paths or len(paths) >= MAX_FILES:
            raise ValueError("补丁最多修改 8 个文件，同一路径不能重复。")
        paths.append(path)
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
    paths = _patch_paths(patch)
    with tempfile.TemporaryDirectory(prefix="contriblens-") as tmp:
        directory = Path(tmp)
        commit = _export_head(repo.resolve(), directory)
        for path in paths:
            target = directory / path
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
            patch = handle.read(MAX_PATCH + 1)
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
