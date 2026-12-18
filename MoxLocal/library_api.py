import json
import math
import sqlite3

from flask import Blueprint, current_app, jsonify, request

from deck_repository import LibraryConflict


FORMATS = {
    "commander", "modern", "standard", "pioneer", "pauper", "legacy", "vintage",
    "premodern", "brawl", "standardbrawl", "historic", "casual",
}
BOARDS = {"commander", "main", "side", "maybe"}


def _valid_card(card):
    if not isinstance(card, dict):
        return False
    if any(not isinstance(card.get(field), str) for field in ("id", "name", "type", "mana", "text")):
        return False
    value = card.get("value")
    return (
        type(value) in (int, float) and 0 <= value <= 9_007_199_254_740_991 and math.isfinite(value)
        and isinstance(card.get("images"), list) and all(isinstance(image, dict) for image in card["images"])
        and isinstance(card.get("identity"), list)
        and all(isinstance(color, str) and color in "WUBRGC" and len(color) == 1 for color in card["identity"])
        and isinstance(card.get("legalities"), dict)
    )


def _library_payload():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict) or not isinstance(payload.get("decks"), list):
        raise ValueError("Expected a deck library.")
    ids = set()
    for deck in payload["decks"]:
        if (
            not isinstance(deck, dict)
            or any(not isinstance(deck.get(field), str) for field in ("id", "name", "notes", "format"))
            or not deck["id"] or not deck["name"].strip()
            or deck["id"] in ids or deck["format"] not in FORMATS
            or not isinstance(deck.get("entries"), list)
        ):
            raise ValueError("Invalid deck in library.")
        ids.add(deck["id"])
        entry_ids = set()
        for entry in deck["entries"]:
            if (
                not isinstance(entry, dict)
                or not isinstance(entry.get("id"), str) or not entry["id"] or entry["id"] in entry_ids
                or not isinstance(entry.get("board"), str) or entry["board"] not in BOARDS
                or type(entry.get("quantity")) is not int or not 0 < entry["quantity"] <= 9_007_199_254_740_991
                or not _valid_card(entry.get("card"))
            ):
                raise ValueError("Invalid card entry in library.")
            entry_ids.add(entry["id"])
    active = payload.get("active")
    if (ids and (not isinstance(active, str) or active not in ids)) or (not ids and active is not None):
        raise ValueError("Invalid active deck.")
    # Refuse nonstandard JSON numbers in optional printing data, too.
    json.dumps(payload["decks"], allow_nan=False)
    return payload


def create_library_blueprint(repository):
    api = Blueprint("library", __name__, url_prefix="/api/library")

    @api.after_request
    def disable_cache(response):
        response.headers["Cache-Control"] = "no-store"
        return response

    @api.get("")
    def load():
        return jsonify(repository.load())

    @api.put("")
    def save():
        payload = _library_payload()
        revision = payload.get("revision")
        if type(revision) is not int or not 0 <= revision < 9_223_372_036_854_775_807:
            raise ValueError("Invalid library revision.")
        return jsonify(revision=repository.save(payload["decks"], payload.get("active"), revision))

    @api.post("/import")
    def import_browser_library():
        payload = _library_payload()
        return jsonify(repository.import_browser_library(payload["decks"], payload.get("active")))

    @api.errorhandler(ValueError)
    def invalid_payload(error):
        return jsonify(details=str(error)), 400

    @api.errorhandler(LibraryConflict)
    def conflict(_error):
        return jsonify(details="The deck library changed in another tab."), 409

    @api.errorhandler(sqlite3.Error)
    def database_error(error):
        current_app.logger.error("Deck library database error: %s", error)
        return jsonify(details="The deck database is unavailable. Try again."), 503

    return api
