"""Look up public GitHub evidence without checking out or executing repository files."""

import base64
import hashlib
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import PurePosixPath
from urllib.parse import quote

SHA = re.compile(r"[0-9a-fA-F]{40}")
FILE_LIMIT = 100 * 1024
PATH_LIMIT = 5000
STOP_WORDS = set("""
    and are can for from has have how into issue its not our please python repo sdk
    should src test tests that the their then there this was what when which will with
    would you your github com https
""".split())
SOURCE_EXTENSIONS = set("""
    .py .pyi .ts .js .tsx .jsx .go .rb .php .java .kt .rs .swift .c .cpp .h .cs .vue .svelte
""".split())


class ScanError(Exception):
    def __init__(self, status, message, *, retry_after=0):
        self.status = status
        self.retry_after = retry_after
        super().__init__(message)


def valid_path(path):
    return (
        isinstance(path, str) and 0 < len(path) <= 1024
        and not re.search(r"[\\:\x00-\x1f\x7f]|\ufffd|%[a-fA-F0-9]{2}", path)
        and all(part not in ("", ".", "..") for part in path.split("/"))
    )


def terms(text):
    separated = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text)
    return set(re.findall(r"[^\W_]{3,}", separated.casefold())) - STOP_WORDS


def rank_paths(tree, issue):
    """Prefer explicit file mentions, then title matches, then terms in the description."""
    title = issue["title"]
    body = (issue.get("body") or "")[:16000]
    primary, secondary = terms(title), terms(body)
    mentions = set(re.findall(r"[\w./-]+\.\w+", (title + " " + body).casefold()))

    # A brief can constrain the target to a document but still cite code
    # for context. Recognize these project-file names without an extension.
    text = (title + " " + body).casefold()
    named_docs = set(re.findall(r"\b(readme|contributing|changelog|license)\b", text))
    only_docs = {
        name for name in named_docs
        if re.search(rf"\b{name}(?:\.\w+)?[ -]only\b|\bonly (?:edit |update |change )?(?:the )?{name}\b", text)
    }

    def rank(path):
        file = PurePosixPath(path)
        stem, tokens = terms(file.stem), terms(path)
        score = 100 * (path.casefold() in mentions) + 50 * (file.name.casefold() in mentions)
        if file.stem.casefold() in named_docs and file.suffix.casefold() in ("", ".md", ".rst", ".txt"):
            score += 250 if file.stem.casefold() in only_docs else 32
            score += 10 if len(file.parts) == 1 else 0
        score += 10 * len(primary & tokens) + 6 * len(primary & stem)
        score += 3 * len(secondary & tokens) + 2 * len(secondary & stem)
        score += 3 * (file.suffix.lower() in SOURCE_EXTENSIONS)
        score += 2 * bool({"src", "test", "tests"} & set(file.parts))
        return -score, len(file.parts), path

    paths = []
    guides = []
    for entry in tree["tree"]:
        if entry["type"] != "blob" or entry.get("mode") == "120000":
            continue
        path = entry["path"]
        if not valid_path(path) or entry.get("size", 0) > FILE_LIMIT:
            continue
        paths.append(path)
        file = PurePosixPath(path.casefold())
        if file.stem == "contributing" and str(file.parent) in (".github", ".", "docs"):
            guides.append(((".github", ".", "docs").index(str(file.parent)), path))

    guide = min(guides)[1] if guides else None
    paths.sort(key=rank)
    truncated = bool(tree["truncated"]) or len(paths) > PATH_LIMIT
    paths = paths[:PATH_LIMIT]
    if guide and guide not in paths:
        paths[-1] = guide
    return {"paths": paths, "truncated": truncated, "guide": guide}


def _head(client, repo, branch):
    commits, _ = client.get(f"/repos/{repo}/commits?sha={quote(branch, safe='')}&per_page=1")
    if not commits:
        raise ScanError(409, "默认分支还没有提交。")
    ref = commits[0]["sha"]
    tree_ref = commits[0]["commit"]["tree"]["sha"]
    if not SHA.fullmatch(ref) or not SHA.fullmatch(tree_ref):
        raise ScanError(502, "GitHub 返回的提交信息不完整。")
    return ref, tree_ref


def revision(client, repo, branch, pinned=""):
    ref, tree_ref = _head(client, repo, pinned or branch)
    if pinned and ref.lower() != pinned.lower():
        raise ScanError(409, "GitHub 返回的提交与工作区版本不匹配。")
    return ref, tree_ref


