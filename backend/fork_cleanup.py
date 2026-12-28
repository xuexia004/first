"""Local-only, per-contribution opt-in. No API route accepts a deletion request."""
import json
import os
import time

import httpx
from fastapi import Request
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from . import fork_checks as github
from .fork_checks import Preserve, require
from .local_accounts import LOOPBACK, _windows_protect
from .models import Record

INTERVAL = 1800
ACTIVE = ("waiting", "retry", "confirm")
SELECT = "SELECT * FROM fork_cleanup WHERE owner=? AND task=? AND number=?"
WAIT = "等待合并。本机服务运行时每 30 分钟检查一次。"
ERROR = "GitHub 核验不完整，保留仓库，稍后重查。"


def linked(value, number):
    note = value or {}
    pr = ((note.get("work") or {}).get("pr") or {}).get("tracked") or {}
    return not (note.get("issue") or {}).get("demo") and pr.get("number") == number


def detach(db, uid, key, value):
    """Invalidate in-flight workers in the same transaction as unlinking the PR."""
    for number, in db.execute(text(
        "SELECT number FROM fork_cleanup WHERE owner=:owner AND task=:task AND status IN "
        "('registered','waiting','confirm','retry')"), {"owner": uid, "task": key}):
        if not linked(value, number):
            db.execute(text("UPDATE fork_cleanup SET token=NULL,status='paused',"
                            "message='已解除关联，停止清理。',version=version+1 "
                            "WHERE owner=:owner AND task=:task AND number=:n"),
                       {"owner": uid, "task": key, "n": number})


def view(row):
    if not row:
        return {"status": "off"}
    target = json.loads(row["data"])["target"]
    return dict(status=row["status"], message=row["message"], checked=row["checked"],
                fork=target["fork"], branch=target["branch"], sha=target["sha"])


def wrap(data, token):
    return _windows_protect(json.dumps([data, token], sort_keys=True).encode())


def unwrap(data, blob):
    saved, token = json.loads(_windows_protect(blob, decrypt=True))
    require(data == saved, "授权与登记记录不匹配。")
    return token


