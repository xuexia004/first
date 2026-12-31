"""Read public contribution instructions at one verified GitHub commit."""

from dataclasses import dataclass
from functools import lru_cache
from math import ceil
from pathlib import PurePosixPath
from threading import Lock
from time import monotonic, time

import investigation
from backend.discovery import repository
from server import GitHub, ScanError, cached_error, valid_repo

_LOCATIONS = (".github", "", "docs", "doc")
_EXTENSIONS = (".md", ".rst", ".markdown", ".txt", "")
_FILES = 3
_CHARACTERS = 64 * 1024
_INVALID = (KeyError, IndexError, TypeError, AttributeError, ValueError)


def _index(client, repo, root, problems):
    """Query shallow trees, not every possible name or an unbounded recursive index."""
    folders = {"": ("", root)}
    guides, templates = [], []

    def visit(folder, multiple=False):
        if folder not in folders:
            return
        parent, sha = folders[folder]
        try:
            data, _ = client.get(f"/repos/{repo}/git/trees/{sha}")
            entries = data["tree"]
            if (data["sha"] != sha or not isinstance(entries, list)
                    or type(data["truncated"]) is not bool):
                raise ValueError
            if data["truncated"] or len(entries) > investigation.PATH_LIMIT:
                problems.append("目录索引不完整。")
            for row in entries[:investigation.PATH_LIMIT]:
                if not isinstance(row, dict) or not isinstance(row.get("path"), str):
                    problems.append("部分目录条目无法识别。")
                    continue
                name = row["path"]
                path = parent + name
                if "/" in name or not investigation.valid_path(path):
                    continue
                sha_ok = isinstance(row.get("sha"), str) and investigation.SHA.fullmatch(row["sha"])
                if row.get("type") == "tree" and row.get("mode") == "040000":
                    if sha_ok:
                        folders[path.lower()] = (path + "/", row["sha"])
                    continue
                file = PurePosixPath(name.lower())
                stem = file.stem
                if multiple and (not file.suffix or name.startswith(".")):
                    continue
                if file.suffix not in _EXTENSIONS or not (multiple or stem in ("contributing", "pull_request_template")):
                    continue
                if (row.get("type") != "blob" or row.get("mode") not in ("100644", "100755")
                        or not sha_ok or type(row.get("size")) is not int
                        or not 0 < row["size"] <= investigation.FILE_LIMIT):
                    problems.append("有文件不是可读取的普通文本或超过 100 KiB。")
                    continue
                kind = "guide" if not multiple and stem == "contributing" else "template"
                rank = _LOCATIONS.index(folder) if not multiple else len(_LOCATIONS)
                target = guides if kind == "guide" else templates
                target.append((rank, _EXTENSIONS.index(file.suffix), path, row["sha"], kind))
        except ScanError as exc:
            problems.append(str(exc))
        except _INVALID:
            problems.append("仓库目录格式不完整。")

    visit("")
    visit(".github")
    for folder in ("docs", "doc"):
        if not guides or not templates:
            visit(folder)
    if not templates:
        for folder in _LOCATIONS:
            directory = (folder + "/" if folder else "") + "pull_request_template"
            if directory in folders:
                visit(directory, multiple=True)
                break
    guides.sort()
    templates.sort()
    # Reserve space for both kinds even if a repository maintains several guides.
    candidates = guides[:1] + templates[:1] + guides[1:] + templates[1:]
    if len(candidates) > _FILES:
        problems.append("仅展示优先级最高的三份文件。")
    return candidates[:_FILES]


def _load(repo, requested):
    meta = repository(repo)
    repo, branch = meta["repo"], meta["defaultBranch"]
    client = GitHub()
    if not branch:
        raise ScanError(409, "仓库还没有默认分支。")
    ref, tree = investigation.revision(client, repo, branch, requested)
    files, problems = [], []
    for _, _, path, sha, kind in _index(client, repo, tree, problems):
        try:
            source = investigation.source_file(client, repo, ref, path, expected_sha=sha)
            content = source["content"]
            if not content.strip():
                raise ValueError
            truncated = len(content) > _CHARACTERS
            if truncated:
                end = content.rfind("\n", 0, _CHARACTERS)
                source["content"] = content[:end + 1 if end > 0 else _CHARACTERS]
                problems.append("部分原文较长，请打开文件查看全文。")
            files.append({**source, "kind": kind, "sha": sha, "truncated": truncated})
        except ScanError as exc:
            problems.append(str(exc))
        except _INVALID:
            problems.append("GitHub 返回的文件内容不完整。")

    status = "ready" if files else "missing"
    if problems:
        status = "partial" if files else "unavailable"
    result = {"repo": repo, "ref": ref, "status": status, "files": files, "fetchedAt": time()}
    if problems:
        result["reason"] = problems[0]
    if problems and client.retry_after:
        result["reason"] = "GitHub 请求频率超限，请稍后重试。"
        result["retryAfter"] = client.retry_after
    return result


@dataclass
class _Snapshot:
    data: dict | None = None
    error: tuple[int, str, int] | None = None
    expires: float = 0
    refresh_at: float = 0


# A small fixed set of locks keeps simultaneous opens of the same repo together.
_LOCKS = tuple(Lock() for _ in range(64))


@lru_cache(maxsize=48)
def _snapshot(repo, ref):
    return _Snapshot()


def read(repo, ref=None, refresh="0"):
    if not valid_repo(repo) or (ref is not None and (not isinstance(ref, str) or not investigation.SHA.fullmatch(ref))):
        raise ScanError(400, "请输入有效的仓库名及可选的 40 位提交 SHA。")
    if refresh not in ("0", "1"):
        raise ScanError(400, "刷新参数无效。")
    repo, ref = repo.lower(), (ref or "").lower()
    with _LOCKS[hash(repo) % len(_LOCKS)]:
        entry = _snapshot(repo, ref)
        now = monotonic()
        if entry.expires > now:
            if entry.error:
                raise cached_error(entry.error, entry.expires - now)
            if "retryAfter" in entry.data:
                return {**entry.data, "retryAfter": ceil(entry.expires - now)}
            if refresh != "1" or now < entry.refresh_at:
                return entry.data
        try:
            data = _load(repo, ref)
        except (ScanError, *_INVALID) as exc:
            entry.error = (exc.status, str(exc), exc.retry_after) if isinstance(exc, ScanError) else (
                502, "GitHub 返回的信息不完整。", 0)
            delay = entry.error[2] or (60 if entry.error[0] == 429 else 15)
            entry.expires = monotonic() + delay
            raise cached_error(entry.error, delay) from exc
        ttl = 300 if data["status"] in ("ready", "missing") else 60
        now = monotonic()
        entry.data, entry.error = data, None
        entry.expires = now + data.get("retryAfter", ttl)
        entry.refresh_at = now + data.get("retryAfter", 30)
        if not ref:
            # Pinning a workspace to the just-displayed head costs no more requests.
            pinned = _snapshot(repo, data["ref"].lower())
            pinned.data, pinned.error, pinned.expires = data, None, entry.expires
            pinned.refresh_at = entry.refresh_at
        return data
