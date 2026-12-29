"""Build bounded CodeGraph snapshots from public, immutable GitHub archives.

The CLI only runs for indexing. Pin its schema and read the resulting SQLite
database directly: symbol names are ambiguous, but CodeGraph node IDs are not.
"""
from contextlib import closing, contextmanager
import hashlib
from http.client import HTTPException
from itertools import islice
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import signal
import sqlite3
import stat
import subprocess
import tempfile
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener
from zipfile import BadZipFile, ZipFile

from investigation import SHA, ScanError, valid_path
from server import GitHub, NoRedirect, valid_repo

VERSION = "1.6.7"
_MIB = 1024 * 1024
_ARCHIVE = 64 * _MIB
_ENTRIES = 48_000
_TOTAL = 192 * _MIB
_SINGLE = 2 * _MIB
_KEEP = 3
_PUBLIC_TTL = 600
_SLOT = threading.Lock()
_ID = re.compile(r"[a-z_]{1,40}:[0-9a-f]{32}")
_TERM = re.compile(r"[a-zA-Z0-9_$.-]{1,70}")
_SOURCE = frozenset("""
.py .pyi .js .mjs .cjs .jsx .ts .mts .cts .tsx .vue .svelte .astro .go .rs
.java .kt .kts .swift .scala .rb .php .cs .cpp .cxx .cc .c .h .hpp .hxx .m
.mm .dart .lua .zig .ex .exs .erl .fs .fsx .r .sql .sol .sh .bash .jl .pl
""".split())
_IGNORED = {"node_modules", "vendor", "venv", "__pycache__", "dist", "third_party", "site-packages"}
_SECRET = re.compile(
    r"-----BEGIN [ A-Z]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}|"
    r"\b(?:api[_-]?key|token|password|secret)[\"']?\s*[:=]\s*[\"'][^\"'\r\n]{8,}", re.I
)
_MISSING = "未找到本次提交的索引，请重新建立 CodeGraph 索引。"
_FAILED = "无法读取 CodeGraph 索引，请检查磁盘空间和版本后重试。"
_UNAVAILABLE = "未安装 CodeGraph 1.6.7。请配置 CODEGRAPH_BIN，或继续按文件浏览源码。"


def _binary():
    configured = os.getenv("CODEGRAPH_BIN")
    local = Path(__file__).resolve().parents[1] / "node_modules"
    if configured:
        cli = Path(configured)
        if not cli.is_absolute():
            raise ScanError(503, "CODEGRAPH_BIN 需要使用绝对路径。")
    elif (local / "@colbymchenry/codegraph/npm-shim.js").is_file():
        cli = local / "@colbymchenry/codegraph/npm-shim.js"
    else:
        cli = local / ".bin/codegraph"
        if not cli.is_file():
            cli = Path(shutil.which("codegraph") or "")
    cli = cli.resolve()
    if not cli.is_file() or cli.suffix.lower() in {".cmd", ".bat"}:
        raise ScanError(503, _UNAVAILABLE)
    if cli.suffix.lower() == ".js":
        node = shutil.which("node")
        if node:
            return [str(Path(node).resolve()), str(cli)]
        raise ScanError(503, _UNAVAILABLE)
    if not os.access(cli, os.X_OK):
        raise ScanError(503, _UNAVAILABLE)
    return [str(cli)]


def _run(command, cwd, home, *args, timeout=8):
    # Never inherit tokens, user config, package manager hooks, or NODE_OPTIONS.
    env = {
        "HOME": str(home), "USERPROFILE": str(home), "PATH": os.defpath,
        "XDG_CONFIG_HOME": str(home), "XDG_CACHE_HOME": str(home),
        "CODEGRAPH_PARSE_WORKERS": "2", "CODEGRAPH_RESOLVE_WORKERS": "2",
        "CODEGRAPH_NO_DOWNLOAD": "1", "CODEGRAPH_NO_DAEMON": "1",
        "CODEGRAPH_TELEMETRY": "0", "DO_NOT_TRACK": "1", "GIT_CONFIG_NOSYSTEM": "1",
        "TMPDIR": str(home), "TEMP": str(home), "TMP": str(home), "CI": "1",
    }
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]
    # prlimit applies limits in the child, avoiding preexec_fn in a threaded API.
    limit = shutil.which("prlimit", path=os.defpath)
    if limit:
        command = [limit, "--cpu=300", "--fsize=536870912", "--core=0", "--", *command]
    with tempfile.TemporaryFile(dir=home) as output:
        with subprocess.Popen([*command, *args], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                              stdout=output, stderr=subprocess.DEVNULL, start_new_session=True) as proc:
            try:
                proc.wait(timeout)
            except subprocess.TimeoutExpired as exc:
                if os.name == "posix":
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                else:
                    proc.kill()
                raise ScanError(504, "CodeGraph 处理超时，请缩小调查范围或改用目录浏览。") from exc
            if proc.returncode:
                raise ScanError(502, "CodeGraph 执行失败，请检查本机安装或改用目录浏览。")
        output.seek(0)
        return output.read(_MIB).decode("utf-8").strip()


