"""Same-origin FastAPI service for the workspace and account API."""
import argparse
import asyncio
import json
import logging
import os
from pathlib import Path
from threading import BoundedSemaphore
from contextlib import asynccontextmanager, contextmanager

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

import assistant_local
import github_search
import lab
import server
from backend import checklist, codegraph, discovery, stars, trends
from backend.guide_cache import GuideCache
from backend.bulletins import Bulletins
from backend.accounts import install_accounts
from backend.guard import PublicGZip, SiteFiles, install_guard
from backend.site import install_site
from investigation import ScanError


@asynccontextmanager
async def lifespan(app):
    cleanup = getattr(app.state, "fork_cleanup", None)
    stop = asyncio.Event()

    async def watch():
        while not stop.is_set():
            try:
                await run_in_threadpool(cleanup.poll)
            except Exception:
                logging.warning("Fork cleanup check unavailable. No automatic retry of deletion.")
            try:
                await asyncio.wait_for(stop.wait(), 60)
            except TimeoutError:
                pass

    task = asyncio.create_task(watch()) if cleanup else None
    try:
        yield
    finally:
        stop.set()
        if task:
            await task
        if hasattr(app.state, "local_jobs"):
            await run_in_threadpool(app.state.local_jobs.close)
        engine = getattr(app.state, "account_engine", None)
        if engine is not None:
            await run_in_threadpool(engine.dispose)


@contextmanager
def capacity(slot):
    if not slot.acquire(blocking=False):
        raise ScanError(429, "已有任务在运行，请稍后重试。")
    try:
        yield
    finally:
        slot.release()


