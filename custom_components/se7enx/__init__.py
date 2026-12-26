"""SE7ENX — native Home Assistant integration.

Reads prayer times, iqama, notices and (read-only) building monitoring from
an SE7ENX server with an account API token. The only state changes it can
make are acknowledging / marking-read notices addressed to the token's role,
and only after the Home Assistant administrator enables them in the
integration options. No audio playback, KNX, MQTT or BMS write is exposed.
"""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.typing import ConfigType

from .api import (
    Se7enxAuthError,
    Se7enxClient,
    Se7enxConnectionError,
    Se7enxPermissionError,
    Se7enxResponseError,
)
from .const import CONF_TOKEN, CONF_URL, CONF_VERIFY_SSL, DOMAIN, LOGGER
from .coordinator import Se7enxCoordinator
from .services import async_register_services

PLATFORMS: list[Platform] = [Platform.SENSOR, Platform.BINARY_SENSOR]

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register the (permission-gated) notice services once."""
    async_register_services(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Connect to one SE7ENX server."""
    session = async_get_clientsession(hass, verify_ssl=entry.data.get(CONF_VERIFY_SSL, True))
    client = Se7enxClient(session, entry.data[CONF_URL], entry.data[CONF_TOKEN])
    try:
        instance = await client.async_get_instance()
    except Se7enxAuthError as err:
        raise ConfigEntryAuthFailed("SE7ENX rejected the API token") from err
    except Se7enxPermissionError as err:
        raise ConfigEntryNotReady(f"SE7ENX refused access ({err.code})") from err
    except (Se7enxConnectionError, Se7enxResponseError) as err:
        raise ConfigEntryNotReady(f"SE7ENX is not reachable: {err}") from err

    if entry.unique_id and instance["id"] != entry.unique_id:
        # Another SE7ENX installation now answers at this address with a
        # token that works there: never mix the two servers' entities.
        LOGGER.error("A different SE7ENX installation answers at the configured address; reconfigure the integration")
        raise ConfigEntryNotReady("different SE7ENX installation at this address")

    coordinator = Se7enxCoordinator(hass, entry, client, instance)
    await coordinator.async_config_entry_first_refresh()

    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator
    entry.async_on_unload(entry.add_update_listener(_async_options_updated))
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def _async_options_updated(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Apply new options (poll interval, notice actions)."""
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Disconnect."""
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        hass.data.get(DOMAIN, {}).pop(entry.entry_id, None)
    return unloaded