def _download(repo, ref, target):
    req = Request(f"https://codeload.github.com/{repo}/zip/{ref}", headers={"User-Agent": "ContribLens"})
    deadline = time.monotonic() + 25
    try:
        with build_opener(NoRedirect()).open(req, timeout=10) as response:
            while True:
                if time.monotonic() > deadline:
                    raise TimeoutError
                data = response.read(256 * 1024)
                if not data:
                    break
                if target.tell() + len(data) > _ARCHIVE:
                    raise ScanError(413, "仓库归档超过 64 MiB，请改用目录浏览。")
                target.write(data)
    except HTTPError as exc:
        exc.close()
        if exc.code == 404:
            raise ScanError(404, "未找到指定提交的公开源码。") from exc
        if exc.code in (403, 429):
            raise ScanError(429, "GitHub 暂时限制下载，请稍后重试。") from exc
        raise ScanError(502, "无法下载 GitHub 公开源码。") from exc
    except TimeoutError as exc:
        raise ScanError(504, "下载 GitHub 归档超时。") from exc
    except (URLError, OSError, HTTPException) as exc:
        raise ScanError(502, "无法下载 GitHub 公开源码。") from exc


def _source_path(path):
    if not valid_path(path) or len(path) > 800:
        return False
    parts = path.split("/")
    return (len(parts) <= 48 and Path(path).suffix.lower() in _SOURCE and
            all(not (p.startswith(".") or p.endswith((" ", ".")) or p.lower() in _IGNORED
                     or PureWindowsPath(p).is_reserved() or len(p.encode()) > 240) for p in parts))


def _unpack(archive, ref, root):
    # GitHub records the actual commit in the ZIP comment. A name matching the
    # requested SHA alone is insufficient, because refs can also be named.
    total = skipped = 0
    with ZipFile(archive) as z:
        if z.comment != ref.encode("ascii"):
            raise ScanError(409, "GitHub 归档与目标提交不一致。")
        if len(z.infolist()) > _ENTRIES:
            raise ScanError(413, "仓库文件数量超出索引限制。")
        for entry in z.infolist():
            if entry.is_dir():
                continue
            prefix, _, path = entry.filename.partition("/")
            mode = stat.S_IFMT(entry.external_attr >> 16)
            if (not prefix.endswith("-" + ref) or entry.orig_filename != entry.filename
                    or mode not in (0, stat.S_IFREG) or not _source_path(path)):
                continue
            if entry.file_size > _SINGLE:
                skipped += 1
                continue
            total += entry.file_size
            if total > _TOTAL:
                raise ScanError(413, "项目源码超过 192 MiB，请改用目录浏览。")
            data = z.read(entry)
            if b"\x00" in data:
                skipped += 1
                continue
            try:
                data.decode("utf-8")
            except UnicodeDecodeError:
                skipped += 1
                continue
            out = root / path
            out.parent.mkdir(parents=True, exist_ok=True)
            with out.open("xb") as fp:
                fp.write(data)
    if not total:
        raise ScanError(422, "此提交没有可索引的受支持源码。")
    return skipped


def _build(command, root, repo, ref):
    source = root / "src"
    source.mkdir()
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        if _run(command, root, tmp, "--version") != VERSION:
            raise ScanError(503, "请使用与本版本兼容的 CodeGraph " + VERSION + "。")
        with tempfile.TemporaryFile(dir=tmp) as archive:
            _download(repo, ref, archive)
            skipped = _unpack(archive, ref, source)
        _run(command, source, tmp, "init", "--local-only", "--yes", timeout=120)
        data = json.loads(_run(command, source, tmp, "status", "--json"))
    if (data["version"] != VERSION or data["index"]["state"] != "complete" or
            not (source / ".codegraph/codegraph.db").is_file()):
        raise ScanError(502, _FAILED)
    if not data["nodeCount"]:
        raise ScanError(422, "CodeGraph 没有找到可分析的源码符号。")
    warnings = []
    if skipped:
        warnings.append(f"跳过 {skipped} 个过大或非 UTF-8 文本文件。")
    errors = data["index"].get("filesWithParseErrors", 0)
    if errors:
        warnings.append(f"{errors} 个文件存在解析错误，调用关系可能不完整。")
    return dict(files=data["fileCount"], nodes=data["nodeCount"], edges=data["edgeCount"], warnings=warnings)


