"""Migrate a dedicated Compose database, then grant the web process its runtime privileges."""
import os

from alembic import command
from alembic.config import Config
import psycopg
from psycopg import sql


def bootstrap():
    command.upgrade(Config("alembic.ini"), "head")
    with psycopg.connect(os.environ["DATABASE_URL"]) as db:
        if not db.execute("SELECT 1 FROM pg_roles WHERE rolname = 'contriblens_app'").fetchone():
            db.execute("CREATE ROLE contriblens_app")
        password = db.pgconn.encrypt_password(
            os.environ["APP_DB_PASSWORD"].encode(), b"contriblens_app", b"scram-sha-256"
        ).decode()
        db.execute(sql.SQL(
            "ALTER ROLE contriblens_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD {}"
        ).format(sql.Literal(password)))
        db.execute("GRANT CONNECT ON DATABASE contriblens TO contriblens_app")
        db.execute("GRANT USAGE ON SCHEMA public TO contriblens_app")
        db.execute("GRANT SELECT, INSERT, UPDATE ON users, sync_records TO contriblens_app")
        db.execute("GRANT SELECT, INSERT, DELETE ON oauth_attempts TO contriblens_app")
        db.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON browser_sessions TO contriblens_app")


if __name__ == "__main__":
    bootstrap()