def context(client, repo, meta, number, pinned=""):
    branch = meta["default_branch"]
    if not branch:
        raise ScanError(409, "仓库还没有默认分支。")
    issue, _ = client.get(f"/repos/{repo}/issues/{number}")
    if "pull_request" in issue:
        raise ScanError(422, "请输入 Issue 编号，此编号属于 PR。")
    ref, tree_ref = revision(client, repo, branch, pinned)
    tree, _ = client.get(f"/repos/{repo}/git/trees/{tree_ref}?recursive=1")
    return {"branch": branch, "ref": ref, **rank_paths(tree, issue)}


def directory(client, repo, meta, ref, path):
    """One non-recursive tree at a pinned commit, independent of the ranked path index."""
    if path != "" and not valid_path(path):
        raise ScanError(400, "请提供有效的仓库相对目录路径。")
    if not (ref == "" and path == "") and (not isinstance(ref, str) or not SHA.fullmatch(ref)):
        raise ScanError(400, "请提供完整的 40 位提交 SHA。")
    branch = meta["default_branch"]
    if not branch:
        raise ScanError(409, "仓库还没有默认分支。")
    if not ref:
        ref, _ = _head(client, repo, branch)
    # The Git Trees API understands commit:path. Unlike Contents, this exposes
    # symlinks and submodules as such and does not dereference them for browsing.
    revision = quote(f"{ref}:{path}" if path else ref, safe="")
    tree, _ = client.get(f"/repos/{repo}/git/trees/{revision}")
    if not isinstance(tree["tree"], list) or type(tree["truncated"]) is not bool:
        raise ScanError(502, "GitHub 返回的目录信息不完整。")
    truncated = tree["truncated"] or len(tree["tree"]) > PATH_LIMIT
    entries = []
    prefix = path + "/" if path else ""
    for entry in tree["tree"][:PATH_LIMIT]:
        name = entry["path"]
        if not valid_path(name) or "/" in name or not valid_path(prefix + name):
            truncated = True
            continue
        kind, mode = entry["type"], entry["mode"]
        item = {"name": name}
        if kind == "tree" and mode == "040000":
            item["kind"] = "dir"
        elif kind == "blob" and mode in ("100644", "100755"):
            size = entry["size"]
            if type(size) is not int or size < 0:
                raise ScanError(502, "GitHub 返回的文件大小无效。")
            item.update(kind="file", size=size)
        elif kind == "blob" and mode == "120000":
            item["kind"] = "symlink"
        elif kind == "commit" and mode == "160000":
            item["kind"] = "submodule"
        else:
            truncated = True
            continue
        entries.append(item)
    entries.sort(key=lambda item: (item["kind"] != "dir", item["name"].casefold()))
    return {"branch": branch, "ref": ref, "path": path, "entries": entries, "truncated": truncated}


def source_file(client, repo, ref, path, *, expected_sha=None):
    encoded = quote(path, safe="/")
    data, _ = client.get(f"/repos/{repo}/contents/{encoded}?ref={ref}")
    if (not isinstance(data, dict) or data.get("type") != "file" or data.get("path") != path
            or "target" in data or "submodule_git_url" in data):
        raise ScanError(422, "请选择仓库中的普通文件。")
    if expected_sha is not None and data.get("sha") != expected_sha:
        raise ScanError(409, "GitHub 返回的文件与目录中的版本不一致。")
    if data["size"] > FILE_LIMIT:
        raise ScanError(413, "文件超过 100 KiB，暂不支持预览。")
    if data["encoding"] != "base64":
        raise ScanError(415, "只支持 UTF-8 纯文本文件。")
    try:
        raw = base64.b64decode(data["content"].replace("\n", ""), validate=True)
    except ValueError as exc:
        raise ScanError(502, "GitHub 返回的文件编码无效。") from exc
    if len(raw) != data["size"] or len(raw) > FILE_LIMIT:
        raise ScanError(502, "GitHub 返回的文件大小不一致。")
    try:
        content = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ScanError(415, "只支持 UTF-8 纯文本文件。") from exc
    if re.search(r"[\x00-\x08\x0e-\x1f\x7f]", content):
        raise ScanError(415, "暂不支持预览二进制文件。")
    return {"path": path, "content": content, "url": f"https://github.com/{repo}/blob/{ref}/{encoded}"}


_FENCE_PREFIX = r"^(?: {0,3}>[ \t]?)* {0,3}"
_FENCE_START = (_FENCE_PREFIX + r"(?:(?:[-*+]|[0-9]{1,9}[.)])[ \t]{1,4})?"
                r"(?P<fence>`{3,}(?=[^`\n]*$)|~{3,})[^\n]*")