@contextmanager
def _exclusive(base):
    # The same deployment may run multiple processes sharing this cache.
    if not _SLOT.acquire(False):
        raise ScanError(429, "已有图谱任务在运行，请稍后重试。")
    try:
        with (base / ".lock").open("a+b") as lock:
            if os.name == "posix":
                import fcntl
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as exc:
                    raise ScanError(429, "已有图谱任务在运行，请稍后重试。") from exc
            yield
    finally:
        _SLOT.release()


def _prepare(root, repo, ref):
    ready = root / "stats.json"
    cached = ready.is_file() and (root / "src/.codegraph/codegraph.db").is_file()
    # Revalidate slightly early so follow-up tool calls can finish.
    expired = not cached or time.time() - ready.stat().st_mtime > _PUBLIC_TTL - 60
    if not cached:
        command = _binary()  # Check the capability before sending a repository name upstream.
    if expired:
        meta, _ = GitHub().get(f"/repos/{repo}")
        if (not isinstance(meta, dict) or meta.get("private") is not False or
                not valid_repo(meta.get("full_name")) or meta["full_name"].lower() != repo.lower()):
            raise ScanError(404, "只能调查公开仓库。")
    if cached:
        stats = json.loads(ready.read_text("utf-8"))
        if expired:
            ready.touch()
    else:
        with tempfile.TemporaryDirectory(dir=root.parent) as tmp:
            stage = Path(tmp)
            stats = _build(command, stage, repo, ref)
            (stage / "stats.json").write_text(json.dumps(stats), "utf-8")
            if root.exists():
                shutil.rmtree(root)
            stage.rename(root)
        # Only prune our own digest-named directories, never caller-supplied paths.
        folders = [p for p in root.parent.iterdir() if re.fullmatch("[0-9a-f]{64}", p.name)
                   and p != root and p.is_dir() and not p.is_symlink()]
        for old in sorted(folders, key=lambda p: p.stat().st_mtime, reverse=True)[_KEEP - 1:]:
            shutil.rmtree(old)
    os.utime(root)
    return dict(repo=repo, ref=ref, cached=cached, **stats)


def _clean(text, size):
    # Signatures can include default values, just as bodies can include literals.
    if _SECRET.search(text):
        return "〔已隐藏疑似凭据〕"
    return text[:size]


def _node(row, source=None, *, focus=False):
    path = row["file_path"]
    if (not _ID.fullmatch(row["id"]) or not _source_path(path)
            or row["start_line"] < 1 or row["kind"] in {"file", "import"}):
        return None
    item = dict(id=row["id"], name=_clean(row["name"], 200), path=path,
                line=row["start_line"], kind=row["kind"])
    if row["signature"]:
        item["signature"] = _clean(row["signature"], 320)
    if source is not None:
        file = source / path
        if file.resolve() != file or file.stat().st_size > _SINGLE:
            raise ScanError(409, _MISSING)
        start = row["start_line"] - 1
        end = min(start + (22 if focus else 4), row["end_line"])
        with file.open(encoding="utf-8") as f:
            snippet = "".join(islice(f, start, end)).rstrip()
        if snippet:
            item["snippet"] = _clean(snippet, 1500 if focus else 260)
    return item


_FIELDS = "n.id,n.name,n.kind,n.file_path,n.start_line,n.end_line,n.signature"


def _search(db, terms):
    # Use literal substrings, not user-provided FTS/LIKE syntax. Keep results
    # from weaker terms from crowding out exact matches for subsequent terms.
    groups = []
    for term in dict.fromkeys(word.lower() for word in terms):
        rows = db.execute(f"""
            SELECT {_FIELDS} FROM nodes n
            WHERE n.kind NOT IN ('file','import')
                AND (instr(lower(n.name), :word) OR instr(lower(n.file_path), :word) OR
                     instr(replace(lower(n.qualified_name), '::', '.'), :word))
            ORDER BY CASE WHEN lower(n.name)=:word THEN 0
                     WHEN replace(lower(n.qualified_name), '::', '.')=:word THEN 1
                     WHEN instr(lower(n.name), :word)=1 THEN 2
                     WHEN instr(lower(n.name), :word)>0 THEN 3
                     ELSE 4 END,
                n.kind NOT IN ('method','function','class'),
                length(n.name), n.file_path, n.start_line, n.id LIMIT 8
        """, {"word": term})
        groups.append([item for row in rows if (item := _node(row))])
    result = {}
    for pos in range(8):
        for group in groups:
            if pos < len(group):
                value = group[pos]
                result[value["id"]] = value
    return {"nodes": list(result.values())[:24]}


