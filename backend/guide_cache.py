"""Bounded public guide snapshots for the local installation. No model or account data."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import time
from urllib.parse import quote

from backend import contributing
import investigation
from server import ScanError, valid_repo

_DAY = 24 * 3600


def _valid(data, repo, ref):
    if (data["status"] != "ready" or data["repo"].lower() != repo or not valid_repo(data["repo"])
            or not investigation.SHA.fullmatch(data["ref"]) or (ref and ref != data["ref"])
            or not 1 <= len(data["files"]) <= 3):
        return False
    base = f"https://github.com/{data['repo']}/blob/{data['ref']}/"
    return all(f["kind"] in ("guide", "template") and f["truncated"] is False
               and investigation.valid_path(f["path"]) and f["url"] == base + quote(f["path"], safe="/")
               and investigation.SHA.fullmatch(f["sha"]) and isinstance(f["content"], str)
               and 0 < len(f["content"]) <= 65536 for f in data["files"])


class GuideCache:
    def __init__(self, directory: Path | None):
        self.file = directory / "public-guides.sqlite3" if directory else None

    def _get(self, repo, ref):
        if not self.file or not self.file.is_file():
            return None
        try:
            with closing(sqlite3.connect(self.file, timeout=0.3)) as db:
                row = db.execute("SELECT body FROM guides WHERE repo=? AND "
                                 "((?='' AND head=1) OR sha=?) ORDER BY fetched DESC LIMIT 1",
                                 (repo, ref, ref)).fetchone()
            if row:
                data = json.loads(row[0])
                if 0 <= time.time() - data["fetchedAt"] < _DAY and _valid(data, repo, ref):
                    return data
        except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
            pass
        return None

    def remember(self, data, *, head):
        if not self.file or data.get("status") != "ready":
            return
        try:
            repo = data["repo"].lower()
            if not _valid(data, repo, data["ref"]):
                return
            with closing(sqlite3.connect(self.file, timeout=0.3)) as db, db:
                db.execute("CREATE TABLE IF NOT EXISTS guides (repo TEXT, sha TEXT, head INTEGER,"
                           "fetched REAL, body TEXT, PRIMARY KEY(repo, sha, head))")
                db.execute("INSERT OR REPLACE INTO guides VALUES (?,?,?,?,?)",
                           (repo, data["ref"], int(head), data["fetchedAt"], json.dumps(data, ensure_ascii=False)))
                db.execute("DELETE FROM guides WHERE fetched < ? OR rowid IN "
                           "(SELECT rowid FROM guides ORDER BY fetched DESC LIMIT -1 OFFSET 48)", (time.time() - _DAY,))
        except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, AttributeError):
            pass

    def read(self, repo, ref=None, refresh="0"):
        if not self.file or not valid_repo(repo) or refresh not in ("0", "1") or (
                ref is not None and (not isinstance(ref, str) or not investigation.SHA.fullmatch(ref))):
            return contributing.read(repo, ref, refresh)
        cached = self._get(repo.lower(), (ref or "").lower())
        if cached and refresh == "0" and (ref or time.time() - cached["fetchedAt"] < 300):
            return cached
        try:
            result = contributing.read(repo, ref, refresh)
        except ScanError as error:
            if not cached or error.status not in (429, 502, 503, 504):
                raise
            return {**cached, "stale": True, "reason": str(error)}
        if cached and result["status"] in ("partial", "unavailable") and cached["ref"] == result["ref"]:
            return {**cached, "stale": True, "reason": result.get("reason", "暂时无法重新核实指南。")}
        if not cached or cached["fetchedAt"] != result.get("fetchedAt"):
            self.remember(result, head=not ref)
        return result
