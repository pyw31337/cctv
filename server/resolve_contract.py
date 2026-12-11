"""Resolve response contract for the LetsView (CCTV) interpretation server.

Pure-stdlib module: no Flask, no requests, no app imports. It owns the
``/resolve`` / ``/healthz`` response shapes from PLAN.md §4.1 so the shapes
can be unit-tested without importing the Flask app, and so the client
contract stays identical no matter which provider resolver produced it.

Contract summary (PLAN.md §4.1):

* Success: HTTP 200 + ``{"status": "ok", "playable_url": ..., ...}``.
* Interpretation failure: HTTP 200 + ``{"status": "failed", "reason": ...}``.
  HTTP 5xx means "the server itself could not answer", never "this camera
  cannot play right now". HTTP 400 is reserved for a malformed request
  (e.g. missing ``cctv`` parameter); rate limiting stays HTTP 429 via the
  existing ``before_request`` hook.
* ``reason`` is one of: ``no_url`` | ``token_stale`` | ``upstream_down`` |
  ``unsupported`` | ``timeout`` | ``resolver_error`` | ``unknown``.
* Server-side interpretation deadline: 8 seconds (PLAN §4.1 starting
  value, env-overridable in app.py as RESOLVE_DEADLINE_SECONDS).
"""

from __future__ import annotations

import time
from datetime import datetime, timezone

# ---------------------------------------------------------------------------
# Failure reasons (PLAN.md §4.1). Keep the messages short and honest:
# never invent a cause the server did not observe.
# ---------------------------------------------------------------------------

REASONS = (
    "no_url",
    "token_stale",
    "upstream_down",
    "unsupported",
    "timeout",
    "resolver_error",
    "unknown",
)

# Korean user-facing message per reason. ``token_stale`` keeps the wording
# the client already shows (PLAN.md §3.7).
REASON_MESSAGES = {
    "no_url": "이 카메라는 재생할 수 있는 영상 주소가 없습니다.",
    "token_stale": "도로공사 영상 토큰이 갱신되지 않았습니다.",
    "upstream_down": "영상 제공 서버에 연결할 수 없습니다.",
    "unsupported": "이 브라우저에서 재생할 수 없는 형식입니다.",
    "timeout": "영상 주소를 받아오는 데 시간이 너무 오래 걸렸습니다.",
    "resolver_error": "영상 주소를 해석하는 중 오류가 발생했습니다.",
    "unknown": "원인을 확인할 수 없습니다.",
}

# Whether the client may retry the same camera once after waiting.
REASON_RETRYABLE = {
    "no_url": False,
    "token_stale": True,
    "upstream_down": True,
    "unsupported": False,
    "timeout": True,
    "resolver_error": True,
    "unknown": False,
}

# Seconds the client should wait before the one retry (only when retryable).
REASON_RETRY_AFTER_S = {
    "token_stale": 60,
    "upstream_down": 30,
    "timeout": 10,
    "resolver_error": 30,
}

URL_KINDS = ("hls", "mp4", "youtube", "redirect")

RESOLVERS = (
    "direct",
    "z3",
    "utic",
    "gits",
    "jeju",
    "daejeon",
    "kbs",
    "spatic",
    "other",
)


def utc_iso_now() -> str:
    """UTC ISO-8601 timestamp with ``Z`` suffix (matches existing snapshots)."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def infer_url_kind(url: str) -> str:
    """Best-effort ``url_kind`` from a resolved URL. Never raises."""
    value = (url or "").split("?", 1)[0].lower()
    if value.endswith(".m3u8"):
        return "hls"
    if value.endswith(".mp4"):
        return "mp4"
    if "youtube.com" in (url or "").lower() or "youtu.be" in (url or "").lower():
        return "youtube"
    return "redirect"


def success_payload(
    cctv: str,
    canonical_id: str,
    playable_url: str,
    url_kind: str,
    resolver: str,
    verified_at: str | None,
    cache_age_min: float | None = None,
    expires_in_s: int | None = None,
) -> dict:
    """Build a ``status: "ok"`` /resolve payload (PLAN.md §4.1)."""
    payload: dict = {
        "cctv": cctv,
        "canonical_id": canonical_id,
        "status": "ok",
        "playable_url": playable_url,
        "url_kind": url_kind if url_kind in URL_KINDS else "redirect",
        "resolver": resolver if resolver in RESOLVERS else "other",
        "verified_at": verified_at,
    }
    # Z3-only fields. Omitted for other resolvers (PLAN.md §4.1: "생략 가능").
    if cache_age_min is not None:
        payload["cache_age_min"] = cache_age_min
    if expires_in_s is not None:
        payload["expires_in_s"] = expires_in_s
    return payload


def failure_payload(
    cctv: str,
    canonical_id: str,
    reason: str,
    fallback_direct_url: str | None = None,
    message: str | None = None,
) -> dict:
    """Build a ``status: "failed"`` /resolve payload (PLAN.md §4.1)."""
    if reason not in REASONS:
        reason = "unknown"
    payload: dict = {
        "cctv": cctv,
        "canonical_id": canonical_id,
        "status": "failed",
        "reason": reason,
        "message": message or REASON_MESSAGES[reason],
        "retryable": REASON_RETRYABLE[reason],
    }
    retry_after = REASON_RETRY_AFTER_S.get(reason)
    if payload["retryable"] and retry_after is not None:
        payload["retry_after_s"] = retry_after
    if fallback_direct_url:
        payload["fallback"] = {"direct_url": fallback_direct_url}
    return payload


class Deadline:
    """A single server-side budget for one /resolve call (PLAN §4.1: 8s).

    Every upstream hop takes ``min(remaining, per-hop cap)`` as its timeout,
    so the total can never exceed the budget no matter how many hops a
    provider resolver performs. Expiry raises ``TimeoutError``.
    """

    def __init__(self, seconds: float):
        if seconds <= 0:
            raise ValueError("deadline must be positive")
        self._started = time.monotonic()
        self._budget = float(seconds)

    def remaining(self) -> float:
        """Seconds left; never negative."""
        return max(0.0, self._budget - (time.monotonic() - self._started))

    def expired(self) -> bool:
        return self.remaining() <= 0

    def check(self) -> None:
        """Raise TimeoutError when the budget is exhausted."""
        if self.expired():
            raise TimeoutError("resolve deadline exceeded")

    def timeout_for(self, cap_seconds: float) -> float:
        """Per-hop timeout: the smaller of the remaining budget and ``cap``.

        Returns 0 when expired; callers must check before using it.
        """
        return min(max(0.0, self.remaining()), float(cap_seconds))