def _unique_fields(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("duplicate JSON key")
    return data


async def payload(request, path):
    media = request.headers.getlist("content-type")
    if len(media) != 1 or media[0].split(";")[0].strip().lower() != "application/json":
        raise ScanError(415, "请使用 application/json。")
    body = bytearray()
    limit = 4 * 1024 * 1024 if path == "/api/local-jobs" else server.BODY_LIMIT
    try:
        async with asyncio.timeout(15):
            async for chunk in request.stream():
                if len(body) + len(chunk) > limit:
                    raise ScanError(413, f"请求正文不能超过 {limit // 1024} KiB。")
                body.extend(chunk)
        data = json.loads(body.decode(), object_pairs_hook=_unique_fields)
        # Reject non-finite values and unpaired Unicode surrogates at the boundary.
        json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
    except TimeoutError as exc:
        raise ScanError(408, "读取请求正文超时。") from exc
    except (ClientDisconnect, ValueError, RecursionError) as exc:
        raise ScanError(400, "请求正文需要有效的 UTF-8 JSON，字段不得重复。") from exc
    if not isinstance(data, dict):
        raise ScanError(400, "请求正文必须是 JSON 对象。")
    allowed = {
        "/api/local-jobs": {"action", "id", "spec"},
        "/api/codex/result": {"id"},
        "/api/verification/result": {"id", "commit", "patchSha256"},
        "/api/graph": {"repo", "ref", "action", "terms", "id"},
        "/api/agent": {"messages", "context", "tools", "provider"},
        "/api/contribution-checklist": {"repo", "ref", "provider"},
        "/api/pr-draft": {"mode", "title", "summary", "path", "body", "provider", "verification"},
        "/api/assistant": {"title", "description", "path", "original", "provider"},
        "/api/lab": ({"action", "title", "number"} if data.get("action") == "example"
                     else {"action", "path", "original", "edited", "example"}),
    }
    if not data.keys() <= allowed[path]:
        raise ScanError(400, "请求包含不支持的字段。")
    if path == "/api/assistant":
        title = data.get("title")
        if not isinstance(title, str) or not title.strip() or len(title) > 1024 or "\x00" in title:
            raise ScanError(400, "请提供有效的 Issue 标题。")
        try:
            lab.validate_path(data.get("path"))
        except ValueError as exc:
            raise ScanError(400, "请指定仓库内的文件路径。") from exc
    return data


def create_app(local_dir=None):
    app = FastAPI(lifespan=lifespan, docs_url=None, openapi_url=None, redoc_url=None)
    install_accounts(app, local_dir)
    feeds = Bulletins(local_dir)
    guides = GuideCache(local_dir)
    # Only the loopback workspace can run two Pi threads alongside a checklist.
    # Hosted services retain their existing shared model budget.
    chat_slots = BoundedSemaphore(2) if local_dir is not None else None

    @app.get("/api/news")
    def news(topic: str):
        return feeds.read(topic)

    @app.get("/api/repositories")
    def repositories(request: Request):
        params = request.query_params
        if not set(params) <= {"q", "language", "topic", "stars", "sort", "page"} or len(params.multi_items()) != len(params):
            raise ScanError(400, "仓库检索参数无效。")
        with capacity(server.SCAN_SLOT):
            return discovery.search_repositories(**params)

    @app.exception_handler(ScanError)
    async def scan_error(_, exc):
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
        return JSONResponse({"error": str(exc)}, status_code=exc.status, headers=headers)

    @app.get("/api/health")
    def health():
        return {"status": "ok", "version": "0.7.0"}

    if local_dir is not None:
        from backend.codex_results import check_local_request, read_result, take_verification

        if hasattr(app.state, "local_identity"):
            from backend.local_jobs import LocalJobs
            app.state.local_jobs = LocalJobs(local_dir)

            @app.post("/api/local-jobs")
            async def local_job(request: Request):
                check_local_request(request)
                actor = await run_in_threadpool(app.state.local_identity, request)
                if isinstance(actor, Response):
                    return actor
                data = await payload(request, "/api/local-jobs")
                return await run_in_threadpool(app.state.local_jobs.request, actor[0], data)

        @app.post("/api/codex/result")
        async def codex_result(request: Request):
            check_local_request(request)
            data = await payload(request, "/api/codex/result")
            body = await run_in_threadpool(read_result, data.get("id"), _unique_fields)
            return Response(body, media_type="application/json")

        @app.post("/api/verification/result")
        async def verification_result(request: Request):
            check_local_request(request)
            data = await payload(request, "/api/verification/result")
            body = await run_in_threadpool(take_verification, data, _unique_fields)
            return Response(body, media_type="application/json")

    @app.get("/api/assistant")
    def capabilities():
        try:
            return assistant_local.capabilities()
        except ValueError as exc:
            raise ScanError(400, str(exc)) from exc

    @app.post("/api/graph")
    @app.post("/api/lab")
    @app.post("/api/agent")
    @app.post("/api/pr-draft")
    @app.post("/api/contribution-checklist")
    @app.post("/api/assistant")
    async def execute(request: Request):
        path = request.scope["route"].path
        action = {"/api/agent": assistant_local.chat, "/api/assistant": assistant_local.propose,
                  "/api/contribution-checklist": lambda data: checklist.analyze(data, guides.read),
                  "/api/pr-draft": assistant_local.pr_draft,
                  "/api/lab": lab.run_lab, "/api/graph": codegraph.graph}[path]
        slot = chat_slots if path == "/api/agent" and chat_slots is not None else server.POST_SLOTS[path]
        with capacity(slot):
            data = await payload(request, path)
            try:
                return await run_in_threadpool(action, data)
            except ScanError:
                raise
            except ValueError as exc:
                raise ScanError(400, str(exc)) from exc
            except Exception as exc:
                raise ScanError(500, "任务执行失败，请检查本地服务配置。") from exc

    @app.get("/api/discover")
    @app.get("/api/contributing")
    @app.get("/api/trends")
    @app.get("/api/repo-stars")
    @app.get("/api/star-repos")
    @app.get("/api/repository")
    @app.get("/api/related-prs")
    @app.get("/api/issue-status")
    def explore(request: Request):
        path = request.scope["route"].path
        action, required, optional = {
            "/api/discover": (discovery.discover, set(), {"language", "refresh"}),
            "/api/contributing": (guides.read, {"repo"}, {"ref", "refresh"}),
            "/api/trends": (trends.trends, set(), {"days", "metric"}),
            "/api/repo-stars": (stars.repo_stars, {"repos"}, set()),
            "/api/star-repos": (stars.search_repos, set(), {"minStars", "maxStars", "language"}),
            "/api/related-prs": (github_search.related_prs, {"repo", "number"}, set()),
            "/api/repository": (discovery.repository, {"repo"}, set()),
            "/api/issue-status": (discovery.issue_status, {"repo", "number"}, {"page"}),
        }[path]
        params = request.query_params
        if not required <= set(params) <= required | optional or len(params.multi_items()) != len(params):
            raise ScanError(400, "查询参数缺失、重复或不受支持。")
        with capacity(server.READ_SLOTS):
            return action(**params)

    @app.get("/api/scan")
    @app.get("/api/search")
    @app.get("/api/evidence")
    @app.get("/api/context")
    @app.get("/api/file")
    @app.get("/api/tree")
    @app.get("/api/pr")
    @app.get("/api/feedback")
    @app.get("/api/branch-pr")
    def investigate(request: Request):
        kind = request.scope["route"].path.removeprefix("/api/")
        params = request.query_params
        keys = {"scan": {"repo"}, "search": {"q"}}.get(kind,
            {"repo", "ref", "path"} if kind in ("file", "tree") else {"repo", "number"})
        if kind == "scan" and "quick" in params:
            keys.add("quick")
        if kind == "branch-pr":
            keys = {"repo", "fork", "branch", "base"}
        if kind == "feedback":
            keys |= {"source", "page"}
        if kind == "pr" and "issue" in params:
            keys.add("issue")
        if kind == "context" and params.get("ref"):
            keys.add("ref")
        if set(params) != keys or len(params.multi_items()) != len(keys):
            raise ScanError(400, "查询参数缺失、重复或不受支持。")
        if kind in ("scan", "search"):
            with capacity(server.SCAN_SLOT):
                return server.scan_request(**params) if kind == "scan" else github_search.search(params["q"])
        if kind == "evidence":
            with capacity(server.READ_SLOTS):
                return github_search.evidence(params["repo"], params["number"])
        return server.investigate(kind, **params)

    install_site(app)
    app.add_middleware(PublicGZip, minimum_size=1000, compresslevel=5)
    install_guard(app)
    app.mount("/", SiteFiles(directory=server.DIST, html=True, check_dir=False))
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=3000)
    parser.add_argument("--data-dir", type=Path, help="Local workspace storage for loopback installations")
    parser.add_argument("--deepseek", action="store_true",
                        help="Also enable a DeepSeek key configured for the official Anthropic-compatible endpoint")
    args = parser.parse_args()
    if args.deepseek and not os.getenv("DEEPSEEK_API_KEY"):
        if os.getenv("ANTHROPIC_BASE_URL", "").rstrip("/") == "https://api.deepseek.com/anthropic":
            os.environ["DEEPSEEK_API_KEY"] = os.getenv("ANTHROPIC_AUTH_TOKEN", "")
    local_dir = None
    if args.host in ("127.0.0.1", "localhost", "::1") and not os.getenv("APP_ORIGIN", "").startswith("https://"):
        base = Path(os.getenv("LOCALAPPDATA") or Path.home() / ".local" / "share")
        local_dir = (args.data_dir or base / "ContribLens").resolve()
        if local_dir.is_relative_to(server.DIST.resolve()):
            parser.error("Data directory must be outside the static site")
        os.environ.setdefault("APP_ORIGIN", f"http://{'[::1]' if args.host == '::1' else args.host}:{args.port}")
    # OAuth query parameters must stay out of logs.
    uvicorn.run(create_app(local_dir), host=args.host, port=args.port, access_log=False, proxy_headers=False)
