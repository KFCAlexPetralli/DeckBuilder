import hashlib
import json
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path


class LibraryConflict(Exception):
    """The submitted library was based on an older revision."""


class DeckRepository:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.executescript("""
                CREATE TABLE IF NOT EXISTS library_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    active_deck TEXT,
                    revision INTEGER NOT NULL
                );
                INSERT OR IGNORE INTO library_state VALUES (1, NULL, 0);

                CREATE TABLE IF NOT EXISTS decks (
                    id TEXT PRIMARY KEY,
                    position INTEGER NOT NULL,
                    document TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS browser_imports (
                    digest TEXT PRIMARY KEY
                );
            """)

    @contextmanager
    def _transaction(self, write=False):
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield connection

    @staticmethod
    def _read(connection):
        active, revision = connection.execute(
            "SELECT active_deck, revision FROM library_state WHERE id = 1"
        ).fetchone()
        decks = [
            json.loads(document)
            for (document,) in connection.execute("SELECT document FROM decks ORDER BY position")
        ]
        return {"decks": decks, "active": active, "revision": revision}

    @staticmethod
    def _write(connection, decks, active, revision):
        connection.execute("DELETE FROM decks")
        connection.executemany(
            "INSERT INTO decks (id, position, document) VALUES (?, ?, ?)",
            [(deck["id"], position, json.dumps(deck, allow_nan=False)) for position, deck in enumerate(decks)],
        )
        connection.execute(
            "UPDATE library_state SET active_deck = ?, revision = ? WHERE id = 1",
            (active, revision),
        )

    def load(self):
        with self._transaction() as connection:
            return self._read(connection)

    def save(self, decks, active, expected_revision):
        with self._transaction(write=True) as connection:
            current = self._read(connection)
            if current["active"] == active and current["decks"] == decks:
                return current["revision"]
            if current["revision"] != expected_revision:
                raise LibraryConflict()
            revision = expected_revision + 1
            self._write(connection, decks, active, revision)
            return revision

    def import_browser_library(self, decks, active):
        legacy = json.dumps({"decks": decks, "active": active}, sort_keys=True, allow_nan=False)
        digest = hashlib.sha256(legacy.encode("utf-8")).hexdigest()
        with self._transaction(write=True) as connection:
            current = self._read(connection)
            inserted = connection.execute("INSERT OR IGNORE INTO browser_imports VALUES (?)", (digest,))
            if not inserted.rowcount:
                return current
            existing_ids = {deck["id"] for deck in current["decks"]}
            new_decks = [deck for deck in decks if deck["id"] not in existing_ids]
            if new_decks:
                current["decks"].extend(new_decks)
                current["active"] = current["active"] or active
                current["revision"] += 1
                self._write(connection, current["decks"], current["active"], current["revision"])
            return current
