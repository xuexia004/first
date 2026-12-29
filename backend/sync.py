"""Per-account projection store. All reads and writes run inside the caller's transaction."""
import hashlib
import json

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .models import BrowserSession, Record, User
from .projection import Change

MAX_RECORDS = 4096
MAX_BYTES = 32 * 1024 * 1024


def _set_owner(db: Session, owner: int):
    # SET LOCAL is reset at commit/rollback, even when the connection is pooled.
    if db.get_bind().dialect.name == "sqlite":
        return  # Local queries bind owner_id explicitly. SQLite has no RLS.
    db.scalar(select(func.set_config("contriblens.owner", str(owner), True)))


def _public(row: Record) -> dict:
    return dict(kind=row.kind, key=row.key, version=row.version, value=row.value)


def snapshot(
    db: Session, session: BrowserSession, previous_tag: str | None, *, omit_conversations: bool = False
) -> tuple[str, dict | None]:
    # Every visible write increments the aggregate, even a delete. Bind the
    # validator to both the session and the device's selected data scope.
    def tag(version_sum):
        raw = f"{session.digest}:{int(omit_conversations)}:{version_sum}"
        return 'W/"' + hashlib.sha256(raw.encode()).hexdigest() + '"'

    owner = session.owner_id
    _set_owner(db, owner)
    filters = [Record.owner_id == owner]
    if omit_conversations:
        filters.append(Record.kind != "conversation")
    if previous_tag:
        total = db.scalar(select(func.sum(Record.version)).where(*filters))
        current = tag(total or 0)
        if previous_tag == current:
            return current, None

    rows = db.scalars(select(Record).where(*filters).order_by(Record.kind, Record.key))
    records = [_public(row) for row in rows]
    # Compute from the delivered records if a writer raced the earlier check.
    return tag(sum(item["version"] for item in records)), {"records": records}


def apply_change(db: Session, owner: int, change: Change) -> tuple[int, dict]:
    # Serialize writers per account, including concurrent inserts where there is
    # no record yet to lock. Other accounts can still make progress.
    db.execute(select(User.github_id).where(User.github_id == owner).with_for_update())
    _set_owner(db, owner)
    row = db.get(Record, (owner, change.kind, change.key))
    if change.version != (row.version if row else 0):
        current = _public(row) if row else dict(kind=change.kind, key=change.key, version=0, value=None)
        return 409, {"current": current}

    # Deletions free the value's quota, while their versions remain visible.
    size = 0 if change.value is None else len(json.dumps(
        change.value, separators=(",", ":"), ensure_ascii=False
    ).encode())
    count, used = db.execute(
        select(func.count(), func.sum(Record.size_bytes)).where(Record.owner_id == owner)
    ).one()
    if not row and count >= MAX_RECORDS:
        return 413, {"error": "已达到账号的同步条目上限。"}
    if (used or 0) + size - (row.size_bytes if row else 0) > MAX_BYTES:
        return 413, {"error": "已达到账号的同步容量上限。"}

    if not row:
        row = Record(owner_id=owner, kind=change.kind, key=change.key)
        db.add(row)
    row.version = change.version + 1
    row.value = change.value
    row.size_bytes = size
    return 200, _public(row)
