"""Read a single finished result from the current user's local Codex workspace."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat

from contriblens_codex import MAX_PATCH, MAX_RESULT, SENSITIVE, UNSAFE_TEXT, validate_patch_path, validate_report
from investigation import ScanError


def direct_origin(request):
    """A capability hint for GET /api/session. POST must also verify Origin."""
    headers = request.headers
    hosts = headers.getlist("host")
    if (not request.client or request.client.host not in ("127.0.0.1", "::1")
            or len(hosts) != 1 or not re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?", hosts[0])
            or os.getenv("CONTRIBLENS_TRUSTED_PROXY", "").strip() or os.getenv("CONTRIBLENS_HTTPS_EDGE") == "1"
            or any(h in {"forwarded", "via", "x-real-ip"} or h.startswith("x-forwarded-") for h in headers)):
        return None
    return f"{request.scope['scheme']}://{hosts[0]}"


def check_local_request(request):
    origin = direct_origin(request)
    if not origin or request.headers.getlist("origin") != [origin]:
        raise ScanError(403, "请在本机工作台直接收回结果。")
    if request.query_params:
        raise ScanError(400, "请仅通过 JSON 正文指定任务编号。")


def _read(task_id):
    directory = Path.home()
    for part in (".contriblens", "codex", task_id):
        directory /= part
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_reparse_tag", 0):
            raise ValueError()
    path = directory / "result.json"
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or getattr(info, "st_reparse_tag", 0)
            or info.st_size > MAX_RESULT):
        raise ValueError()
    with path.open("rb") as source:
        if not os.path.samestat(info, os.fstat(source.fileno())):
            raise ValueError()
        return source.read(MAX_RESULT + 1)


def read_result(task_id, unique_fields):
    if not isinstance(task_id, str) or not re.fullmatch("[a-f0-9]{32}", task_id):
        raise ScanError(400, "任务编号无效。")
    try:
        raw = _read(task_id)
        if len(raw) > MAX_RESULT:
            raise ValueError()
        data = json.loads(raw.decode(), object_pairs_hook=unique_fields)
        if (not isinstance(data, dict) or set(data) != {
                "schema", "id", "repo", "issue", "baseSha", "patch", "patchSha256", "paths",
                "summary", "verification", "tests", "risks", "mode"}
                or data["schema"] != "contriblens.codex.result.v1" or data["id"] != task_id
                or data["mode"] not in ("codex", "manual")
                or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}", data["repo"])
                or type(data["issue"]) is not int or not 0 < data["issue"] <= 2147483647
                or not re.fullmatch("[a-f0-9]{40}", data["baseSha"])
                or not isinstance(data["paths"], list) or not 1 <= len(data["paths"]) <= 100
                or not isinstance(data["patch"], str) or not data["patch"].startswith("diff --git ")
                or UNSAFE_TEXT.search(data["patch"]) or re.search(r"\r(?!\n)", data["patch"])):
            raise ValueError()
        for path in data["paths"]:
            validate_patch_path(path)
        patch = data["patch"].encode()
        headers = re.findall(r"^diff --git [^\n]*", data["patch"], re.M)
        if (len(patch) > MAX_PATCH or hashlib.sha256(patch).hexdigest() != data["patchSha256"]
                or len({p.lower() for p in data["paths"]}) != len(data["paths"])
                or headers != [f"diff --git a/{p} b/{p}" for p in data["paths"]]
                or re.search(r"^(?:GIT binary patch|Binary files |old mode |new mode |rename |copy )", data["patch"], re.M)
                or validate_report(data)["tests"] != data["tests"]
                or SENSITIVE.search(json.dumps(data, ensure_ascii=False))):
            raise ValueError()
        return raw
    except FileNotFoundError:
        raise ScanError(404, "尚未找到本机执行结果，请等待任务完成。") from None
    except (OSError, ValueError, TypeError, RecursionError):
        raise ScanError(400, "本机结果文件无效或不安全，请检查后重新收回。") from None