class Cleanup:
    def __init__(self, engine):
        self.engine = engine
        with engine.begin() as db:
            db.exec_driver_sql("""CREATE TABLE IF NOT EXISTS fork_cleanup (
                owner INTEGER NOT NULL, task TEXT NOT NULL, number INTEGER NOT NULL,
                data TEXT NOT NULL, token BLOB, status TEXT NOT NULL, message TEXT NOT NULL,
                checked INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1,
                PRIMARY KEY(owner,task,number))""")

    def read(self, key):
        with self.engine.connect() as db:
            return db.exec_driver_sql(SELECT, key).mappings().first()

    def require_link(self, key):
        uid, task, number = key
        with Session(self.engine) as db:
            record = db.get(Record, (uid, "note", task))
            require(record is not None and linked(record.value, number), "请先关联真实 PR 并等待账号同步。")
            return record.value["issue"]["repo"]

    def change(self, key, row, status, message, token=None):
        with self.engine.begin() as db:
            query = ("UPDATE fork_cleanup SET status=?, message=?, token=?, checked=?, version=version+1 "
                     "WHERE owner=? AND task=? AND number=? AND version=?")
            result = db.exec_driver_sql(query, (status, message, token, int(time.time()), *key, row["version"]))
            return result.rowcount == 1

    def action(self, uid, login, task, number, action, fork="", token=""):
        key = (uid, task, number)
        row = self.read(key)
        if action == "status":
            return view(row)
        if action == "pause":
            require(row and row["status"] in (*ACTIVE, "registered"), "任务状态变化，请刷新。")
            require(self.change(key, row, "paused", "已停用，已清除本机授权。"), "任务状态变化，请刷新。")
        elif action == "register":
            require(not row, "已登记。请刷新查看状态。")
            repo = self.require_link(key)
            with github.client() as api:
                data = github.register(api, repo, number, uid, login)
            with self.engine.begin() as db:
                db.exec_driver_sql(
                    "INSERT OR IGNORE INTO fork_cleanup(owner,task,number,data,status,message,checked)"
                    " VALUES(?,?,?,?,'registered',?,?)",
                    (*key, json.dumps(data), "已登记，尚未授权删除。", int(time.time())))
        elif action == "enable":
            require(row and row["status"] in ("registered", "paused", "retry"), "请先登记专用 Fork。")
            data = json.loads(row["data"])
            require(fork == data["target"]["fork"], "仓库名称不匹配。")
            require(token.startswith("github_pat_") and token.isascii() and token.isprintable(),
                    "请使用仅限该 Fork 的细粒度令牌。")
            self.require_link(key)
            with github.client(token) as api:
                merged = github.inspect(api, data, activating=True)
            require(self.change(key, row, "waiting", "已合并，等待两次独立核验。" if merged else WAIT,
                                wrap(data, token)), "任务状态变化，请刷新。")
        else:
            raise Preserve("未知操作。")
        return view(self.read(key))

    def poll(self):
        with self.engine.connect() as db:
            rows = db.exec_driver_sql(
                "SELECT * FROM fork_cleanup WHERE token IS NOT NULL AND checked <= ? "
                "AND status IN ('waiting','confirm','retry') ORDER BY checked LIMIT 20",
                (int(time.time()) - INTERVAL,)).mappings().all()
        for row in rows:
            key = (row["owner"], row["task"], row["number"])
            try:
                self.require_link(key)
                data = json.loads(row["data"])
                target = data["target"]
                require((target["uid"], target["number"]) == (key[0], key[2]), "任务身份变化。")
                token = unwrap(data, row["token"])
                with github.client(token) as api:
                    if not github.inspect(api, data):
                        self.change(key, row, "waiting", WAIT, row["token"])
                    elif row["status"] != "confirm":
                        self.change(key, row, "confirm", "已合并，下一轮将再次核验后删除整个 Fork。", row["token"])
                    else:
                        self.require_link(key)
                        # Consume the permission before the sole destructive request. A concurrent
                        # cancellation or another worker wins by version. Never replay on timeout.
                        if self.change(key, row, "deleting", "正在删除或结果未知，请核对 GitHub。"):
                            self.delete_once(api, key, row, target["fork"])
            except Preserve as exc:
                self.change(key, row, "kept", str(exc) + " 已停止清理。")
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code == 401:
                    self.change(key, row, "paused", "令牌已失效，已停用清理并移除本机令牌。")
                else:
                    self.change(key, row, "retry", ERROR, row["token"])
            except (httpx.HTTPError, ValueError, KeyError, TypeError, OSError, IndexError):
                self.change(key, row, "retry", ERROR, row["token"])

    def delete_once(self, api, key, row, fork):
        status, message = "unknown", "删除未确认，请核对 GitHub，不会自动重试。"
        try:
            result = api.delete("/repos/" + fork)
            if result.status_code == 204:
                status, message = "deleted", "GitHub 已确认删除整个 Fork。"
            elif result.status_code == 403:
                status, message = "kept", "GitHub 拒绝删除，已停止清理。"
        except httpx.HTTPError:
            pass
        self.change(key, {"version": row["version"] + 1}, status, message)


def mount(app, engine, authenticate):
    cleanup = app.state.fork_cleanup = Cleanup(engine)

    @app.post("/api/fork-cleanup")
    async def manage(request: Request):
        def error(message, status=400):
            return JSONResponse({"error": message}, status_code=status)

        if (request.url.hostname not in LOOPBACK or not request.client or request.client.host not in LOOPBACK
                or request.headers.get("origin") != str(request.base_url).rstrip("/")
                or request.headers.get("content-type", "").split(";")[0] != "application/json"):
            return error("仅限本机工作台。", 403)
        auth = await run_in_threadpool(authenticate, request)
        if not isinstance(auth, tuple):
            return auth
        uid, login = auth
        if uid <= 0 or os.name != "nt":
            return error("仅支持 Windows 本机 GitHub 登录。", 403)
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > 4096:
                return error("请求内容过长。", 413)
            body.extend(chunk)
        try:
            args = json.loads(body)
            if (not isinstance(args, dict) or not {"action", "task", "number"} <= args.keys()
                    <= {"action", "task", "number", "fork", "token"}
                    or type(args["number"]) is not int or not 0 < args["number"] < 2**31
                    or not all(isinstance(v, str) for k, v in args.items() if k != "number")):
                return error("无效的清理请求。")
            return await run_in_threadpool(cleanup.action, uid, login, **args)
        except Preserve as exc:
            return error(str(exc), 409)
        except httpx.HTTPStatusError as exc:
            return error(f"GitHub 拒绝核验（{exc.response.status_code}），请检查令牌权限和 API 限额。", 502)
        except (httpx.HTTPError, ValueError, KeyError, TypeError, OSError, SQLAlchemyError, IndexError):
            return error("核验未完成，请检查网络、令牌和本机存储。", 503)
