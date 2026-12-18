import json
import re
import sqlite3
from functools import lru_cache
from http.client import HTTPException
from urllib.parse import urlencode
from urllib.request import Request

from flask import Blueprint, Response, current_app, jsonify, request

from deck_repository import DeckRepository, LibraryConflict, ProfileNameTaken, ProfileNotFound
from library_api import _validate_decks, apply_profile_changes


BOARDS = {"legend", "champion", "main", "runes", "battlefields", "side"}
PAGE_SIZE = 24
MAX_RESPONSE = 2 * 1024 * 1024
IMAGE_BASE = "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/"
IMAGE_NAME = re.compile(r"[a-f0-9]{40}-[0-9]{1,5}x[0-9]{1,5}\.(?:png|jpe?g|webp)")
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp"}


def valid_card(card):
    return (
        isinstance(card, dict)
        and all(isinstance(card.get(key), str) for key in ("id", "name", "type", "text", "image"))
        and bool(card["id"] and card["name"])
        and isinstance(card.get("domains"), list)
        and all(isinstance(domain, str) for domain in card["domains"])
        and (card.get("energy") is None or type(card["energy"]) is int)
    )


def validate_decks(decks):
    return _validate_decks(decks, formats={"riftbound"}, boards=BOARDS, valid_card=valid_card)


def normalize_card(raw):
    classification = raw.get("classification") or {}
    return {
        "id": raw.get("riftbound_id") or raw["id"],
        "name": raw["name"],
        "type": classification.get("type") or "",
        "domains": classification.get("domain") or [],
        "energy": (raw.get("attributes") or {}).get("energy"),
        "text": (raw.get("text") or {}).get("plain") or "",
        "image": (raw.get("media") or {}).get("image_url") or "",
    }


def create_riftbound_blueprint(profiles, database_path, opener):
    api = Blueprint("riftbound", __name__, url_prefix="/api/riftbound")

    @lru_cache(maxsize=1)
    def library():
        return DeckRepository(database_path)

    def profile_library(profile_id):
        profile = next((item for item in profiles.list_profiles() if item["id"] == profile_id), None)
        if profile is None:
            raise ProfileNotFound()
        repository = library()
        try:
            repository.load(profile_id)
        except ProfileNotFound:
            try:
                repository.create_profile(profile["name"], profile_id)
            except ProfileNameTaken:
                # A concurrent request can create this profile while we open it.
                repository.load(profile_id)
        return repository

    @api.after_request
    def disable_cache(response):
        response.headers["Cache-Control"] = "no-store"
        return response

    @api.get("/profiles/<profile_id>")
    def load(profile_id):
        return jsonify(profile_library(profile_id).load(profile_id))

    @api.patch("/profiles/<profile_id>")
    def save(profile_id):
        return apply_profile_changes(profile_library(profile_id), profile_id, validate_decks)

    @api.get("/cards")
    def cards():
        query = request.args.get("q", "").strip()
        page = request.args.get("page", 1, type=int)
        if len(query) > 100 or not 1 <= page <= 1000:
            raise ValueError("Enter a search of up to 100 characters and a valid page.")
        params = {"page": page, "size": PAGE_SIZE}
        path = "/cards"
        if query:
            path += "/name"
            params["fuzzy"] = query
        upstream = Request("https://api.riftcodex.com" + path + "?" + urlencode(params), headers={
            "User-Agent": "MoxLocal/1.0 (deck manager)",
            "Accept": "application/json",
        })
        try:
            with opener.open(upstream, timeout=10) as response:
                data = response.read(MAX_RESPONSE + 1)
            if len(data) > MAX_RESPONSE:
                raise ValueError("Card response too large")
            result = json.loads(data)
            items = [normalize_card(card) for card in result["items"]]
            if not all(valid_card(card) for card in items) or type(result["pages"]) is not int:
                raise ValueError("Invalid card data")
            return jsonify(cards=items, pages=result["pages"])
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
            current_app.logger.warning("Riftcodex search failed: %s", error)
            return jsonify(details="Could not load Riftbound cards. Try again in a moment."), 502

    @lru_cache(maxsize=24)
    def image_data(filename):
        upstream = Request(IMAGE_BASE + filename + "?accountingTag=RB", headers={
            "User-Agent": "MoxLocal/1.0 (deck manager)",
            "Accept": "image/png, image/webp, image/jpeg",
        })
        with opener.open(upstream, timeout=10) as response:
            content_type = response.headers.get_content_type()
            if content_type not in IMAGE_TYPES:
                raise ValueError("Unexpected card image type")
            data = response.read(MAX_RESPONSE + 1)
        if not data or len(data) > MAX_RESPONSE:
            raise ValueError("Invalid card image size")
        return data, content_type

    @api.get("/images/<filename>")
    def card_image(filename):
        if not IMAGE_NAME.fullmatch(filename):
            return "", 404
        try:
            data, content_type = image_data(filename)
        except (OSError, HTTPException, ValueError):
            return "", 502
        return Response(data, mimetype=content_type, headers={"X-Content-Type-Options": "nosniff"})

    @api.errorhandler(ValueError)
    def invalid(error):
        return jsonify(details=str(error)), 400

    @api.errorhandler(ProfileNotFound)
    def missing(_error):
        return jsonify(details="Profile not found."), 404

    @api.errorhandler(LibraryConflict)
    def conflict(_error):
        return jsonify(details="This Riftbound deck changed elsewhere."), 409

    @api.errorhandler(sqlite3.Error)
    def database_error(error):
        current_app.logger.error("Riftbound library database error: %s", error)
        return jsonify(details="The Riftbound library is unavailable. Try again."), 503

    return api
