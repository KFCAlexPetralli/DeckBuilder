# MoxLocal

MoxLocal is a local Magic: The Gathering deck manager. Its card search, deck zones, visual view, mana curve, and sample hands are inspired by [Moxfield’s editor workflow](https://github.com/moxfield/moxfield-public/wiki/Features).

## Run on Windows

From the parent folder in PowerShell, run:

```powershell
cd MoxLocal
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe server.py
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173) in your browser. The Flask backend requires Python 3.9 or newer. If port 4173 is in use, set `$env:PORT = '4180'` before starting and open the address printed by Flask.

## Build a deck

- Create, name, duplicate, or delete decks from the library and deck settings.
- Search by card name or [Scryfall syntax](https://scryfall.com/docs/syntax). Choose a destination, then use **+** to add a card. Open an existing card to preview it, move it, or change its printing.
- Paste a text list using **Import**. Lists can include `Commander`, `Deck`, `Sideboard`, and `Maybeboard` headers. Use a quantity and card name on each line, optionally followed by a set and collector number, such as `1 Sol Ring (CMM) 410`. **Export** copies or downloads the list with zones and printings.
- Use **Stats** for mana curve, land counts, EUR estimates, and basic format checks based on card legality, deck size, and commander color identity. Use **Sample hand** to draw up to seven cards from the main deck.

## Storage

Decks, notes, and saved card details are stored in the SQLite file `instance/moxlocal.sqlite3` inside the MoxLocal folder. The Flask backend uses Python’s built-in `sqlite3` module. To back up the whole library, stop MoxLocal before copying the database file. Text exports contain card names, printings, and zones.

When upgrading, open MoxLocal once from the original browser profile at the same address you previously used. The app imports that browser’s old deck library into SQLite, keeping existing SQLite decks with matching IDs. You can then open the SQLite library from another browser profile on the same machine.

The frontend uses `DeckLibraryClient` to read and save through the Flask library API. The API uses `DeckRepository` for SQLite access. Saved card details remain available without internet access while MoxLocal is running. Search, decklist card lookups, printing lookup, and uncached card images require a connection to Scryfall.

## Deploy on Render

For a manual upload, extract `MoxLocal.zip` and upload its contents to the GitHub repository. To refresh the ZIP, run `python package_project.py` from the MoxLocal folder. The ZIP includes the source and deployment files. The local database, virtual environment, and environment files stay on this machine.

Push the MoxLocal source files to a GitHub repository and connect it as a Python 3 **Web Service**. If the repository contains a `MoxLocal/` folder, set **Root Directory** to `MoxLocal`. If `server.py` and `requirements.txt` are at the repository root, leave the field blank.

| Render field | Value |
| --- | --- |
| Branch | `main` if that is the branch you pushed |
| Region | Frankfurt (EU Central) |
| Build Command | `pip install -r requirements.txt` |
| Start Command | `gunicorn --bind 0.0.0.0:$PORT 'server:create_app()'` |

In **Environment Variables**, add `MOXLOCAL_ACCESS_KEY` and set its value to a long random password from a password generator. Keep the value in Render and share it privately. Open the HTTPS `onrender.com` URL. At the browser sign-in prompt, enter `moxlocal` as the username and your access key as the password. Everyone who has the key can view and edit the same hosted library. Change the environment variable and redeploy to rotate the key.

For durable deck storage, choose paid compute, attach a persistent disk mounted at `/var/data`, and set `MOXLOCAL_DB_PATH` to `/var/data/moxlocal.sqlite3`. The free service can be used for a demo. Its SQLite file is erased on restart, redeploy, or spin-down. The deployed copy starts with its own library. Keep your local `instance/` directory out of the GitHub repository.
