"""Authenticated client for the SE7ENX HTTP API.

Read endpoints only, plus the two notice actions the SE7ENX role model
allows (acknowledge, mark as read). The client never calls a route that
plays audio, writes KNX/MQTT or changes settings. Authentication uses an
SE7ENX account API token (``sx_…``) sent as a Bearer token; the token is
never logged.
"""

from __future__ import annotations

import asyncio
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

import aiohttp

from .const import NOTICE_ID_RE, REQUEST_TIMEOUT


class Se7enxError(Exception):
    """Base error."""


class Se7enxConnectionError(Se7enxError):
    """Server unreachable, timed out, overloaded or answered 5xx."""


class Se7enxAuthError(Se7enxError):
    """Token missing, invalid, revoked or its account disabled (HTTP 401)."""


class Se7enxPermissionError(Se7enxError):
    """Authenticated, but the account role does not allow the call (HTTP 403)."""

    def __init__(self, code: str = "forbidden") -> None:
        """Keep the server's machine-readable code (forbidden, demo_locked, ...)."""
        super().__init__(code)
        self.code = code


class Se7enxResponseError(Se7enxError):
    """Unexpected status code or payload."""


class Se7enxNotFoundError(Se7enxResponseError):
    """The requested object does not exist (HTTP 404)."""


def normalize_url(raw: str) -> str:
    """Return ``scheme://host[:port][/base-path]`` or raise ValueError.

    ``host:3000`` defaults to http. Credentials, query strings and fragments
    are refused so a token can never end up in a URL.
    """
    value = (raw or "").strip()
    if not value:
        raise ValueError("empty")
    if "://" not in value:
        value = "http://" + value
    parts = urlsplit(value)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError("scheme/host")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("credentials/query/fragment")
    try:
        parts.port  # noqa: B018 - validates the port number
    except ValueError as err:
        raise ValueError("port") from err
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), "", ""))


class Se7enxClient:
    """Minimal async client (one aiohttp session shared with Home Assistant)."""

    def __init__(
        self,
        session: aiohttp.ClientSession,
        url: str,
        token: str,
        *,
        timeout: float = REQUEST_TIMEOUT,
        user_agent: str = "SE7ENX-HomeAssistant",
    ) -> None:
        """Create the client; raises ValueError for an invalid URL."""
        self._session = session
        self._url = normalize_url(url)
        self._token = token
        self._timeout = aiohttp.ClientTimeout(total=timeout)
        self._user_agent = user_agent

    @property
    def url(self) -> str:
        """Base URL of the server."""
        return self._url

    async def _request(self, method: str, path: str, *, json: Any = None) -> dict[str, Any]:
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/json",
            "User-Agent": self._user_agent,
        }
        try:
            async with self._session.request(
                method,
                self._url + path,
                headers=headers,
                json=json,
                timeout=self._timeout,
                allow_redirects=False,
            ) as resp:
                payload: Any = None
                if resp.content_type == "application/json":
                    try:
                        payload = await resp.json()
                    except (aiohttp.ContentTypeError, ValueError) as err:
                        raise Se7enxResponseError("invalid JSON") from err
                if resp.status == 401:
                    raise Se7enxAuthError("token rejected")
                if resp.status == 403:
                    code = payload.get("code") if isinstance(payload, dict) else None
                    raise Se7enxPermissionError(str(code or "forbidden"))
                if resp.status == 404:
                    raise Se7enxNotFoundError("not found")
                if resp.status == 429 or resp.status >= 500:
                    raise Se7enxConnectionError(f"HTTP {resp.status}")
                if resp.status >= 300 or not isinstance(payload, dict):
                    raise Se7enxResponseError(f"HTTP {resp.status}")
                return payload
        except (aiohttp.ClientError, asyncio.TimeoutError) as err:
            raise Se7enxConnectionError(type(err).__name__) from err

    # ---- read ----
    async def async_get_instance(self) -> dict[str, Any]:
        """Installation identity and the capabilities of this token."""
        data = await self._request("GET", "/api/instance")
        if not isinstance(data.get("id"), str) or not data.get("id"):
            raise Se7enxResponseError("not an SE7ENX server (no instance id)")
        return data

    async def async_get_overview(self) -> dict[str, Any]:
        """Prayer times, iqama, notices summary, system state, own permissions."""
        data = await self._request("GET", "/api/mosque/overview")
        if not isinstance(data.get("prayers"), list):
            raise Se7enxResponseError("unexpected overview payload")
        return data

    async def async_get_notices(self) -> dict[str, Any]:
        """Today's notices for this account's role (no passive receipt)."""
        data = await self._request("GET", "/api/notices?day=today&mine=1&receipt=0")
        if not isinstance(data.get("notices"), list):
            raise Se7enxResponseError("unexpected notices payload")
        return data

    async def async_get_building(self) -> dict[str, Any]:
        """Building monitoring (lighting, HVAC, energy) — read-only."""
        return await self._request("GET", "/api/bms/overview")

    # ---- notice actions (the only state changes this client can make) ----
    async def async_acknowledge(self, notice_id: str) -> dict[str, Any]:
        """Acknowledge a notice as the token's account."""
        return await self._notice_action(notice_id, "ack")

    async def async_mark_read(self, notice_id: str) -> dict[str, Any]:
        """Mark a notice as read by the token's account."""
        return await self._notice_action(notice_id, "read")

    async def _notice_action(self, notice_id: str, action: str) -> dict[str, Any]:
        if not NOTICE_ID_RE.match(notice_id or ""):
            raise ValueError("invalid notice id")
        return await self._request("POST", f"/api/notices/{quote(notice_id, safe='')}/{action}", json={})
