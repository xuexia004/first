"""Persistence for GitHub identities, short-lived login attempts and versioned records."""
import os
from datetime import datetime

from sqlalchemy import BigInteger, CheckConstraint, ForeignKey, Integer, JSON, String, TIMESTAMP, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.engine import make_url
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


def database_url():
    raw = os.getenv("DATABASE_URL", "").strip()
    if not raw:
        return None
    url = make_url(raw)
    if url.drivername not in ("postgresql", "postgres", "postgresql+psycopg"):
        raise ValueError("DATABASE_URL must use PostgreSQL")
    return url.set(drivername="postgresql+psycopg")


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"
    # GitHub's numeric identity is stable across account renames.
    github_id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=False)
    login: Mapped[str] = mapped_column(String(100))
    created_at: Mapped[datetime] = mapped_column(TIMESTAMP(timezone=True), server_default=func.now())


class LoginAttempt(Base):
    __tablename__ = "oauth_attempts"
    digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    expires_at: Mapped[datetime] = mapped_column(TIMESTAMP(timezone=True), index=True)


class BrowserSession(Base):
    __tablename__ = "browser_sessions"
    digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.github_id", ondelete="CASCADE"), index=True)
    csrf: Mapped[str] = mapped_column(String(43))
    expires_at: Mapped[datetime] = mapped_column(TIMESTAMP(timezone=True), index=True)


class Record(Base):
    __tablename__ = "sync_records"
    __table_args__ = (
        CheckConstraint("version > 0", name="positive_version"),
        CheckConstraint("kind IN ('profile','conversation','note')", name="record_kind"),
    )
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.github_id", ondelete="CASCADE"), primary_key=True)
    kind: Mapped[str] = mapped_column(String(16), primary_key=True)
    key: Mapped[str] = mapped_column(String(256), primary_key=True)
    version: Mapped[int] = mapped_column(BigInteger)
    # NULL retains the tombstone version so offline clients cannot resurrect a deletion.
    value: Mapped[dict | None] = mapped_column(
        JSONB(none_as_null=True).with_variant(JSON(none_as_null=True), "sqlite")
    )
    size_bytes: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[datetime] = mapped_column(
        TIMESTAMP(timezone=True), server_default=func.now(), onupdate=func.now()
    )
