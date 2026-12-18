import hashlib
import json
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4


class LibraryConflict(Exception):
    """A deck being saved was edited in another window."""


class ProfileNotFound(Exception):
    pass


class ProfileNameTaken(Exception):
    pass


DEFAULT_PROFILE = "default"


class DeckRepository:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.executescript("""
                CREATE TABLE IF NOT EXISTS library_identity (id INTEGER PRIMARY KEY, token TEXT NOT NULL);
                INSERT OR IGNORE INTO library_identity VALUES (1, lower(hex(randomblob(16))));
                CREATE TABLE IF NOT EXISTS profiles (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    name_key TEXT NOT NULL UNIQUE,
                    active_deck TEXT,
                    revision INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS profile_decks (
                    profile_id TEXT NOT NULL,
                    id TEXT NOT NULL,
                    position INTEGER NOT NULL,
                    document TEXT NOT NULL,
                    PRIMARY KEY (profile_id, id)
                );
                CREATE TABLE IF NOT EXISTS profile_imports (
                    profile_id TEXT NOT NULL,
                    digest TEXT NOT NULL,
                    PRIMARY KEY (profile_id, digest)
                );
            """)
        with self._transaction(write=True) as connection:
            # Stable IDs reconnect browser backups after the host replaces SQLite.
            connection.executemany(
                "INSERT OR IGNORE INTO profiles (id, name, name_key) VALUES (?, ?, ?)",
                [(name.lower(), name, name.lower()) for name in ("Alex", "Kevin", "Guest")],
            )
            inserted = connection.execute(
                "INSERT OR IGNORE INTO profiles (id, name, name_key) VALUES (?, 'Default', 'default')",
                (DEFAULT_PROFILE,),
            )
            if inserted.rowcount and connection.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'library_state'"
            ).fetchone():
                connection.execute(
                    "UPDATE profiles SET (active_deck, revision) = "
                    "(SELECT active_deck, revision FROM library_state WHERE id = 1) WHERE id = ?",
                    (DEFAULT_PROFILE,),
                )
                connection.execute(
                    "INSERT INTO profile_decks SELECT ?, id, position, document FROM decks", (DEFAULT_PROFILE,)
                )
                connection.execute(
                    "INSERT INTO profile_imports SELECT ?, digest FROM browser_imports", (DEFAULT_PROFILE,)
                )

    @contextmanager
    def _transaction(self, write=False):
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield connection

    @staticmethod
    def _profile_state(connection, profile_id):
        state = connection.execute(
            "SELECT active_deck, revision FROM profiles WHERE id = ?", (profile_id,)
        ).fetchone()
        if state is None:
            raise ProfileNotFound()
        return state

    @staticmethod
    def _read(connection, profile_id):
        active, revision = DeckRepository._profile_state(connection, profile_id)
        decks = [
            json.loads(document)
            for (document,) in connection.execute(
                "SELECT document FROM profile_decks WHERE profile_id = ? ORDER BY position", (profile_id,)
            )
        ]
        token = connection.execute("SELECT token FROM library_identity WHERE id = 1").fetchone()[0]
        return {"database": token, "decks": decks, "active": active, "revision": revision}

    @staticmethod
    def _write(connection, profile_id, decks, active, revision):
        connection.execute("DELETE FROM profile_decks WHERE profile_id = ?", (profile_id,))
        connection.executemany(
            "INSERT INTO profile_decks (profile_id, id, position, document) VALUES (?, ?, ?, ?)",
            [(profile_id, deck["id"], position, json.dumps(deck, allow_nan=False)) for position, deck in enumerate(decks)],
        )
        connection.execute(
            "UPDATE profiles SET active_deck = ?, revision = ? WHERE id = ?",
            (active, revision, profile_id),
        )

    def list_profiles(self):
        with self._transaction() as connection:
            return [
                {"id": profile_id, "name": name}
                for profile_id, name in connection.execute(
                    "SELECT id, name FROM profiles ORDER BY id != ?, name_key", (DEFAULT_PROFILE,)
                )
            ]

    def create_profile(self, name, profile_id=None):
        profile_id = profile_id or uuid4().hex
        with self._transaction(write=True) as connection:
            try:
                connection.execute(
                    "INSERT INTO profiles (id, name, name_key) VALUES (?, ?, ?)", (profile_id, name, name.casefold())
                )
            except sqlite3.IntegrityError:
                raise ProfileNameTaken() from None
        return {"id": profile_id, "name": name}

    def load(self, profile_id=DEFAULT_PROFILE):
        with self._transaction() as connection:
            return self._read(connection, profile_id)

    def save(self, decks, active, expected_revision):
        with self._transaction(write=True) as connection:
            current = self._read(connection, DEFAULT_PROFILE)
            if current["decks"] == decks:
                return current["revision"]
            if current["revision"] != expected_revision:
                raise LibraryConflict()
            revision = expected_revision + 1
            self._write(connection, DEFAULT_PROFILE, decks, current["active"], revision)
            return revision

    def apply_changes(self, profile_id, changes, database=None):
        with self._transaction(write=True) as connection:
            if database and not connection.execute(
                "SELECT 1 FROM library_identity WHERE token = ?", (database,)
            ).fetchone():
                raise LibraryConflict()
            self._profile_state(connection, profile_id)
            (position,) = connection.execute(
                "SELECT COALESCE(MAX(position), -1) FROM profile_decks WHERE profile_id = ?", (profile_id,)
            ).fetchone()
            changed = False
            for change in changes:
                key = (profile_id, change["id"])
                row = connection.execute(
                    "SELECT document FROM profile_decks WHERE profile_id = ? AND id = ?", key
                ).fetchone()
                current = json.loads(row[0]) if row else None
                replacement = change["after"]
                if current == replacement:
                    continue
                if current != change["before"]:
                    raise LibraryConflict()
                changed = True
                if replacement is None:
                    connection.execute("DELETE FROM profile_decks WHERE profile_id = ? AND id = ?", key)
                elif row:
                    connection.execute(
                        "UPDATE profile_decks SET document = ? WHERE profile_id = ? AND id = ?",
                        (json.dumps(replacement, allow_nan=False), *key),
                    )
                else:
                    position += 1
                    connection.execute(
                        "INSERT INTO profile_decks VALUES (?, ?, ?, ?)",
                        (*key, position, json.dumps(replacement, allow_nan=False)),
                    )
            if changed:
                connection.execute("UPDATE profiles SET revision = revision + 1 WHERE id = ?", (profile_id,))

    def import_browser_library(self, decks, active):
        legacy = json.dumps({"decks": decks, "active": active}, sort_keys=True, allow_nan=False)
        digest = hashlib.sha256(legacy.encode("utf-8")).hexdigest()
        with self._transaction(write=True) as connection:
            current = self._read(connection, DEFAULT_PROFILE)
            inserted = connection.execute("INSERT OR IGNORE INTO profile_imports VALUES (?, ?)", (DEFAULT_PROFILE, digest))
            if not inserted.rowcount:
                return current
            existing_ids = {deck["id"] for deck in current["decks"]}
            new_decks = [deck for deck in decks if deck["id"] not in existing_ids]
            if new_decks:
                current["decks"].extend(new_decks)
                current["active"] = current["active"] or active
                current["revision"] += 1
                self._write(connection, DEFAULT_PROFILE, current["decks"], current["active"], current["revision"])
            return current
