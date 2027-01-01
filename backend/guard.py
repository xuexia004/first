"""HTTPS boundary, limited request budgets and public asset policy for the ASGI server."""
from collections import OrderedDict, deque
from ipaddress import ip_address
from math import ceil
import os
import re
from threading import Lock
from time import monotonic
from urllib.parse import quote

from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.gzip import GZipMiddleware

from .accounts import _configured_origin

# Anonymous GitHub data only. Keep credentials, sync records, patches and model replies out of gzip.
PUBLIC_READS = {"/api/" + name for name in (
    "scan", "search", "discover", "contributing", "repository", "repositories", "news", "repo-stars", "star-repos",
    "related-prs", "trends", "issue-status", "context", "file", "tree", "evidence", "pr", "branch-pr", "feedback"
)}
FINGERPRINT = re.compile(r"/assets/[^/]+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2|webp|png|svg)")
CSP = (
    "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; "
    "style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; "
    "form-action 'self' https://github.com"
)


def api_path(path):
    return path == "/api" or path.startswith("/api/")


class SiteFiles(StaticFiles):
    async def __call__(self, scope, receive, send):
        # Unknown API routes never need a frontend build. StaticFiles checks
        # its directory before dispatching to get_response.
        if api_path(scope["path"]):
            return await JSONResponse({"error": "找不到该接口。"}, 404)(scope, receive, send)
        return await super().__call__(scope, receive, send)


class PublicGZip(GZipMiddleware):
    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if path.startswith("/_reports/") or (api_path(path) and path not in PUBLIC_READS):
            return await self.app(scope, receive, send)
        return await super().__call__(scope, receive, send)


def budget(path):
    # Per minute, per client. Separate login, expensive work, and normal session polling.
    if path == "/api/local-jobs":
        return "local-jobs", 120
    if path == "/api/contributing":
        return "contributing", 10
    if path in ("/api/search", "/api/scan", "/api/discover", "/api/repositories", "/api/star-repos", "/api/related-prs"):
        return "search", 12
    if path in ("/api/repo-stars", "/api/trends"):
        return "rankings", 20
    if path in PUBLIC_READS:
        return "read", 90
    if path.startswith("/api/auth/") or path == "/api/logout":
        return "auth", 24
    if path in ("/api/agent", "/api/assistant", "/api/pr-draft", "/api/contribution-checklist"):
        return "model", 24
    if path == "/api/graph":
        return "graph", 36
    if path == "/api/lab":
        return "lab", 48
    return "other", 240


class RateLimits:
    """One process, bounded peer storage. Never log addresses or use cookies to identify guests."""

    def __init__(self):
        self.hits = OrderedDict()
        self.lock = Lock()

    def retry_after(self, path, peer):
        group, limit = budget(path)
        # An ephemeral process hash is sufficient for bucketing. Retain no raw IP.
        peer = hash(peer)
        with self.lock:
            now = monotonic()
            # A shared ceiling also bounds bursts from many distinct addresses.
            accepted = []
            for key, count in (((group, None), limit * 8), ((group, peer), limit)):
                if key not in self.hits and len(self.hits) >= 4096:
                    self.hits.popitem(last=False)
                history = self.hits.setdefault(key, deque())
                self.hits.move_to_end(key)
                while history and history[0] <= now - 60:
                    history.popleft()
                if len(history) >= count:
                    return max(1, ceil(history[0] + 60 - now))
                accepted.append(history)
            for history in accepted:
                history.append(now)
        return 0


def install_guard(app):
    origin = os.getenv("APP_ORIGIN", "").strip()
    proxy = os.getenv("CONTRIBLENS_TRUSTED_PROXY", "").strip()
    # Owner-only previews are already HTTPS at the upstream access gate. This flag
    # never enables forwarded headers and must not be set on an exposed HTTP listener.
    edge = os.getenv("CONTRIBLENS_HTTPS_EDGE") == "1"
    secure = origin.startswith("https://")
    if (edge and proxy) or ((proxy or edge) and not secure):
        raise ValueError("Use one HTTPS proxy mode with an HTTPS APP_ORIGIN")
    if origin:
        _configured_origin(origin)
    if proxy:
        proxy = str(ip_address(proxy))
    limits = RateLimits()

    async def process(request, call_next, path):
        peer = request.client.host if request.client else "unknown"
        host = request.headers.get("host", "")
        scheme = request.scope["scheme"]
        health = path == "/api/health" and peer in ("127.0.0.1", "::1") and request.method == "GET"
        if secure and not edge and not health:
            if proxy and peer == proxy:
                if request.headers.getlist("x-forwarded-proto") == ["https"]:
                    scheme = request.scope["scheme"] = "https"
                forwarded = request.headers.getlist("x-forwarded-for")
                if len(forwarded) == 1:
                    try:
                        peer = str(ip_address(forwarded[0]))
                    except ValueError:
                        pass  # Ambiguous proxy chains share a budget.
            if scheme != "https":
                # Do not replay writes or OAuth query parameters over redirects.
                if request.method not in ("GET", "HEAD") or api_path(path):
                    return JSONResponse({"error": "请通过 HTTPS 访问。"}, 403)
                return RedirectResponse(origin + quote(path), 308)
            if host.lower() != origin[8:].lower():
                return JSONResponse({"error": "站点地址不匹配。"}, 400)

        if api_path(path) and path != "/api/health":
            if len(request.scope.get("query_string", b"")) > 8192:
                return JSONResponse({"error": "请求参数过长。"}, 414)
            wait = limits.retry_after(path, peer)
            if wait:
                return JSONResponse({"error": f"操作过于频繁，请在 {wait} 秒后重试。"}, 429,
                                    headers={"Retry-After": str(wait)})
            if request.method in ("POST", "PUT", "PATCH", "DELETE"):
                origins = request.headers.getlist("origin")
                allowed = {origin or f"{scheme}://{host}"}
                if edge and re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?", host):
                    allowed.add(f"{scheme}://{host}")  # Local browser checks behind the preview gate.
                if (request.headers.get("sec-fetch-site", "same-origin") != "same-origin"
                        or (origins and (len(origins) != 1 or origins[0] not in allowed))):
                    return JSONResponse({"error": "请从本站提交请求。"}, 403)
            elif path in PUBLIC_READS and request.headers.get("sec-fetch-site") in ("same-site", "cross-site"):
                return JSONResponse({"error": "请从本站查询。"}, 403)
        return await call_next(request)

    @app.middleware("http")
    async def guard(request, call_next):
        path = request.scope["path"]
        response = await process(request, call_next, path)
        headers = response.headers
        if api_path(path):
            headers["Cache-Control"] = "no-store"
            headers["Cross-Origin-Resource-Policy"] = "same-origin"
        elif response.status_code in (200, 304) and FINGERPRINT.fullmatch(path):
            headers["Cache-Control"] = "public, max-age=31536000, immutable"
        else:
            headers.setdefault("Cache-Control", "no-cache")
        headers["X-Content-Type-Options"] = "nosniff"
        headers["X-Frame-Options"] = "DENY"
        headers["Referrer-Policy"] = "no-referrer"
        headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=(), payment=()"
        headers["Content-Security-Policy"] = CSP
        if edge or request.scope["scheme"] == "https":
            headers["Strict-Transport-Security"] = "max-age=31536000"
        return response
