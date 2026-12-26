"""Polling coordinator for one SE7ENX server."""

from __future__ import annotations

import asyncio
import inspect
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from homeassistant.util import dt as dt_util

from .api import (
    Se7enxAuthError,
    Se7enxClient,
    Se7enxConnectionError,
    Se7enxPermissionError,
    Se7enxResponseError,
)
from .const import (
    CONF_SCAN_INTERVAL,
    DEFAULT_SCAN_INTERVAL,
    DOMAIN,
    LOGGER,
    MAX_SCAN_INTERVAL,
    MIN_SCAN_INTERVAL,
)


@dataclass
class Se7enxData:
    """One consistent snapshot of the server."""

    overview: dict[str, Any]
    notices: list[dict[str, Any]] = field(default_factory=list)
    building: dict[str, Any] | None = None
    permissions: frozenset[str] = frozenset()

    def prayer(self, key: str) -> dict[str, Any] | None:
        """Prayer row of today's schedule (dhuhr carries jumua=True on Fridays)."""
        for row in self.overview.get("prayers") or []:
            if row.get("key") == key:
                return row
        return None

    def server_now(self) -> datetime:
        """Server clock of this snapshot (expiry is defined by the server's time)."""
        parsed = dt_util.parse_datetime(str(self.overview.get("now") or ""))
        return parsed or dt_util.utcnow()

    def open_notices(self, now: datetime | None = None) -> list[dict[str, Any]]:
        """Notices for this role not yet acknowledged and not expired."""
        ref = now or self.server_now()
        out = []
        for notice in self.notices:
            if notice.get("acknowledgedBy"):
                continue
            expires = dt_util.parse_datetime(notice.get("expiresAt") or "")
            if expires is not None and expires <= ref:
                continue
            out.append(notice)
        return out

    def missed_notices(self, now: datetime | None = None) -> list[dict[str, Any]]:
        """Notices for this role that expired without acknowledgement."""
        ref = now or self.server_now()
        out = []
        for notice in self.notices:
            if notice.get("acknowledgedBy"):
                continue
            expires = dt_util.parse_datetime(notice.get("expiresAt") or "")
            if expires is not None and expires <= ref:
                out.append(notice)
        return out


def scan_interval(entry: ConfigEntry) -> timedelta:
    """Polling interval from the options, clamped to the supported range."""
    try:
        seconds = int(entry.options.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL))
    except (TypeError, ValueError):
        seconds = DEFAULT_SCAN_INTERVAL
    return timedelta(seconds=max(MIN_SCAN_INTERVAL, min(MAX_SCAN_INTERVAL, seconds)))


class Se7enxCoordinator(DataUpdateCoordinator[Se7enxData]):
    """Fetch overview, own notices and (if permitted) building data."""

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        client: Se7enxClient,
        instance: dict[str, Any],
    ) -> None:
        """Initialise; `instance` is the /api/instance answer at setup."""
        kwargs: dict[str, Any] = {}
        # Newer Home Assistant versions take the entry explicitly.
        if "config_entry" in inspect.signature(DataUpdateCoordinator.__init__).parameters:
            kwargs["config_entry"] = entry
        super().__init__(
            hass,
            LOGGER,
            name=f"{DOMAIN} ({instance.get('name') or entry.title})",
            update_interval=scan_interval(entry),
            **kwargs,
        )
        self.client = client
        self.entry = entry
        self.instance = instance

    @property
    def instance_id(self) -> str:
        """Stable id of the SE7ENX installation."""
        return str(self.instance["id"])

    @property
    def building_enabled(self) -> bool:
        """Whether the token may read building data and the server provides it."""
        caps = self.instance.get("capabilities") or {}
        return bool(caps.get("building"))

    async def _async_update_data(self) -> Se7enxData:
        try:
            overview, notices = await asyncio.gather(
                self.client.async_get_overview(), self.client.async_get_notices()
            )
            permissions = frozenset((overview.get("me") or {}).get("permissions") or [])
            building = None
            if self.building_enabled and "bms:read" in permissions:
                try:
                    building = await self.client.async_get_building()
                except Se7enxPermissionError:
                    building = None
        except Se7enxAuthError as err:
            # Starts the re-authentication flow; entities become unavailable.
            raise ConfigEntryAuthFailed("SE7ENX rejected the API token") from err
        except Se7enxPermissionError as err:
            raise UpdateFailed(f"SE7ENX refused the request ({err.code})") from err
        except Se7enxConnectionError as err:
            raise UpdateFailed(f"SE7ENX is unreachable ({err})") from err
        except Se7enxResponseError as err:
            raise UpdateFailed(f"Unexpected answer from SE7ENX ({err})") from err
        return Se7enxData(
            overview=overview,
            notices=list(notices.get("notices") or []),
            building=building,
            permissions=permissions,
        )