def _inspect(db, source, node_id):
    row = db.execute(f"SELECT {_FIELDS} FROM nodes n WHERE n.id=?", (node_id,)).fetchone()
    if not row or not (target := _node(row, source, focus=True)):
        raise ScanError(404, "未找到此版本中的符号，请重新搜索。")
    result = {"node": target, "truncated": False}
    # Never merge overloaded or same-named functions across classes or files.
    for key, endpoint, neighbour in (("callers", "target", "source"), ("callees", "source", "target")):
        rows = db.execute(f"""
            SELECT {_FIELDS} FROM edges e JOIN nodes n ON n.id=e.{neighbour}
            WHERE e.kind='calls' AND e.{endpoint}=? AND n.kind NOT IN ('file','import')
            GROUP BY n.id ORDER BY min(e.line),n.file_path,n.start_line,n.id LIMIT 13
        """, (node_id,)).fetchall()
        result[key] = [item for row in rows[:12] if (item := _node(row, source))]
        result["truncated"] |= len(rows) > 12
    return result


def _read(root, payload):
    ready = root / "stats.json"
    source = root / "src"
    path = source / ".codegraph/codegraph.db"
    if (not ready.is_file() or not path.is_file() or path.resolve() != path
            or time.time() - ready.stat().st_mtime > _PUBLIC_TTL):
        raise ScanError(409, _MISSING)
    deadline = time.monotonic() + 6
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        db.set_progress_handler(lambda: int(time.monotonic() > deadline), 10_000)
        if payload["action"] == "search":
            return _search(db, payload["terms"])
        return _inspect(db, source, payload["id"])


def graph(payload):
    """Only prepare can perform network I/O or execute the trusted CLI."""
    if os.getenv("CODEGRAPH_DISABLED") == "1":
        raise ScanError(503, "当前服务未启用 CodeGraph，可继续按文件浏览源码。")
    if not isinstance(payload, dict):
        raise ScanError(400, "请提供图谱请求。")
    action = payload.get("action")
    repo, ref = payload.get("repo"), payload.get("ref")
    fields = {"prepare": set(), "search": {"terms"}, "inspect": {"id"}}
    if (not isinstance(action, str) or action not in fields
            or set(payload) != {"action", "repo", "ref"} | fields[action]
            or not valid_repo(repo) or not isinstance(ref, str) or not SHA.fullmatch(ref)):
        raise ScanError(400, "请核对图谱操作、公开仓库名与提交 SHA。")
    if action == "search":
        terms = payload["terms"]
        if (not isinstance(terms, list) or not 1 <= len(terms) <= 6
                or not all(isinstance(t, str) and _TERM.fullmatch(t) for t in terms)):
            raise ScanError(400, "请提供 1 至 6 个符号关键词，每个最多 70 个字符。")
    if action == "inspect" and (not isinstance(payload["id"], str) or not _ID.fullmatch(payload["id"])):
        raise ScanError(400, "符号 ID 无效，请重新搜索。")
    try:
        configured = os.getenv("CODEGRAPH_CACHE_DIR")
        base = (Path(configured) if configured else Path.home() / ".cache/contriblens/codegraph-v1")
        base = base.expanduser().resolve() / "snapshots-v1"
        base.mkdir(mode=0o700, parents=True, exist_ok=True)
        ref = ref.lower()
        digest = hashlib.sha256(f"{repo.lower()}@{ref}".encode()).hexdigest()
        root = base / digest
        if root.is_symlink():
            raise ScanError(409, _MISSING)
        with _exclusive(base):
            if action == "prepare":
                return _prepare(root, repo, ref)
            return _read(root, payload)
    except (BadZipFile, json.JSONDecodeError, sqlite3.Error, OSError, ValueError, KeyError,
            AttributeError, RuntimeError, TypeError, EOFError) as exc:
        raise ScanError(502, _FAILED) from exc
