"""Server-side catalog lookup for ``/resolve`` (PLAN.md §4.1).

``/resolve`` takes a catalog id (``cctv``) and must know which provider
resolver to use and which provider parameters (``kind`` / ``cctvip`` /
``cctvid``) the camera needs. The client already knows these from its
boot/shard data, but the server must not trust hints alone: the catalog
is the authority for alias → canonical mapping and for the
``fallback.direct_url``.

Source of truth: ``cctv_data.json`` at the repository root — the file the
server already receives on both hosts (Oracle: ``deploy_to_oracle.sh``
rsyncs the whole checkout; Fly: the Dockerfile ``COPY``es it into
``/app``). Top-level structure is a JSON list (``build_boot_index.py``
enforces this).

Behavior when the catalog is missing or unreadable: the resolver still
works in hints-only mode (the client passes ``source`` / ``kind`` /
``cctvip`` / ``cctvName`` as query parameters). ``available`` is False in
that case and ``/healthz`` reports it. Alias resolution then falls back
to ``cctv_runtime.KNOWN_CAMERA_ID_ALIASES`` when that module is
importable, else to echoing the requested id.

Thread-safe, lazily loaded on first use, and reloaded automatically when
the file's mtime changes (the Oracle cron and the collectors rewrite the
file in place via atomic replace).
"""

from __future__ import annotations

import json
import os
import threading
from urllib.parse import parse_qs, urlparse

try:
    from cctv_runtime import KNOWN_CAMERA_ID_ALIASES as _RUNTIME_ALIASES
except Exception:  # pragma: no cover - cctv_runtime lives at repo root
    _RUNTIME_ALIASES = {}

DEFAULT_CATALOG_ENV = "CCTV_CATALOG_FILE"


def _coerce_text(value) -> str:
    if value is None:
        return ""
    return str(value).strip()


def _query_param(url: str, name: str) -> str:
    try:
        return (parse_qs(urlparse(url or "").query).get(name) or [""])[0].strip()
    except Exception:
        return ""


class Catalog:
    """Read-only index over ``cctv_data.json``."""

    def __init__(self, path: str | None = None):
        self._path = path or os.environ.get(DEFAULT_CATALOG_ENV) or ""
        self._lock = threading.Lock()
        self._mtime: float | None = None
        self._rows: list[dict] = []
        self._by_key: dict[str, dict] = {}
        self._load_error: str | None = None

    # -- loading -----------------------------------------------------------

    @property
    def path(self) -> str:
        return self._path

    @property
    def available(self) -> bool:
        self._ensure_loaded()
        return bool(self._rows)

    @property
    def row_count(self) -> int:
        self._ensure_loaded()
        return len(self._rows)

    @property
    def load_error(self) -> str | None:
        self._ensure_loaded()
        return self._load_error

    def _ensure_loaded(self) -> None:
        if not self._path:
            return
        try:
            mtime = os.path.getmtime(self._path)
        except OSError:
            with self._lock:
                if self._rows:
                    return
                self._load_error = "catalog-file-missing"
            return
        with self._lock:
            if self._mtime is not None and mtime == self._mtime:
                return
            self._load_locked(mtime)

    def _load_locked(self, mtime: float) -> None:
        try:
            with open(self._path, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            if not isinstance(data, list):
                raise ValueError("catalog top level is not a list")
        except Exception as exc:  # unreadable / malformed: keep old rows
            self._load_error = f"catalog-load-failed:{type(exc).__name__}"
            return
        by_key: dict[str, dict] = {}
        rows: list[dict] = []
        for item in data:
            if not isinstance(item, dict):
                continue
            rows.append(item)
            for key in (
                item.get("id"),
                item.get("canonical_id"),
                item.get("original_id"),
                item.get("source_id"),
            ):
                text = _coerce_text(key)
                if text:
                    by_key.setdefault(text.upper(), item)
        # Known typo aliases from cctv_runtime (e.g. L933066 -> L933067).
        for alias, canonical in _RUNTIME_ALIASES.items():
            target = by_key.get(str(canonical).upper())
            if target is not None:
                by_key.setdefault(str(alias).upper(), target)
        self._rows = rows
        self._by_key = by_key
        self._mtime = mtime
        self._load_error = None

    # -- lookup ------------------------------------------------------------

    def lookup(self, cctv_id: str) -> dict | None:
        """Find a catalog row by id / canonical id / alias / original id."""
        self._ensure_loaded()
        key = _coerce_text(cctv_id).upper()
        if not key:
            return None
        with self._lock:
            row = self._by_key.get(key)
            if row is not None:
                return row
            canonical = _RUNTIME_ALIASES.get(key) or _RUNTIME_ALIASES.get(key.upper())
            if canonical:
                return self._by_key.get(str(canonical).upper())
            return None

    def canonical_id(self, cctv_id: str, row: dict | None = None) -> str:
        """Canonical id for a request id (row's ``canonical_id``/``id`` wins)."""
        row = row if row is not None else self.lookup(cctv_id)
        if row is not None:
            for field in ("canonical_id", "id"):
                value = _coerce_text(row.get(field))
                if value:
                    # ``canonical_id`` is sometimes "SOURCE:ID"; keep the bare id
                    # when it already matches the request, else keep as stored.
                    return value
        key = _coerce_text(cctv_id).upper()
        return _RUNTIME_ALIASES.get(key, _coerce_text(cctv_id))

    # -- provider hints ----------------------------------------------------

    def provider_hints(self, row: dict | None) -> dict:
        """Extract resolver dispatch inputs from a catalog row.

        Returns keys: ``source``, ``kind``, ``cctvip``, ``cctvid``,
        ``cctv_name``, ``url``, ``direct_url``, ``backup_urls``.
        All values are strings (or a list for ``backup_urls``); missing
        values are empty strings / empty list.
        """
        hints = {
            "source": "",
            "kind": "",
            "cctvip": "",
            "cctvid": "",
            "cctv_name": "",
            "url": "",
            "direct_url": "",
            "backup_urls": [],
        }
        if not isinstance(row, dict):
            return hints
        hints["source"] = _coerce_text(row.get("source")).upper()
        hints["cctv_name"] = _coerce_text(row.get("name"))
        hints["url"] = _coerce_text(row.get("url"))
        hints["direct_url"] = _coerce_text(row.get("directUrl")) or hints["url"]
        backups = row.get("backup_urls")
        if isinstance(backups, list):
            hints["backup_urls"] = [_coerce_text(b) for b in backups if _coerce_text(b)]
        # Provider parameters live in the catalog URL's query string
        # (UTIC JSP URLs carry kind/cctvid/cctvip; /kb URLs carry cctvip;
        # the UTIC getGyeonggiCctvUrl API uses cctvIp for the same value).
        for candidate in (hints["url"], hints["direct_url"]):
            if not candidate:
                continue
            if not hints["kind"]:
                hints["kind"] = _query_param(candidate, "kind")
            if not hints["cctvip"]:
                hints["cctvip"] = _query_param(candidate, "cctvip") or _query_param(
                    candidate, "cctvIp")
            if not hints["cctvid"]:
                hints["cctvid"] = _query_param(candidate, "cctvid")
        if not hints["cctvid"]:
            hints["cctvid"] = _coerce_text(row.get("original_id")) or _coerce_text(row.get("id"))
        return hints
