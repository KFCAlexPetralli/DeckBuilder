import re
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from http.client import HTTPException
from threading import RLock
from time import monotonic
from urllib.request import Request

from flask import Blueprint, Response, jsonify, request


IMAGE_PATH = re.compile(r"(?:front|back)/[0-9a-f]/[0-9a-f]/[0-9a-f-]{36}\.jpg(?:\?[0-9]{1,16})?")
CARD_IMAGE_PATH = re.compile(r"(?:normal|art_crop)/" + IMAGE_PATH.pattern)
MAX_THUMBNAIL_BYTES = 96 * 1024
MAX_IMAGE_BYTES = 512 * 1024
MAX_CACHE_BYTES = 24 * 1024 * 1024
PRELOAD_LIMIT = 24


class ThumbnailCache:
    def __init__(self, opener):
        self.opener = opener
        self.executor = ThreadPoolExecutor(max_workers=6, thread_name_prefix="card-preview")
        self.lock = RLock()
        self.cache = OrderedDict()
        self.cache_bytes = 0
        self.pending = {}

    def _download(self, key):
        full_image = CARD_IMAGE_PATH.fullmatch(key)
        limit = MAX_IMAGE_BYTES if full_image else MAX_THUMBNAIL_BYTES
        path = key if full_image else "small/" + key
        upstream = Request("https://cards.scryfall.io/" + path, headers={
            "User-Agent": "MoxLocal/1.0 (Magic deck manager)",
            "Accept": "image/jpeg",
        })
        try:
            with self.opener.open(upstream, timeout=6) as response:
                if response.headers.get_content_type() != "image/jpeg":
                    return None
                data = response.read(limit + 1)
                if len(data) <= limit and data.startswith(b"\xff\xd8\xff"):
                    return data
        except (OSError, HTTPException):
            return None
        return None

    def _complete(self, key, future):
        with self.lock:
            self.pending.pop(key, None)
            if not future.cancelled() and future.exception() is None:
                image = future.result()
                self._evict(key)
                self.cache[key] = (monotonic() + (86_400 if image else 30), image)
                self.cache_bytes += len(image or b"")
                while len(self.cache) > 512 or self.cache_bytes > MAX_CACHE_BYTES:
                    self._evict(next(iter(self.cache)))

    def _evict(self, key):
        cached = self.cache.pop(key, None)
        if cached and cached[1]:
            self.cache_bytes -= len(cached[1])

    def _queue(self, key):
        future = self.pending.get(key)
        if future is None:
            future = self.executor.submit(self._download, key)
            self.pending[key] = future
            future.add_done_callback(lambda completed: self._complete(key, completed))
        return future

    def preload(self, keys):
        with self.lock:
            for key in keys:
                if len(self.pending) >= PRELOAD_LIMIT:
                    break
                if key not in self.cache or self.cache[key][0] <= monotonic():
                    self._queue(key)

    def get(self, key):
        with self.lock:
            cached = self.cache.get(key)
            if cached and cached[0] > monotonic():
                self.cache.move_to_end(key)
                return cached[1]
            self._evict(key)
            if key not in self.pending and len(self.pending) >= PRELOAD_LIMIT:
                return None
            future = self._queue(key)
        try:
            return future.result(timeout=8)
        except TimeoutError:
            return None


def create_thumbnail_blueprint(cache):
    api = Blueprint("thumbnails", __name__, url_prefix="/api/thumbnails")

    @api.post("/preload")
    def preload():
        request.max_content_length = 4096
        keys = request.get_json(silent=True)
        if (
            not isinstance(keys, list) or len(keys) > PRELOAD_LIMIT
            or any(not isinstance(key, str) or not IMAGE_PATH.fullmatch(key) for key in keys)
        ):
            return jsonify(details="Invalid Scryfall thumbnail paths."), 400
        cache.preload(dict.fromkeys(keys))
        return "", 202

    @api.get("/<path:filename>")
    def thumbnail(filename):
        if request.query_string:
            filename += "?" + request.query_string.decode("ascii", errors="replace")
        if not (IMAGE_PATH.fullmatch(filename) or CARD_IMAGE_PATH.fullmatch(filename)):
            return "", 404
        data = cache.get(filename)
        if data is None:
            return "", 404
        return Response(data, mimetype="image/jpeg", headers={"X-Content-Type-Options": "nosniff"})

    return api
