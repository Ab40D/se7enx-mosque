"""Diagnostics — safe to attach to a public bug report.

Removed: the API token, the server address, the installation id and name,
the mosque location, account names, and notice titles/messages.
"""

from __future__ import annotations

from typing import Any

from homeassistant.components.diagnostics import async_redact_data
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import CONF_TOKEN, CONF_URL, DOMAIN
from .coordinator import Se7enxCoordinator

TO_REDACT = {
    CONF_TOKEN,
    CONF_URL,
    "configuration_url",
    "unique_id",
    "title",
    "message",
    "user",
    "users",
    "displayName",
    "acknowledgedBy",
    "readBy",
    "by",
    "location",
    "mosque",
    "city",
}
# Installation identity: dropped from the instance block (notice/zone ids stay).
INSTANCE_PRIVATE = ("id", "name", "url", "account")


async def async_get_config_entry_diagnostics(hass: HomeAssistant, entry: ConfigEntry) -> dict[str, Any]:
    """Return redacted diagnostics for one config entry."""
    coordinator: Se7enxCoordinator | None = hass.data.get(DOMAIN, {}).get(entry.entry_id)
    payload: dict[str, Any] = {
        "entry": {
            "title": entry.title,
            "data": dict(entry.data),
            "options": dict(entry.options),
            "unique_id": entry.unique_id,
            "uses_https": str(entry.data.get(CONF_URL, "")).startswith("https://"),
        },
    }
    if coordinator is not None:
        data = coordinator.data
        payload["instance"] = {k: v for k, v in coordinator.instance.items() if k not in INSTANCE_PRIVATE}
        payload["coordinator"] = {
            "last_update_success": coordinator.last_update_success,
            "update_interval_seconds": coordinator.update_interval.total_seconds() if coordinator.update_interval else None,
            "building_enabled": coordinator.building_enabled,
        }
        if data is not None:
            payload["snapshot"] = {
                "permissions": sorted(data.permissions),
                "role": (data.overview.get("me") or {}).get("role"),
                "overview": data.overview,
                "notices": [
                    {k: v for k, v in n.items() if k not in ("history", "delivery", "audience")} for n in data.notices
                ],
                "notice_count": len(data.notices),
                "building": data.building,
            }
    return async_redact_data(payload, TO_REDACT)
