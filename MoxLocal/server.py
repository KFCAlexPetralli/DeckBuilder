import hashlib
import json
import os
import re
from collections import OrderedDict
from datetime import timedelta
from http.client import HTTPException as HTTPClientError
from pathlib import Path
from secrets import compare_digest
from threading import Lock
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from flask import Flask, jsonify, redirect, render_template, request, send_from_directory, session
from werkzeug.exceptions import HTTPException

from card_thumbnails import ThumbnailCache, create_thumbnail_blueprint

from deck_repository import DeckRepository
from library_api import create_library_blueprint
from riftbound_api import create_riftbound_blueprint


APP_DIR = Path(__file__).resolve().parent
DEFAULT_PORT = 4173
STATIC_FILES = {
    "index.html": "text/html",
    "app.mjs": "text/javascript",
    "riftbound.mjs": "text/javascript",
    "riftbound.html": "text/html",
    "riftbound.css": "text/css",
    "deck.mjs": "text/javascript",
    "library-client.mjs": "text/javascript",
    "style.css": "text/css",
    "mark.svg": "image/svg+xml",
}
RATE_LIMIT_MESSAGE = "Scryfall is rate limiting requests. Try again in a minute."


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ScryfallClient:
    def __init__(self):
        self.opener = build_opener(NoRedirects())
        self.lock = Lock()
        self.cache = OrderedDict()
        self.last_request = float("-inf")
        self.cooldown_until = 0

    def fetch(self, path, body=None):
        url = "https://api.scryfall.com" + path
        key = (url, body)
        headers = {
            "User-Agent": "MoxLocal/1.0 (local Magic deck manager)",
            "Accept": "application/json;q=0.9,*/*;q=0.8",
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
        upstream_request = Request(url, data=body, headers=headers)

        with self.lock:
            now = monotonic()
            cached = self.cache.get(key)
            if cached and cached[0] > now:
                self.cache.move_to_end(key)
                return cached[1]
            if now < self.cooldown_until:
                return 429, {"details": RATE_LIMIT_MESSAGE}
            remaining = self.last_request + 0.12 - now
            if remaining > 0:
                sleep(remaining)
            self.last_request = monotonic()
            try:
                response = self.opener.open(upstream_request, timeout=12)
            except HTTPError as error:
                response = error
            with response:
                status = response.code
                if status == 429:
                    self.cooldown_until = monotonic() + 60
                    return 429, {"details": RATE_LIMIT_MESSAGE}
                if 300 <= status < 400:
                    raise URLError("Unexpected Scryfall redirect")
                result = status, json.load(response)
            if 200 <= status < 300 or status == 404:
                self.cache[key] = (monotonic() + 300, result)
                self.cache.move_to_end(key)
                if len(self.cache) > 80:
                    self.cache.popitem(last=False)
            return result


def clean_identifier(identifier):
    if not isinstance(identifier, dict):
        raise ValueError("Invalid card identifier")
    card_id = identifier.get("id")
    if isinstance(card_id, str) and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", card_id):
        return {"id": card_id}
    name = identifier.get("name")
    if isinstance(name, str) and 0 < len(name) <= 250 and name.strip():
        return {"name": name.strip()}
    set_code = identifier.get("set")
    collector_number = identifier.get("collector_number")
    if (
        isinstance(set_code, str)
        and re.fullmatch(r"[a-zA-Z0-9]{2,8}", set_code)
        and isinstance(collector_number, str)
        and 0 < len(collector_number) <= 32
        and collector_number.strip()
    ):
        return {"set": set_code.lower(), "collector_number": collector_number.strip()}
    raise ValueError("Invalid card identifier")



MOXFIELD_BOARDS = {
    "commanders": "commander", "mainboard": "main", "sideboard": "side",
    "maybeboard": "maybe", "companions": "side",
}
MAX_MOXFIELD_BYTES = 8 * 1024 * 1024


def parse_moxfield_deck(document):
    if not isinstance(document, dict):
        raise ValueError("Moxfield did not return a complete deck list.")
    name = document.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("Moxfield did not return a deck name.")
    boards = document.get("boards")
    required = MOXFIELD_BOARDS.keys() - {"companions"}
    if not isinstance(boards, dict) or not required <= boards.keys():
        raise ValueError("Moxfield did not return a complete deck list.")
    rows = []
    for key, zone in MOXFIELD_BOARDS.items():
        board = boards.get(key, {"cards": {}})
        cards = board.get("cards") if isinstance(board, dict) else None
        if not isinstance(cards, dict):
            raise ValueError("Moxfield returned an invalid card zone.")
        for row in cards.values():
            card = row.get("card") if isinstance(row, dict) else None
            quantity = row.get("quantity") if isinstance(row, dict) else None
            if not isinstance(card, dict) or type(quantity) is not int or not 0 < quantity <= 9_007_199_254_740_991:
                raise ValueError("Moxfield returned an invalid card entry.")
            card_name = card.get("name")
            if not isinstance(card_name, str) or not card_name.strip():
                raise ValueError("Moxfield returned a card without a name.")
            try:
                identifier = clean_identifier({
                    "id": card.get("scryfall_id"),
                    "set": card.get("set"),
                    "collector_number": card.get("cn"),
                })
            except ValueError:
                raise ValueError("Moxfield did not provide a printing for " + card_name + ".") from None
            rows.append({"board": zone, "quantity": quantity, "name": card_name, "identifier": identifier})
    return {"name": name.strip(), "rows": rows}

def create_app(scryfall=None, database_path=None):
    app = Flask(__name__, static_folder=None)
    render_host = os.environ.get("RENDER_EXTERNAL_HOSTNAME", "").strip().lower()
    render_url = os.environ.get("RENDER_EXTERNAL_URL", "").strip()
    if not render_host and render_url:
        render_host = urlsplit(render_url).hostname or ""
    access_key = os.environ.get("MOXLOCAL_ACCESS_KEY", "").strip().encode("utf-8")
    if render_host or render_url or os.environ.get("RENDER") == "true":
        if not access_key:
            raise RuntimeError("Set MOXLOCAL_ACCESS_KEY in this Render service's Environment tab, then deploy.")
        if not render_host:
            raise RuntimeError("Render did not supply RENDER_EXTERNAL_HOSTNAME or a usable RENDER_EXTERNAL_URL.")

    if access_key:
        app.config.update(
            SECRET_KEY=hashlib.sha256(b"deckbuilder-session-v1:" + access_key).digest(),
            PERMANENT_SESSION_LIFETIME=timedelta(days=30),
            SESSION_REFRESH_EACH_REQUEST=False,
            SESSION_COOKIE_NAME="deckbuilder_session",
            SESSION_COOKIE_SECURE=bool(render_host),
            SESSION_COOKIE_HTTPONLY=True,
            SESSION_COOKIE_SAMESITE="Lax",
        )

    moxfield = build_opener(NoRedirects())
    client = ScryfallClient() if scryfall is None else scryfall
    repository = DeckRepository(
        database_path or os.environ.get("MOXLOCAL_DB_PATH") or APP_DIR / "instance" / "moxlocal.sqlite3"
    )
    app.register_blueprint(create_library_blueprint(repository))
    riftbound_path = repository.path.with_name(repository.path.name + ".riftbound")
    app.register_blueprint(create_riftbound_blueprint(repository, riftbound_path, build_opener(NoRedirects())))
    app.register_blueprint(create_thumbnail_blueprint(ThumbnailCache(build_opener(NoRedirects()))))

    def json_response(body, status=200):
        response = jsonify(body)
        response.status_code = status
        response.headers["Cache-Control"] = "no-store"
        return response

    def relay(path, body=None):
        try:
            status, payload = client.fetch(path, body)
        except (OSError, ValueError, HTTPClientError):
            return json_response(
                {"details": "Could not reach Scryfall. Check your connection and try again."}, 502
            )
        return json_response(payload, status)

    @app.before_request
    def check_access():
        host = request.headers.get("Host", "").lower()
        origin = request.headers.get("Origin")
        if render_host:
            allowed = host == render_host and (not origin or origin == f"https://{render_host}")
        else:
            local_host = re.fullmatch(r"(127\.0\.0\.1|localhost)(:[0-9]+)?", host)
            allowed = local_host and (not origin or origin == f"http://{host}")
        if not allowed:
            return json_response({"details": "Open MoxLocal from its configured address."}, 403)
        if not access_key or request.endpoint == "login" or request.path in ("/style.css", "/mark.svg"):
            return
        if not session.get("authenticated"):
            if request.path in ("/riftbound", "/riftbound.html"):
                return redirect("/login?workspace=riftbound")
            if request.path in ("/", "/index.html"):
                return redirect("/login")
            return json_response({"details": "Sign in again to access your decks."}, 401)

    @app.route("/login", methods=["GET", "POST"])
    def login():
        riftbound = request.args.get("workspace") == "riftbound"
        destination = "/riftbound" if riftbound else "/"
        if not access_key or session.get("authenticated"):
            return redirect(destination)
        if request.method == "POST":
            if compare_digest(request.form.get("key", "").encode("utf-8"), access_key):
                session.clear()
                session["authenticated"] = True
                session.permanent = request.form.get("remember") == "on"
                return redirect(destination, code=303)
            return render_template("login.html", failed=True, riftbound=riftbound), 401
        return render_template("login.html", failed=False, riftbound=riftbound)

    @app.post("/logout")
    def logout():
        if access_key:
            session.clear()
        return redirect("/login", code=303)

    @app.after_request
    def prevent_caching_protected_pages(response):
        if access_key:
            response.headers["Cache-Control"] = "private, no-store"
        return response

    @app.errorhandler(HTTPException)
    def handle_http_error(error):
        details = "Page not found." if error.code == 404 else error.description
        response = json_response({"details": details}, error.code)
        if error.code == 405:
            response.headers["Allow"] = error.get_response().headers["Allow"]
        return response

    @app.get("/api/moxfield/<deck_id>")
    def moxfield_deck(deck_id):
        if not re.fullmatch(r"[A-Za-z0-9_-]{22}", deck_id):
            return json_response({"details": "Enter a valid Moxfield deck link."}, 400)
        upstream = Request("https://api2.moxfield.com/v3/decks/all/" + deck_id, headers={
            "User-Agent": "MoxLocal/1.0 (Magic deck manager)",
            "Accept": "application/json",
        })
        try:
            with moxfield.open(upstream, timeout=12) as response:
                data = response.read(MAX_MOXFIELD_BYTES + 1)
                if len(data) > MAX_MOXFIELD_BYTES:
                    return json_response({"details": "The Moxfield response was too large to import."}, 502)
            return json_response(parse_moxfield_deck(json.loads(data)))
        except HTTPError as error:
            if error.code in (401, 403, 404):
                return json_response({"details": "Moxfield could not share this deck. Check the link and its visibility."}, 404)
            return json_response({"details": "Moxfield is temporarily unavailable. Try again."}, 502)
        except ValueError as error:
            details = str(error) if not isinstance(error, json.JSONDecodeError) else "Moxfield did not return a deck list."
            return json_response({"details": details}, 502)
        except (OSError, HTTPClientError):
            return json_response({"details": "Could not reach Moxfield. Try again."}, 502)

    @app.get("/api/search")
    def search():
        query = request.args.get("q", "").strip()
        page = request.args.get("page") or "1"
        page_number = int(page) if re.fullmatch(r"[0-9]{1,3}", page) else 0
        if not query or len(query) > 600 or not 1 <= page_number <= 500:
            return json_response({"details": "Enter a card query of up to 600 characters and a valid page."}, 400)
        params = {
            "q": query,
            "page": str(page_number),
            "unique": "prints" if request.args.get("prints") == "1" else "cards",
        }
        return relay("/cards/search?" + urlencode(params))

    @app.post("/api/collection")
    def collection():
        request.max_content_length = 32_768
        payload = request.get_json(silent=True)
        identifiers = payload.get("identifiers") if isinstance(payload, dict) else None
        if not isinstance(identifiers, list) or not 1 <= len(identifiers) <= 75:
            return json_response({"details": "Provide between 1 and 75 card identifiers."}, 400)
        try:
            cleaned = [clean_identifier(identifier) for identifier in identifiers]
        except ValueError:
            return json_response({"details": "Invalid card identifiers."}, 400)
        return relay("/cards/collection", json.dumps({"identifiers": cleaned}).encode("utf-8"))

    @app.get("/riftbound")
    def riftbound_page():
        return frontend("riftbound.html")

    @app.get("/")
    @app.get("/<name>")
    def frontend(name="index.html"):
        mime_type = STATIC_FILES.get(name)
        if mime_type is None:
            return json_response({"details": "Page not found."}, 404)
        response = send_from_directory(APP_DIR, name, mimetype=mime_type)
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    return app


if __name__ == "__main__":
    port = int(os.environ.get("PORT", str(DEFAULT_PORT)))
    create_app().run(host="127.0.0.1", port=port, debug=False)
