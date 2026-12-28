"""Password login for the loopback-only SQLite installation."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import secrets
from threading import BoundedSemaphore

from fastapi import Request
from fastapi.responses import JSONResponse
from sqlalchemy import create_engine, delete, func, text
from sqlalchemy.engine import URL
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from .models import Base, BrowserSession, User

LOOPBACK = ("127.0.0.1", "localhost", "::1")
_slots = BoundedSemaphore(2)


def _windows_protect(data: bytes, *, decrypt=False) -> bytes:
    """Use Windows DPAPI in current-user scope. Never display an interactive prompt."""
    import ctypes as ct
    from ctypes import wintypes

    class Blob(ct.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ct.c_void_p)]

    crypt = ct.WinDLL("crypt32", use_last_error=True)
    kernel = ct.WinDLL("kernel32", use_last_error=True)
    transform = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    transform.argtypes = [ct.POINTER(Blob), ct.c_void_p, ct.c_void_p, ct.c_void_p,
                          ct.c_void_p, wintypes.DWORD, ct.POINTER(Blob)]
    transform.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ct.c_void_p]
    kernel.LocalFree.restype = ct.c_void_p
    buf = ct.create_string_buffer(data)
    src, dst = Blob(len(data), ct.addressof(buf)), Blob()
    try:
        if not transform(ct.byref(src), None, None, None, None, 1, ct.byref(dst)):
            raise ct.WinError(ct.get_last_error())
        return ct.string_at(dst.data, dst.size)
    finally:
        ct.memset(src.data, 0, src.size)
        if dst.data:
            ct.memset(dst.data, 0, dst.size)
            kernel.LocalFree(dst.data)


def github_credentials(directory: Path, origin: str):
    """Only use the local GitHub application on its registered origin."""
    path = directory / "github-client.dpapi"
    if os.name != "nt" or not path.is_file():
        return None
    try:
        values = json.loads(_windows_protect(path.read_bytes(), decrypt=True))
        if values["origin"] == origin:
            return values["client_id"], values["client_secret"]
    except (OSError, ValueError, KeyError, TypeError):
        logging.warning("Unable to open local GitHub OAuth credentials for this Windows user.")
    return None


def local_engine(directory: Path):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    engine = create_engine(URL.create("sqlite", database=str(directory / "workspace.sqlite3")),
                           connect_args={"timeout": 8, "check_same_thread": False}, hide_parameters=True)
    Base.metadata.create_all(engine)
    with engine.begin() as db:
        db.exec_driver_sql("""CREATE TABLE IF NOT EXISTS local_credentials (
            name TEXT PRIMARY KEY COLLATE NOCASE, owner INTEGER UNIQUE NOT NULL REFERENCES users(github_id),
            salt BLOB NOT NULL, verifier BLOB NOT NULL)""")
    return engine


def _derive(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=2**17, r=8, p=1, dklen=32, maxmem=192*1024**2)


def mount(app, engine, session_cookie, cookie_args, ttl: timedelta):
    def fail(message, status=400):
        return JSONResponse({"error": message}, status)

    def authenticate(name, password, register, previous):
        if not _slots.acquire(blocking=False):
            return fail("登录请求较多，请稍后再试。", 429)
        try:
            with Session(engine) as db, db.begin():
                if register:
                    # Local IDs are negative, so they cannot alias a GitHub identity.
                    uid = -(secrets.randbits(62) + 1)
                    salt = secrets.token_bytes(16)
                    verifier = _derive(password, salt)
                    db.add(User(github_id=uid, login=name))
                    db.flush()
                    db.execute(text("INSERT INTO local_credentials VALUES (:name, :owner, :salt, :verifier)"),
                               dict(name=name, owner=uid, salt=salt, verifier=verifier))
                else:
                    row = db.execute(text("SELECT * FROM local_credentials WHERE name=:name"), {"name": name}).first()
                    verifier = _derive(password, row.salt if row else secrets.token_bytes(16))
                    if not row or not secrets.compare_digest(verifier, row.verifier):
                        return fail("用户名或密码不正确。", 401)
                    uid = row.owner
                raw = secrets.token_urlsafe(32)
                db.execute(delete(BrowserSession).where(
                    (BrowserSession.expires_at <= func.now()) |
                    (BrowserSession.digest == hashlib.sha256(previous.encode()).hexdigest())))
                db.add(BrowserSession(digest=hashlib.sha256(raw.encode()).hexdigest(), owner_id=uid,
                                      csrf=secrets.token_urlsafe(32), expires_at=datetime.now(timezone.utc) + ttl))
        except IntegrityError:
            return fail("用户名已被使用，请直接登录或更换名称。", 409)
        except SQLAlchemyError:
            return fail("本机数据库暂不可用，请稍后再试。", 503)
        finally:
            _slots.release()
        response = JSONResponse({"ok": True}, 201 if register else 200)
        response.set_cookie(session_cookie, raw, max_age=int(ttl.total_seconds()), **cookie_args)
        return response

    @app.post("/api/auth/local/register")
    @app.post("/api/auth/local/login")
    async def local_login(request: Request):
        if (request.url.hostname not in LOOPBACK or not request.client or request.client.host not in LOOPBACK
                or request.headers.get("origin") != str(request.base_url).rstrip("/")):
            return fail("请在本机工作台登录。", 403)
        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
            return fail("请使用 JSON。", 415)
        try:
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > 4096:
                    return fail("登录信息过长。", 413)
                body.extend(chunk)
            data = json.loads(body.decode())
            if not isinstance(data, dict) or data.keys() != {"username", "password"}:
                raise ValueError
            name, password = data["username"].strip(), data["password"]
            if not re.fullmatch(r"[a-zA-Z0-9_\-\u4e00-\u9fff]{2,32}", name):
                return fail("用户名需为 2 至 32 位，可用中文、字母、数字、下划线和短横线。")
            if not isinstance(password, str) or not 10 <= len(password) <= 128 or not password.strip():
                return fail("密码需为 10 至 128 个字符。")
            password.encode()
        except (AttributeError, ValueError, RecursionError, ClientDisconnect):
            return fail("请填写有效的用户名和密码。")
        return await run_in_threadpool(authenticate, name, password, request.url.path.endswith("/register"),
                                       request.cookies.get(session_cookie, ""))