_INDENT = r"^(?: {4}| {0,3}\t)"
_FEEDBACK_TOKEN = re.compile(
    _FENCE_START + "|" + _INDENT + r"[^\n]*"
    r"|(?P<ticks>`+)|\\[\\`]|(?P<comment><!--)"
    r"|(?P<wrap></?(?:details|summary|strong)\b[^<>\n]*>)", re.M | re.I,
)


def _trim_feedback(text):
    text = re.sub(r"^(?:[ \t]*\r?\n)+", "", text).rstrip()
    # Leading indentation is significant for the first code block.
    return text if re.match(_INDENT + "|" + _FENCE_START, text, re.M) else text.lstrip()


def _feedback_text(text):
    """Hide template comments and unwrap review details only outside Markdown code."""
    chunks, intro, pos = [], None, 0
    while token := _FEEDBACK_TOKEN.search(text, pos):
        chunks.append(text[pos:token.start()])
        pos = token.end()
        if token["comment"]:
            end = text.find("-->", pos)
            pos = end + 3 if end >= 0 else len(text)
            # Removing a comment must not turn adjacent fragments into a link.
            if (token.start() and pos < len(text) and not text[token.start() - 1].isspace()
                    and not text[pos].isspace()):
                chunks.append(" ")
        elif token["wrap"]:
            if intro is None and token["wrap"].lower().startswith("<details"):
                intro = _trim_feedback("".join(chunks))
        else:
            if fence := token["fence"]:
                # A shorter run or a run of the other character is literal code.
                pattern = _FENCE_PREFIX + rf"{fence[0]}{{{len(fence)},}}[ \t\r]*$"
                close = re.compile(pattern, re.M).search(text, pos)
                pos = close.end() if close else len(text)
            elif ticks := token["ticks"]:
                # Unmatched backticks do not protect comments later in the paragraph.
                pattern = _FENCE_START + rf"|(?P<end>(?<!`)`{{{len(ticks)}}}(?!`))|\n[ \t\r]*\n"
                close = re.compile(pattern, re.M).search(text, pos)
                if close and close["end"]:
                    pos = close.end()
            chunks.append(text[token.start():pos])
    chunks.append(text[pos:])
    return _trim_feedback("".join(chunks)), intro


def recent_reviews(client, repo, number):
    """Keep the latest submitted human and bot reviews separate from comment counts."""
    latest = {}
    try:
        for page in range(1, 4):
            rows, more = client.get(f"/repos/{repo}/pulls/{number}/reviews?per_page=100&page={page}")
            if not isinstance(rows, list):
                return None
            for row in rows:
                if row["state"] == "PENDING":
                    continue
                user = row.get("user") or {}
                bot = user.get("type") == "Bot" or user.get("login", "").endswith("[bot]")
                body, intro = _feedback_text(row.get("body") or "")
                if intro is not None:
                    body = intro
                excerpt = " ".join(body.strip().lstrip("# ").replace("**", "").split())
                latest[bot] = {
                    "id": row["id"], "author": user.get("login") or "ghost", "bot": bot,
                    "state": row["state"], "submittedAt": row["submitted_at"],
                    "excerpt": excerpt[:180] + ("…" if len(excerpt) > 180 else ""),
                }
            if not more:
                return sorted(latest.values(), key=lambda r: r["submittedAt"], reverse=True)
    except (ScanError, AttributeError, KeyError, TypeError, ValueError):
        pass
    # Do not present the first page as current or block the core PR status.
    return None


def branch_pr(client, repo, fork, branch, base):
    """Match the live branch tip and both repositories, never just the PR title."""
    fork_repo = f"{fork}/{repo.split('/')[1]}"
    meta, _ = client.get(f"/repos/{fork_repo}")
    if (meta["private"] or meta["full_name"].lower() != fork_repo.lower()
            or (meta.get("parent") or {}).get("full_name", "").lower() != repo.lower()):
        raise ScanError(409, "该公开 Fork 与目标上游不匹配。")
    info, _ = client.get(f"/repos/{fork_repo}/branches/{quote(branch, safe='')}")
    sha = info["commit"]["sha"]
    if info["name"] != branch or not SHA.fullmatch(sha):
        raise ScanError(409, "无法核对来源分支和提交。")
    head = quote(f"{fork}:{branch}", safe="")
    rows, more = client.get(f"/repos/{repo}/pulls?state=all&head={head}&base={quote(base, safe='')}&per_page=100")
    matches = []
    for pr in rows:
        src, dst = pr["head"], pr["base"]
        if (src["ref"] != branch or dst["ref"] != base or
                (src.get("repo") or {}).get("full_name", "").lower() != fork_repo.lower()
                or dst["repo"]["full_name"].lower() != repo.lower()):
            continue
        if src["sha"] == sha:
            matches.append(pr["number"])
        elif pr["state"] == "open":
            raise ScanError(409, "同一分支已有开放 PR，但提交尚未同步，请稍后核对。")
    if more or len(matches) > 1:
        raise ScanError(409, "无法确定唯一 PR，请按编号关联。")
    return {"sha": sha, "number": matches[0] if matches else None}


