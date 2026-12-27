"""Use the same PostgreSQL URL as the service. Never put credentials in alembic.ini."""
from alembic import context
from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool

from backend.models import Base, database_url


def migrate():
    url = database_url()
    if url is None:
        raise RuntimeError("DATABASE_URL is required for migrations")
    if context.is_offline_mode():
        context.configure(url=url, target_metadata=Base.metadata, literal_binds=True)
        with context.begin_transaction():
            context.run_migrations()
        return

    engine = create_engine(url, poolclass=NullPool, hide_parameters=True)
    with engine.connect() as connection:
        context.configure(connection=connection, target_metadata=Base.metadata)
        with context.begin_transaction():
            context.run_migrations()
    engine.dispose()


migrate()
