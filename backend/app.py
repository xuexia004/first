"""Same-origin FastAPI service for the desktop workspace and account API."""
import argparse
import json
from contextlib import asynccontextmanager, contextmanager

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

import assistant_local
import github_search
import lab
import server
from backend import discovery
from backend.accounts import install_accounts
from investigation import ScanError


@asynccontextmanager
async def lifespan(app):
    try:
        yield
    finally:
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


async def payload(request):
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise ScanError(415, "请使用 application/json。")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > server.BODY_LIMIT:
            raise ScanError(413, "请求正文不能超过 300 KiB。")
        body.extend(chunk)
    try:
        data = json.loads(body.decode())
    except (ValueError, RecursionError) as exc:
        raise ScanError(400, "请求正文需要有效的 UTF-8 JSON。") from exc
    if not isinstance(data, dict):
        raise ScanError(400, "请求正文必须是 JSON 对象。")
    return data


def create_app():
    app = FastAPI(lifespan=lifespan, docs_url=None, openapi_url=None, redoc_url=None)
    install_accounts(app)

    @app.middleware("http")
    async def headers(request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store" if request.url.path.startswith("/api/") else "no-cache"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' data:; font-src 'self' data:; "
            "style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
        )
        return response

    @app.exception_handler(ScanError)
    async def scan_error(_, exc):
        return JSONResponse({"error": str(exc)}, status_code=exc.status)

    @app.get("/api/health")
    def health():
        return {"status": "ok", "version": "0.4.0"}

    @app.get("/api/assistant")
    def capabilities():
        try:
            return assistant_local.capabilities()
        except ValueError as exc:
            raise ScanError(400, str(exc)) from exc

    @app.post("/api/lab")
    @app.post("/api/agent")
    @app.post("/api/assistant")
    async def execute(request: Request):
        path = request.scope["route"].path
        action = {"/api/agent": assistant_local.chat, "/api/assistant": assistant_local.propose,
                  "/api/lab": lab.run_lab}[path]
        with capacity(server.POST_SLOTS[path]):
            data = await payload(request)
            try:
                return await run_in_threadpool(action, data)
            except ScanError:
                raise
            except ValueError as exc:
                raise ScanError(400, str(exc)) from exc
            except Exception as exc:
                raise ScanError(500, "任务执行失败，请检查本地服务配置。") from exc

    @app.get("/api/discover")
    @app.get("/api/repository")
    @app.get("/api/issue-status")
    def explore(request: Request):
        path = request.scope["route"].path
        action, required, optional = {
            "/api/discover": (discovery.discover, set(), {"language"}),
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
    @app.get("/api/pr")
    def investigate(request: Request):
        kind = request.scope["route"].path.removeprefix("/api/")
        params = request.query_params
        keys = {"scan": {"repo"}, "search": {"q"}, "file": {"repo", "ref", "path"}}.get(kind, {"repo", "number"})
        if set(params) != keys or len(params.multi_items()) != len(keys):
            raise ScanError(400, "查询参数缺失、重复或不受支持。")
        if kind in ("scan", "search"):
            with capacity(server.SCAN_SLOT):
                return server.scan(params["repo"]) if kind == "scan" else github_search.search(params["q"])
        if kind == "evidence":
            with capacity(server.READ_SLOTS):
                return github_search.evidence(params["repo"], params["number"])
        return server.investigate(kind, **params)

    app.mount("/", StaticFiles(directory=server.DIST, html=True, check_dir=False))
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=3000)
    args = parser.parse_args()
    # OAuth query parameters must stay out of logs.
    uvicorn.run(create_app(), host=args.host, port=args.port, access_log=False, proxy_headers=False)
