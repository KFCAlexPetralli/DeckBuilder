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
- Search by card name or [Scryfall syntax](https://scryfall.com/docs/syntax). **Advanced search** combines structured filters and Scryfall tags such as Mana rock and Mana dork. The **Commander identity** filter uses the combined identity of all cards in the Commander zone and applies no restriction when that zone is empty. Turn it off to browse outside your current identity. Choose a destination, then use **+** to add a card. Open a card in your deck to edit its custom tags, move it, or change its printing. Use **All tags** in List or Visual view to filter the current zone. **Copy main deck** copies the complete main deck in plain-text import format.
- Paste a text list using **Import**. Lists can include `Commander`, `Deck`, `Sideboard`, and `Maybeboard` headers. Use a quantity and card name on each line, optionally followed by a set and collector number, such as `1 Sol Ring (CMM) 410`. **Export** copies or downloads the list with zones and printings.
- Use **Stats** for mana curve, land counts, EUR estimates, and basic format checks based on card legality, deck size, and commander color identity. Use **Sample hand** to draw up to seven cards from the main deck.

## Riftbound

Choose **Riftbound** or **Magic** in the game navigation. Both use the same sign-in and profiles. Riftbound has its own SQLite database and browser backups, so deck writes and recovery are independent of Magic. It uses Riftcodex for card search and supports separate legend, chosen champion, main deck, rune, battlefield and sideboard zones. The editor organizes zones and counts cards without enforcing tournament legality. **Use server for card data** routes Riftcodex searches and card artwork through the app server. The browser remembers this setting separately from Magic.

## Moxfield

Open **Moxfield** in the deck toolbar and paste an accessible Moxfield deck link. **Save link** stores it with this deck. **Synchronize** updates the deck name and replaces the local card list using Moxfield’s commander, main, sideboard and maybeboard zones. Companions go in the sideboard. Deck notes and tags on matching printings in the same zone stay with the local deck. The app reads Moxfield only when you click **Synchronize**.

## Storage

Each edit saves a copy of the profile’s decks, cards and notes in browser localStorage before the SQLite request. Use the same site address and Chrome profile. Each browser keeps a copy of the profiles it opens. The app checks for server changes when you open a profile and periodically while that profile is visible. After a free host resets SQLite, reconnecting browsers restore missing profiles and merge their saved decks with decks already recovered by others. Deck edits carry a timestamp. If a browser edit conflicts with an online edit, compare the timestamps, notes and card changes and choose the version to keep.

Check the save status. If browser storage is full or disabled, export your decks before a server reset. Clearing site data, changing domains or closing an incognito session can remove access to browser copies. Anyone using that browser profile can read them. Keep separate backups for important decks.

Decks, notes, and saved card details are stored in the SQLite file `instance/moxlocal.sqlite3` inside the MoxLocal folder. The Flask backend uses Python’s built-in `sqlite3` module. To back up the whole library, stop MoxLocal before copying the database file. Text exports contain card names, printings, and zones.

When upgrading, open MoxLocal once from the original browser profile at the same address you previously used. The app imports that browser’s old deck library into SQLite, keeping existing SQLite decks with matching IDs. You can then open the SQLite library from another browser profile on the same machine.

Alex, Kevin and Guest are built-in profiles. Guest saves decks like the other profiles. Choose **Default** to open decks saved before profiles were introduced. Use **Create profile** for a separate deck library and **Switch profile** to change libraries. Each browser tab or window keeps its own profile and selected deck. Multiple windows can edit different decks in the same profile. If two windows edit the same deck, the app asks which version to keep.

**Visual**, **Sample hand** and **Find a card** use small Scryfall thumbnails. Chrome loads them directly from Scryfall by default. Select **Use server for Scryfall** to route images, search, printings and decklist card lookups through Flask. The setting is saved in this browser’s localStorage. Card previews still show the larger image.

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

In **Environment Variables**, add `MOXLOCAL_ACCESS_KEY` and set its value to a long random password from a password generator. Keep the value in Render and share it privately. Open the HTTPS `onrender.com` URL. Enter only your access key on the sign-in page. On a trusted device, select **Remember me** for a fixed 30 days. Otherwise the cookie lasts for the browser session, up to 30 days. The app stores a signed, HTTP-only cookie without the key. Use **Switch profile → Sign out** to clear it. Browser deck backups remain on the device. Profiles organize separate libraries under that shared key. Anyone with the key can open any profile. Change the environment variable and redeploy to rotate the key.

If startup reports a missing access key, open the service's **Environment** tab, check that `MOXLOCAL_ACCESS_KEY` has a value, and choose **Save and deploy**. Render supplies the public hostname automatically.

For durable deck storage, choose paid compute, attach a persistent disk mounted at `/var/data`, and set `MOXLOCAL_DB_PATH` to `/var/data/moxlocal.sqlite3`. The free service can be used for a demo. Its SQLite file is erased on restart, redeploy, or spin-down. The deployed copy starts with its own library. Keep your local `instance/` directory out of the GitHub repository.
