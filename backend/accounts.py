"""Same-origin GitHub login and opt-in account sync for ContribLens."""
import base64
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import os
import re
import secrets
from typing import Literal
from urllib.parse import urlencode, urlsplit

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, RedirectResponse, Response
from pydantic import ValidationError
from sqlalchemy import create_engine, delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from .github_setup import Registration
from . import local_accounts
from .models import BrowserSession, LoginAttempt, User, database_url
from .projection import Change
from .sync import apply_change, snapshot

CALLBACK = "/api/auth/github/callback"
ATTEMPT_TTL = timedelta(minutes=10)
SESSION_TTL = timedelta(days=7)
MAX_BODY = 512 * 1024
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
PRIVATE = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}


def _digest(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def _json(data: dict, status=200):
    return JSONResponse(data, status_code=status, headers=PRIVATE)


def _error(status: int, message: str):
    return _json({"error": message}, status)


def _configured_origin(origin: str) -> str:
    parts = urlsplit(origin)
    valid = (
        origin == f"{parts.scheme}://{parts.netloc}"
        and re.fullmatch(r"(?:[A-Za-z0-9.-]+|\[::1\])(?::[0-9]+)?", parts.netloc)
        and parts.port != 0
        and (
            parts.scheme == "https"
            or (parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost", "::1"))
        )
    )
    if not valid:
        raise ValueError("APP_ORIGIN must be a bare HTTPS origin (HTTP for loopback only)")
    return origin


@dataclass(frozen=True, repr=False)
class GitHub:
    client_id: str
    client_secret: str
    origin: str

    @property
    def callback(self):
        return self.origin + CALLBACK

    def authorization_url(self, state: str, verifier: str):
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        return "https://github.com/login/oauth/authorize?" + urlencode({
            "client_id": self.client_id, "redirect_uri": self.callback, "scope": "",
            "state": state, "code_challenge": challenge, "code_challenge_method": "S256",
        })

    def identity(self, code: str, verifier: str, transport) -> tuple[int, str]:
        # Keep the provider token in this function only. No repository scopes or email.
        with httpx.Client(transport=transport, timeout=10, follow_redirects=False) as client:
            exchange = client.post(
                "https://github.com/login/oauth/access_token",
                data={"client_id": self.client_id, "client_secret": self.client_secret,
                      "code": code, "code_verifier": verifier, "redirect_uri": self.callback},
                headers={"Accept": "application/json"},
            )
            exchange.raise_for_status()
            token = exchange.json()["access_token"]
            if not isinstance(token, str) or not token or not token.isascii() or not token.isprintable():
                raise ValueError("invalid token")
            profile = client.get(
                "https://api.github.com/user",
                headers={"Accept": "application/vnd.github+json", "Authorization": f"Bearer {token}"},
            )
            profile.raise_for_status()
            data = profile.json()
        uid, login = data["id"], data["login"]
        if type(uid) is not int or not 0 < uid < 2**63 or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", login):
            raise ValueError("invalid identity")
        return uid, login


def install_accounts(app: FastAPI, local_dir=None):
    """Missing configuration keeps the guest workspace available without a database."""
    settings = [os.getenv(name, "").strip() for name in (
        "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "APP_ORIGIN", "DATABASE_URL"
    )]
    provider = engine = registration = None
    directory = os.getenv("GITHUB_APP_SETUP_DIR", "").strip()
    local = local_dir is not None and not settings[3] and not directory
    if local:
        engine = local_accounts.local_engine(local_dir)
        if settings[2] and not any(settings[:2]):
            stored = local_accounts.github_credentials(local_dir, settings[2])
            if stored:
                settings[:2] = stored
        if all(settings[:3]):
            provider = GitHub(*settings[:2], _configured_origin(settings[2]))
    elif all(settings) or (directory and all(settings[2:]) and not any(settings[:2])):
        origin = _configured_origin(settings[2])

        def activate(credentials):
            nonlocal provider
            if credentials:
                provider = GitHub(*credentials, origin)

        if all(settings):
            activate(settings[:2])
        else:
            registration = Registration(directory, origin)
            activate(registration.credentials())
        engine = create_engine(
            database_url(), pool_pre_ping=True, hide_parameters=True,
            connect_args={"connect_timeout": 5}, pool_timeout=5,
        )
    app.state.account_engine = engine

    if registration:
        registration.mount(app, engine, activate)
    secure = bool(registration or (provider and provider.origin.startswith("https://")))
    cookie_base = ("__Host-" if secure else "") + "contriblens_"
    cookie_args = dict(httponly=True, secure=secure, samesite="lax", path="/")
    session_cookie, oauth_cookie = cookie_base + "session", cookie_base + "oauth"
    if local:
        session_cookie = "contriblens_local_session"
        local_accounts.mount(app, engine, session_cookie, cookie_args, SESSION_TTL)

    @app.get("/api/auth/github")
    def login():
        if not provider:
            return _error(503, "暂未配置 GitHub 登录，可以继续使用游客模式。")
        state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        try:
            with Session(engine) as db, db.begin():
                for table in (LoginAttempt, BrowserSession):
                    db.execute(delete(table).where(table.expires_at <= func.now()))
                db.add(LoginAttempt(
                    digest=_digest(state + "." + verifier),
                    expires_at=datetime.now(timezone.utc) + ATTEMPT_TTL,
                ))
        except SQLAlchemyError:
            return _error(503, "登录服务暂不可用，请稍后重试。")
        response = RedirectResponse(provider.authorization_url(state, verifier), 302, headers=PRIVATE)
        response.set_cookie(oauth_cookie, verifier, max_age=int(ATTEMPT_TTL.total_seconds()), **cookie_args)
        return response

    @app.get(CALLBACK)
    def callback(request: Request):
        failed = RedirectResponse("/?auth=error", 303, headers=PRIVATE)
        query = request.query_params
        state = query.get("state", "")
        verifier = request.cookies.get(oauth_cookie, "")
        if not (provider and TOKEN.fullmatch(state) and TOKEN.fullmatch(verifier) and len(query.getlist("state")) == 1):
            return failed
        try:
            # Consume the one-time challenge before the network calls. A callback in
            # another browser lacks the PKCE cookie and cannot consume this attempt.
            with Session(engine) as db, db.begin():
                consumed = db.scalar(delete(LoginAttempt).where(
                    LoginAttempt.digest == _digest(state + "." + verifier),
                    LoginAttempt.expires_at > func.now(),
                ).returning(LoginAttempt.digest))
            if not consumed:
                return failed
            failed.delete_cookie(oauth_cookie, **cookie_args)
            code = query.get("code", "")
            if "error" in query or len(query.getlist("code")) != 1 or not 0 < len(code) <= 1024:
                return failed
            uid, login_name = provider.identity(code, verifier, getattr(app.state, "github_http", None))
            session = secrets.token_urlsafe(32)
            with Session(engine) as db, db.begin():
                prior = request.cookies.get(session_cookie, "")
                if TOKEN.fullmatch(prior):
                    db.execute(delete(BrowserSession).where(BrowserSession.digest == _digest(prior)))
                from sqlalchemy.dialects.sqlite import insert as sqlite_insert
                upsert = sqlite_insert if local else insert
                db.execute(upsert(User).values(github_id=uid, login=login_name).on_conflict_do_update(
                    index_elements=[User.github_id], set_={"login": login_name}
                ))
                db.add(BrowserSession(
                    digest=_digest(session), owner_id=uid, csrf=secrets.token_urlsafe(32),
                    expires_at=datetime.now(timezone.utc) + SESSION_TTL,
                ))
        except (SQLAlchemyError, httpx.HTTPError, ValueError, TypeError, KeyError):
            return failed
        response = RedirectResponse("/", 303, headers=PRIVATE)
        response.delete_cookie(oauth_cookie, **cookie_args)
        response.set_cookie(session_cookie, session, max_age=int(SESSION_TTL.total_seconds()), **cookie_args)
        return response

    def authorized(request: Request, operation: Literal["session", "snapshot", "logout", "change", "local-user"],
                   body: bytearray | None = None):
        raw = request.cookies.get(session_cookie, "")
        features = {"local": True} if local else {}
        if operation == "session" and local_dir is not None:
            # The local reader is mounted independently of the account engine.
            from .codex_results import direct_origin
            origin = direct_origin(request)
            if origin and (not settings[2] or origin == settings[2]):
                features["localCodex"] = True
        guest = _json({"configured": provider is not None, "user": None, **features,
                       **({"setup": True} if registration and not provider else {})})
        denied = guest if operation == "session" else _error(401, "登录已失效，请重新登录。")
        if not engine or not TOKEN.fullmatch(raw):
            return denied
        try:
            with Session(engine) as db, db.begin():
                if local and request.method != "GET":
                    db.connection().exec_driver_sql("BEGIN IMMEDIATE")
                query = select(BrowserSession).where(
                    BrowserSession.digest == _digest(raw), BrowserSession.expires_at > func.now()
                )
                if request.method != "GET":
                    query = query.with_for_update()
                session = db.scalar(query)
                if not session:
                    return denied
                uid = session.owner_id
                if operation == "session":
                    return _json({"configured": provider is not None, "csrf": session.csrf,
                                  **features,
                                  "user": {"id": str(uid) if uid > 0 else f"local-{-uid}",
                                           "login": db.get(User, uid).login}})
                token = request.headers.get("x-csrf-token", "")
                if not secrets.compare_digest(token.encode(), session.csrf.encode()):
                    return _error(403, "登录身份已变化，请刷新页面。")
                if operation == "snapshot":
                    tag, data = snapshot(
                        db, session, request.headers.get("if-none-match"),
                        omit_conversations=request.headers.get("x-omit-conversations") == "1",
                    )
                    response = Response(status_code=304, headers=PRIVATE) if data is None else _json(data)
                    response.headers["ETag"] = tag
                    response.headers["Vary"] = "X-Omit-Conversations"
                    return response
                origin = str(request.base_url).rstrip("/") if local else provider.origin
                if request.headers.get("origin") != origin:
                    return _error(403, "请求来源无效。")
                if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
                    return _error(415, "请使用 JSON。")
                if operation == "local-user" and local:
                    return uid, db.get(User, uid).login
                if operation == "logout":
                    db.delete(session)
                    response = _json({"ok": True})
                    response.delete_cookie(session_cookie, **cookie_args)
                    response.delete_cookie(oauth_cookie, **cookie_args)
                    return response
                try:
                    change = Change.model_validate_json(body)
                except ValidationError:
                    return _error(422, "同步内容或版本无效。")
                status, data = apply_change(db, uid, change)
                if local and uid > 0 and status == 200 and change.kind == "note":
                    fork_cleanup.detach(db, uid, change.key, change.value)
                return _json(data, status)
        except SQLAlchemyError:
            return _error(503, "账号服务暂不可用，请稍后重试。")

    if local:
        from . import fork_cleanup
        app.state.local_identity = lambda request: authorized(request, "local-user")
        fork_cleanup.mount(app, engine, app.state.local_identity)

    @app.get("/api/session")
    def current_session(request: Request):
        return authorized(request, "session")

    @app.post("/api/logout")
    def logout(request: Request):
        return authorized(request, "logout")

    @app.get("/api/sync")
    def read_sync(request: Request):
        return authorized(request, "snapshot")

    @app.put("/api/sync")
    async def write_sync(request: Request):
        body = bytearray()
        try:
            async for chunk in request.stream():
                if len(body) + len(chunk) > MAX_BODY:
                    return _error(413, "单条同步记录不能超过 512 KiB。")
                body.extend(chunk)
        except ClientDisconnect:
            return _error(400, "请求已中断。")
        return await run_in_threadpool(authorized, request, "change", body)