FEEDBACK_LIMIT = 12000
FEEDBACK_PATHS = {
    "issue": "issues/{}/comments",
    "reply": "issues/{}/comments",  # PR conversation, distinct from review threads
    "review": "pulls/{}/reviews",
    "inline": "pulls/{}/comments",
}


def _feedback_item(row, source):
    if source == "review" and row["state"] == "PENDING":
        return None
    user = row.get("user") or {}
    author = user.get("login") or "ghost"
    posted = row["submitted_at" if source == "review" else "created_at"]
    updated = row.get("updated_at") or posted
    for value in (posted, updated):
        if not datetime.fromisoformat(value).tzinfo:
            raise ValueError("timestamp")
    if type(row["id"]) is not int or not 0 < row["id"] < 2**53:
        raise ValueError("id")
    body, intro = _feedback_text(row.get("body") or "")
    item = {
        "id": row["id"], "author": author,
        "bot": user.get("type") == "Bot" or author.lower().endswith("[bot]"),
        "association": row.get("author_association") or "NONE",
        "createdAt": posted, "updatedAt": updated,
        "body": body[:FEEDBACK_LIMIT], "truncated": len(body) > FEEDBACK_LIMIT,
    }
    if intro and len(intro) <= 430:
        item["intro"] = intro
    if item["truncated"]:
        # Edits beyond the preview can also lack an updated_at timestamp.
        item["tailHash"] = hashlib.sha256(body[FEEDBACK_LIMIT:].encode()).hexdigest()
    if source == "review":
        item["state"] = row["state"]
    if source == "inline":
        item.update(path=row["path"], line=row.get("line"), originalLine=row.get("original_line"),
                    parent=row.get("in_reply_to_id"), reviewId=row.get("pull_request_review_id"))
    return item


def feedback_page(client, repo, number, source, page):
    """Load both ends of a long discussion without polling every page in between."""
    prefix = f"/repos/{repo}/" + FEEDBACK_PATHS[source].format(number) + "?per_page=100&page="

    def read(n):
        path = prefix + str(n)
        rows, more = client.get(path)
        if not isinstance(rows, list):
            raise ScanError(502, "GitHub 返回的讨论数据不完整。")
        items = [_feedback_item(row, source) for row in rows]
        return [item for item in items if item], more, getattr(client, "last_pages", {}).get(path)

    items, more, last = read(page)
    result = {"items": items, "more": more}
    if page == 1 and more and last and last > 1:
        try:
            recent, later, _ = read(last)
            if not later:
                result.update(items=items + recent, more=last > 2, last=last)
        except (ScanError, AttributeError, KeyError, TypeError, ValueError):
            # The first page remains useful. The UI indicates incomplete coverage.
            pass
    return result


def _feedback(client, repo, issue, number, data):
    def load(source):
        # Skip two expensive requests when GitHub explicitly reports no comments.
        count = {"reply": "comments", "inline": "review_comments"}.get(source)
        if count and data.get(count) == 0:
            return {"items": [], "more": False}
        try:
            return feedback_page(client, repo, issue if source == "issue" else number, source, 1)
        except (ScanError, KeyError, TypeError, ValueError, AttributeError):
            return None  # Unknown and empty have different display and cache semantics.

    with ThreadPoolExecutor(max_workers=3) as pool:
        parts = dict(zip(FEEDBACK_PATHS, pool.map(load, FEEDBACK_PATHS)))
    return {"issue": issue, "parts": parts}


def pull_request(client, repo, number, issue=None):
    data, _ = client.get(f"/repos/{repo}/pulls/{number}")
    state = data["state"]
    if state not in ("open", "closed") or data["number"] != number:
        raise ScanError(502, "GitHub 返回的 PR 信息不完整。")
    if data.get("merged") or data.get("merged_at"):
        state = "merged"
    elif state == "open" and data.get("draft"):
        state = "draft"
    status = {
        "number": number,
        "title": data["title"],
        "url": f"https://github.com/{repo}/pull/{number}",
        "state": state,
        "updatedAt": data["updated_at"],
        "comments": data["comments"] + data.get("review_comments", 0),
    }
    if issue is None:
        status["reviews"] = recent_reviews(client, repo, number)
    else:
        status["feedback"] = _feedback(client, repo, issue, number, data)
    return status
