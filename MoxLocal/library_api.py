import json
import math
import re
import sqlite3

from flask import Blueprint, current_app, jsonify, request

from deck_repository import LibraryConflict, ProfileNameTaken, ProfileNotFound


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


def _validate_decks(decks, *, formats=FORMATS, boards=BOARDS, valid_card=_valid_card):
    ids = set()
    for deck in decks:
        if (
            not isinstance(deck, dict)
            or any(not isinstance(deck.get(field), str) for field in ("id", "name", "notes", "format"))
            or not deck["id"] or not deck["name"].strip()
            or deck["id"] in ids or deck["format"] not in formats
            or not isinstance(deck.get("entries"), list)
        ):
            raise ValueError("Invalid deck in library.")
        ids.add(deck["id"])
        entry_ids = set()
        for entry in deck["entries"]:
            if (
                not isinstance(entry, dict)
                or not isinstance(entry.get("id"), str) or not entry["id"] or entry["id"] in entry_ids
                or not isinstance(entry.get("board"), str) or entry["board"] not in boards
                or type(entry.get("quantity")) is not int or not 0 < entry["quantity"] <= 9_007_199_254_740_991
                or not valid_card(entry.get("card"))
            ):
                raise ValueError("Invalid card entry in library.")
            tags = entry.get("tags", [])
            if not isinstance(tags, list) or any(
                not isinstance(tag, str) or not tag.strip() or len(tag) > 40 or "," in tag for tag in tags
            ):
                raise ValueError("Card tags must be nonempty names of up to 40 characters, without commas.")
            entry_ids.add(entry["id"])
        link = deck.get("moxfieldUrl")
        if link is not None and (
            not isinstance(link, str) or not re.fullmatch(r"https://moxfield\.com/decks/[A-Za-z0-9_-]{22}", link)
        ):
            raise ValueError("Invalid Moxfield deck link.")
    json.dumps(decks, allow_nan=False)
    return ids


def _library_payload():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict) or not isinstance(payload.get("decks"), list):
        raise ValueError("Expected a deck library.")
    ids = _validate_decks(payload["decks"])
    active = payload.get("active")
    if (ids and (not isinstance(active, str) or active not in ids)) or (not ids and active is not None):
        raise ValueError("Invalid active deck.")
    return payload


def apply_profile_changes(repository, profile_id, validate_decks):
    payload = request.get_json(silent=True)
    changes = payload.get("changes") if isinstance(payload, dict) else None
    if not isinstance(changes, list) or not changes:
        raise ValueError("Expected deck changes.")
    ids = set()
    for change in changes:
        if not isinstance(change, dict) or not {"id", "before", "after"} <= change.keys():
            raise ValueError("Invalid deck change.")
        deck_id = change["id"]
        if not isinstance(deck_id, str) or not deck_id or deck_id in ids:
            raise ValueError("Invalid deck ID.")
        ids.add(deck_id)
        for deck in (change["before"], change["after"]):
            if deck is not None and validate_decks([deck]) != {deck_id}:
                raise ValueError("Deck ID does not match its change.")
    repository.apply_changes(profile_id, changes, payload.get("database"))
    return "", 204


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

    @api.get("/profiles")
    def list_profiles():
        return jsonify(repository.list_profiles())

    @api.post("/profiles")
    def create_profile():
        payload = request.get_json(silent=True)
        name = payload.get("name") if isinstance(payload, dict) else None
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 60:
            raise ValueError("Enter a profile name of 1 to 60 characters.")
        restore_id = payload.get("restoreId")
        if restore_id is not None and (not isinstance(restore_id, str) or not re.fullmatch("[0-9a-f]{32}", restore_id)):
            raise ValueError("Invalid profile ID.")
        return jsonify(repository.create_profile(name.strip(), restore_id)), 201

    @api.get("/profiles/<profile_id>")
    def load_profile(profile_id):
        return jsonify(repository.load(profile_id))

    @api.patch("/profiles/<profile_id>")
    def save_profile(profile_id):
        return apply_profile_changes(repository, profile_id, _validate_decks)

    @api.errorhandler(ValueError)
    def invalid_payload(error):
        return jsonify(details=str(error)), 400

    @api.errorhandler(LibraryConflict)
    def conflict(_error):
        return jsonify(details="This deck changed in another window."), 409

    @api.errorhandler(ProfileNotFound)
    def missing_profile(_error):
        return jsonify(details="Profile not found."), 404

    @api.errorhandler(ProfileNameTaken)
    def duplicate_profile(_error):
        return jsonify(details="A profile with that name already exists."), 409

    @api.errorhandler(sqlite3.Error)
    def database_error(error):
        current_app.logger.error("Deck library database error: %s", error)
        return jsonify(details="The deck database is unavailable. Try again."), 503

    return api
