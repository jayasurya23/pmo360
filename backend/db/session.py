"""
SQLAlchemy session factory. Singleton engine for the app lifetime.

Schema evolution is owned by Alembic (see backend/alembic/). `init_db()`
runs `alembic upgrade head` programmatically so a fresh SQLite DB ends up
fully migrated in one step. The previous `_bootstrap_migrations()` ALTER
TABLE pattern was retired when Alembic was wired in.
"""
from contextlib import contextmanager
from pathlib import Path
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, Session

from config import database_url
from db.models import Base


_engine = None
_SessionLocal = None


def get_engine():
    global _engine
    if _engine is None:
        url = database_url()
        if url.startswith("sqlite"):
            # SQLite needs check_same_thread=False for Streamlit
            _engine = create_engine(url, connect_args={"check_same_thread": False}, echo=False)
        else:
            # Bounded pool: the default 5+10 per worker process can take 60
            # connections across 2 workers x 2 replicas, and the Postgres
            # server is shared with other Castillo apps (per-role connection
            # limit). pre_ping survives the idle reaps a Burstable server does.
            _engine = create_engine(
                url,
                echo=False,
                pool_size=3,
                max_overflow=2,
                pool_pre_ping=True,
                pool_recycle=1800,
            )
    return _engine


def get_session_factory():
    global _SessionLocal
    if _SessionLocal is None:
        _SessionLocal = sessionmaker(bind=get_engine(), expire_on_commit=False)
    return _SessionLocal


# Castillo Engineering team — auto-seeded into the global roster on first run.
# Emails are the real castillope.com mailboxes (pulled from the M365 directory)
# so finalized minutes can be sent to them without hand-editing each address.
CASTILLO_TEAM = [
    ("Roashaael Mary John",   "RM", "Castillo Engineering", "rmaryjohn@castillope.com"),
    ("Rick Castillo",         "RC", "Castillo Engineering", "rcastillo@castillope.com"),
    ("Christopher Castillo",  "CC", "Castillo Engineering", "ccastillo@castillope.com"),
    ("Gary Joseph",           "GJ", "Castillo Engineering", "gjoseph@castillope.com"),
    ("Arun Ramadass",         "AR", "Castillo Engineering", "aramadass@castillope.com"),
    ("Manjil Puri",           "MP", "Castillo Engineering", "mpuri@castillope.com"),
    ("Brett Beattie",         "BB", "Castillo Engineering", "bbeattie@castillope.com"),
]


def init_db():
    """Bring the database up to the head Alembic revision and seed the
    Castillo global roster. Safe to call repeatedly.

    On a brand-new SQLite file this creates every table at HEAD in one
    pass. On an existing DB it applies any pending revisions. Either way,
    Alembic is the only source of schema truth — no more inline ALTERs."""
    _run_alembic_upgrade()
    _seed_global_roster()


def _run_alembic_upgrade():
    """Programmatically run `alembic upgrade head`. We point Alembic at the
    repo's alembic.ini so it works regardless of the caller's CWD."""
    from alembic.config import Config
    from alembic import command

    backend_dir = Path(__file__).resolve().parent.parent
    ini_path = backend_dir / "alembic.ini"
    if not ini_path.exists():
        # No Alembic configured (e.g. during a one-off test). Fall back to
        # the legacy "just create the tables" path so we don't crash.
        engine = get_engine()
        Base.metadata.create_all(bind=engine)
        return

    cfg = Config(str(ini_path))
    # `script_location` in alembic.ini is relative — make it absolute so it
    # resolves correctly when called from outside backend/.
    cfg.set_main_option("script_location", str(backend_dir / "alembic"))
    # Use the live `.env`-resolved URL, not whatever alembic.ini has frozen.
    cfg.set_main_option("sqlalchemy.url", database_url())
    command.upgrade(cfg, "head")


def _seed_global_roster():
    """Ensure each member of CASTILLO_TEAM exists in `global_attendees`.

    Inserts members that aren't present yet (matched on full_name) and
    backfills the email on any pre-existing row that's missing one — so an
    older DB that was seeded before emails were added gets them on the next
    boot, without clobbering an email a PM may have edited."""
    from db.models import GlobalAttendee
    SessionLocal = get_session_factory()
    with SessionLocal() as s:
        existing = {r.full_name: r for r in s.query(GlobalAttendee).all()}
        for full_name, initials, org, email in CASTILLO_TEAM:
            row = existing.get(full_name)
            if row is None:
                s.add(GlobalAttendee(
                    full_name=full_name,
                    initials=initials,
                    organization=org,
                    email=email,
                ))
            elif not row.email and email:
                row.email = email
        s.commit()


@contextmanager
def session_scope() -> Session:
    """Context-managed session with commit/rollback handling."""
    SessionLocal = get_session_factory()
    session = SessionLocal()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()
