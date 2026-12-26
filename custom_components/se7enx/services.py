"""Notice services: acknowledge / mark read — and nothing else.

Both are gated three times:
1. the Home Assistant administrator must enable "notice actions" in the
   integration options (off by default);
2. the SE7ENX role of the token must hold the permission
   (acknowledge: notifications:ack, read: notifications:read);
3. the SE7ENX server enforces RBAC and the notice audience again.
"""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant, ServiceCall, ServiceResponse, SupportsResponse, callback
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import config_validation as cv

from .api import (
    Se7enxAuthError,
    Se7enxConnectionError,
    Se7enxNotFoundError,
    Se7enxPermissionError,
    Se7enxResponseError,
)
from .const import (
    ATTR_CONFIG_ENTRY_ID,
    ATTR_NOTICE_ID,
    CONF_ALLOW_NOTICE_ACTIONS,
    DOMAIN,
    NOTICE_ID_PATTERN,
    SERVICE_ACKNOWLEDGE,
    SERVICE_MARK_READ,
)
from .coordinator import Se7enxCoordinator

SERVICE_SCHEMA = vol.Schema(
    {
        vol.Required(ATTR_NOTICE_ID): vol.All(cv.string, vol.Match(NOTICE_ID_PATTERN)),
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
    }
)

REQUIRED_PERMISSION = {
    SERVICE_ACKNOWLEDGE: "notifications:ack",
    SERVICE_MARK_READ: "notifications:read",
}


def _coordinator_for(hass: HomeAssistant, call: ServiceCall) -> Se7enxCoordinator:
    loaded = {
        entry.entry_id: entry
        for entry in hass.config_entries.async_entries(DOMAIN)
        if entry.state is ConfigEntryState.LOADED and entry.entry_id in hass.data.get(DOMAIN, {})
    }
    wanted = call.data.get(ATTR_CONFIG_ENTRY_ID)
    if wanted:
        if wanted not in loaded:
            raise ServiceValidationError(translation_domain=DOMAIN, translation_key="entry_not_loaded")
        return hass.data[DOMAIN][wanted]
    if not loaded:
        raise ServiceValidationError(translation_domain=DOMAIN, translation_key="entry_not_loaded")
    if len(loaded) > 1:
        raise ServiceValidationError(translation_domain=DOMAIN, translation_key="entry_required")
    return hass.data[DOMAIN][next(iter(loaded))]


async def _async_notice_action(hass: HomeAssistant, call: ServiceCall) -> ServiceResponse:
    coordinator = _coordinator_for(hass, call)
    if not coordinator.entry.options.get(CONF_ALLOW_NOTICE_ACTIONS, False):
        raise ServiceValidationError(translation_domain=DOMAIN, translation_key="actions_disabled")
    permission = REQUIRED_PERMISSION[call.service]
    permissions = coordinator.data.permissions if coordinator.data else frozenset()
    if permission not in permissions:
        raise ServiceValidationError(
            translation_domain=DOMAIN,
            translation_key="role_not_allowed",
            translation_placeholders={"permission": permission},
        )
    notice_id: str = call.data[ATTR_NOTICE_ID]
    action = coordinator.client.async_acknowledge if call.service == SERVICE_ACKNOWLEDGE else coordinator.client.async_mark_read
    try:
        result: dict[str, Any] = await action(notice_id)
    except Se7enxNotFoundError as err:
        raise ServiceValidationError(translation_domain=DOMAIN, translation_key="notice_not_found") from err
    except Se7enxPermissionError as err:
        raise HomeAssistantError(
            translation_domain=DOMAIN, translation_key="server_refused", translation_placeholders={"code": err.code}
        ) from err
    except Se7enxAuthError as err:
        coordinator.entry.async_start_reauth(hass)
        raise HomeAssistantError(translation_domain=DOMAIN, translation_key="auth_failed") from err
    except (Se7enxConnectionError, Se7enxResponseError) as err:
        raise HomeAssistantError(translation_domain=DOMAIN, translation_key="cannot_connect") from err
    await coordinator.async_request_refresh()
    notice = result.get("notice") or {}
    return {"notice_id": notice.get("id", notice_id), "state": notice.get("state"), "already": bool(result.get("already"))}


@callback
def async_register_services(hass: HomeAssistant) -> None:
    """Register both services (idempotent)."""
    if hass.services.has_service(DOMAIN, SERVICE_ACKNOWLEDGE):
        return

    async def _handle(call: ServiceCall) -> ServiceResponse:
        return await _async_notice_action(hass, call)

    for service in (SERVICE_ACKNOWLEDGE, SERVICE_MARK_READ):
        hass.services.async_register(
            DOMAIN, service, _handle, schema=SERVICE_SCHEMA, supports_response=SupportsResponse.OPTIONAL
        )
