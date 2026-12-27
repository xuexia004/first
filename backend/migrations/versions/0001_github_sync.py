"""GitHub accounts, sessions and isolated versioned sync records."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0001_github_sync"
down_revision = None
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "users",
        sa.Column("github_id", sa.BigInteger(), primary_key=True, autoincrement=False),
        sa.Column("login", sa.String(100), nullable=False),
        sa.Column("created_at", sa.TIMESTAMP(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_table(
        "oauth_attempts",
        sa.Column("digest", sa.String(64), primary_key=True),
        sa.Column("expires_at", sa.TIMESTAMP(timezone=True), nullable=False, index=True),
    )
    op.create_table(
        "browser_sessions",
        sa.Column("digest", sa.String(64), primary_key=True),
        sa.Column("owner_id", sa.BigInteger(), sa.ForeignKey("users.github_id", ondelete="CASCADE"),
                  nullable=False, index=True),
        sa.Column("csrf", sa.String(43), nullable=False),
        sa.Column("expires_at", sa.TIMESTAMP(timezone=True), nullable=False, index=True),
    )
    op.create_table(
        "sync_records",
        sa.Column("owner_id", sa.BigInteger(), sa.ForeignKey("users.github_id", ondelete="CASCADE"),
                  primary_key=True),
        sa.Column("kind", sa.String(16), primary_key=True),
        sa.Column("key", sa.String(256), primary_key=True),
        sa.Column("version", sa.BigInteger(), nullable=False),
        sa.Column("value", JSONB(none_as_null=True), nullable=True),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.TIMESTAMP(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("version > 0", name="positive_version"),
        sa.CheckConstraint("kind IN ('profile','conversation','note')", name="record_kind"),
    )
    # The API applies explicit owner filters even if the runtime role bypasses RLS.
    # FORCE ensures a normal table owner also uses the transaction-local identity.
    op.execute("ALTER TABLE sync_records ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE sync_records FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY owner_only ON sync_records
        USING (owner_id = NULLIF(current_setting('contriblens.owner', true), '')::bigint)
        WITH CHECK (owner_id = NULLIF(current_setting('contriblens.owner', true), '')::bigint)
    """)


def downgrade():
    for table in ("sync_records", "browser_sessions", "oauth_attempts", "users"):
        op.drop_table(table)
