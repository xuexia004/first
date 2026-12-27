"""Single-owner GitHub App registration, enabled only on an access-controlled site."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
from tempfile import NamedTemporaryFile

import httpx
from fastapi import Request
from fastapi.responses import JSONResponse, RedirectResponse
from sqlalchemy import delete, func
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from .models import LoginAttempt

START = "/api/auth/github/setup"
FINISH = START + "/callback"
TTL = timedelta(minutes=30)
COOKIE = "__Host-contriblens_registration"
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")


def _digest(state, nonce):
    return sha256(f"register.{state}.{nonce}".encode()).hexdigest()


class Registration:
    """One private installation. Configuration is immutable through the web UI."""

    def __init__(self, directory, origin):
        if not origin.startswith("https://"):
            raise ValueError("GitHub App registration requires a private HTTPS origin")
        self.origin = origin
        self.path = Path(directory) / "github-client.json"
        if (not self.path.parent.is_dir() or self.path.parent.stat().st_mode & 0o077 or
                not os.access(self.path.parent, os.W_OK | os.X_OK)):
            raise ValueError("GitHub App setup requires a private, writable directory (0700)")

    def credentials(self):
        if self.path.exists():
            values = json.loads(self.path.read_text(encoding="utf-8"))
            if values["origin"] != self.origin:
                raise ValueError("GitHub App was created for another origin")
            return values["client_id"], values["client_secret"]
        return None

    def save(self, data):
        # A manifest conversion also returns a private key and webhook secret.
        # Neither is used, persisted, logged or forwarded to the browser.
        keys = {name: data[name] for name in ("client_id", "client_secret")}
        if not all(isinstance(v, str) and re.fullmatch(r"[a-zA-Z0-9_.-]{6,256}", v) for v in keys.values()):
            raise ValueError("Invalid GitHub App response")
        with NamedTemporaryFile("w", dir=self.path.parent, encoding="utf-8") as f:
            json.dump({"origin": self.origin, **keys}, f)
            f.flush()
            os.fsync(f.fileno())
            # Publish atomically and never overwrite an existing client.
            os.link(f.name, self.path)

    def mount(self, app, engine, activate):
        cookie_args = dict(httponly=True, secure=True, samesite="lax", path="/")

        @app.post(START)
        def prepare(request: Request):
            if self.path.exists():
                return JSONResponse({"error": "登录已配置，请刷新页面。"}, 409)
            if (request.headers.get("origin") != self.origin or
                    request.headers.get("content-type") != "application/json" or
                    request.headers.get("sec-fetch-site", "same-origin") != "same-origin"):
                return JSONResponse({"error": "请在本站个人空间发起创建。"}, 403)
            state, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
            try:
                with Session(engine) as db, db.begin():
                    db.execute(delete(LoginAttempt).where(LoginAttempt.expires_at <= func.now()))
                    db.add(LoginAttempt(digest=_digest(state, nonce), expires_at=datetime.now(timezone.utc) + TTL))
            except SQLAlchemyError:
                return JSONResponse({"error": "无法保存授权请求，请稍后重试。"}, 503)
            manifest = {
                "name": "ContribLens-" + secrets.token_hex(4),
                "url": self.origin,
                "redirect_url": self.origin + FINISH,
                "callback_urls": [self.origin + "/api/auth/github/callback"],
                "hook_attributes": {"active": False, "url": self.origin + "/api/github/webhook"},
                "public": False,
                "default_permissions": {},
                "default_events": [],
                "request_oauth_on_install": False,
            }
            result = JSONResponse({"state": state, "manifest": manifest})
            result.set_cookie(COOKIE, nonce, max_age=int(TTL.total_seconds()), **cookie_args)
            return result

        @app.get(FINISH)
        def complete(request: Request):
            failure = RedirectResponse("/?auth=setup-error#space/account", 303)
            q = request.query_params
            state, nonce = q.get("state", ""), request.cookies.get(COOKIE, "")
            if (self.path.exists() or len(q.getlist("state")) != 1 or
                    not TOKEN.fullmatch(state) or not TOKEN.fullmatch(nonce)):
                return failure
            try:
                with Session(engine) as db, db.begin():
                    used = db.scalar(delete(LoginAttempt).where(
                        LoginAttempt.digest == _digest(state, nonce), LoginAttempt.expires_at > func.now()
                    ).returning(LoginAttempt.digest))
                if not used:
                    return failure
                failure.delete_cookie(COOKIE, **cookie_args)
                code = q.get("code", "")
                if len(q.getlist("code")) != 1 or not re.fullmatch(r"[a-zA-Z0-9_-]{1,256}", code) or "error" in q:
                    return failure
                with httpx.Client(transport=getattr(app.state, "github_http", None), timeout=15,
                                  follow_redirects=False) as client:
                    response = client.post(
                        f"https://api.github.com/app-manifests/{code}/conversions",
                        headers={"Accept": "application/vnd.github+json"},
                    )
                    response.raise_for_status()
                    self.save(response.json())
                activate(self.credentials())
            except (KeyError, TypeError, ValueError, OSError, SQLAlchemyError, httpx.HTTPError):
                return failure
            result = RedirectResponse("/api/auth/github", 303)
            result.delete_cookie(COOKIE, **cookie_args)
            return result
