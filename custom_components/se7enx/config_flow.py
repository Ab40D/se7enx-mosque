"""Config flow: server URL + SE7ENX account API token; re-authentication; options."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigEntry, ConfigFlow, OptionsFlow
from homeassistant.core import HomeAssistant, callback
from homeassistant.data_entry_flow import FlowResult
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import (
    BooleanSelector,
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)

from .api import (
    Se7enxAuthError,
    Se7enxClient,
    Se7enxConnectionError,
    Se7enxPermissionError,
    Se7enxResponseError,
    normalize_url,
)
from .const import (
    CONF_ALLOW_NOTICE_ACTIONS,
    CONF_SCAN_INTERVAL,
    CONF_TOKEN,
    CONF_URL,
    CONF_VERIFY_SSL,
    DEFAULT_SCAN_INTERVAL,
    DOMAIN,
    LOGGER,
    MAX_SCAN_INTERVAL,
    MIN_SCAN_INTERVAL,
)

TOKEN_SELECTOR = TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD))
# Example addresses shown under the URL field. Home Assistant does not allow URLs
# inside translation strings, so they are passed as description placeholders.
URL_EXAMPLES = {"local_example": "http://se7enx.local:3000", "https_example": "https://se7enx.example.org"}


async def _async_validate(hass: HomeAssistant, url: str, token: str, verify_ssl: bool) -> tuple[dict[str, Any], dict[str, str]]:
    """Return (instance, errors). Never logs the token."""
    errors: dict[str, str] = {}
    try:
        normalized = normalize_url(url)
    except ValueError:
        return {}, {CONF_URL: "invalid_url"}
    token = (token or "").strip()
    if not token.startswith("sx_"):
        return {}, {CONF_TOKEN: "invalid_token_format"}
    client = Se7enxClient(async_get_clientsession(hass, verify_ssl=verify_ssl), normalized, token)
    try:
        try:
            instance = await client.async_get_instance()
        except Se7enxPermissionError as err:
            # Every role may read /api/instance: a 403 here means the route is
            # unknown to this server (fail-closed router) — an SE7ENX older
            # than 1.1 or a wrong base path.
            raise Se7enxResponseError("no /api/instance") from err
        overview = await client.async_get_overview()
    except Se7enxAuthError:
        errors["base"] = "invalid_auth"
    except Se7enxPermissionError:
        errors["base"] = "insufficient_permissions"
    except Se7enxConnectionError:
        errors["base"] = "cannot_connect"
    except Se7enxResponseError:
        errors["base"] = "not_se7enx"
    except Exception:  # noqa: BLE001 - shown as "unknown" in the UI
        LOGGER.exception("Unexpected error while validating the SE7ENX server")
        errors["base"] = "unknown"
    else:
        instance = {**instance, "url": normalized, "account": overview.get("me") or {}}
        return instance, {}
    return {}, errors


class Se7enxConfigFlow(ConfigFlow, domain=DOMAIN):
    """Add an SE7ENX server."""

    VERSION = 1

    def __init__(self) -> None:
        """Initialise."""
        self._reauth_entry: ConfigEntry | None = None

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> FlowResult:
        """Ask for the server address and an API token."""
        errors: dict[str, str] = {}
        if user_input is not None:
            instance, errors = await _async_validate(
                self.hass, user_input[CONF_URL], user_input[CONF_TOKEN], user_input.get(CONF_VERIFY_SSL, True)
            )
            if not errors:
                await self.async_set_unique_id(instance["id"])
                # Same installation added again (e.g. new IP): update the address.
                self._abort_if_unique_id_configured(
                    updates={CONF_URL: instance["url"], CONF_VERIFY_SSL: user_input.get(CONF_VERIFY_SSL, True)}
                )
                account = instance.get("account") or {}
                return self.async_create_entry(
                    title=str(instance.get("name") or "SE7ENX"),
                    data={
                        CONF_URL: instance["url"],
                        CONF_TOKEN: user_input[CONF_TOKEN].strip(),
                        CONF_VERIFY_SSL: user_input.get(CONF_VERIFY_SSL, True),
                    },
                    description_placeholders={"role": str(account.get("role") or "")},
                )
        defaults = user_input or {}
        schema = vol.Schema(
            {
                vol.Required(CONF_URL, default=defaults.get(CONF_URL, "")): TextSelector(
                    TextSelectorConfig(type=TextSelectorType.TEXT)
                ),
                vol.Required(CONF_TOKEN): TOKEN_SELECTOR,
                vol.Required(CONF_VERIFY_SSL, default=defaults.get(CONF_VERIFY_SSL, True)): BooleanSelector(),
            }
        )
        return self.async_show_form(
            step_id="user", data_schema=schema, errors=errors, description_placeholders=URL_EXAMPLES
        )

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> FlowResult:
        """The stored token was rejected (revoked, account disabled...)."""
        self._reauth_entry = self.hass.config_entries.async_get_entry(self.context["entry_id"])
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(self, user_input: dict[str, Any] | None = None) -> FlowResult:
        """Ask for a new token for the same server."""
        entry = self._reauth_entry
        assert entry is not None
        errors: dict[str, str] = {}
        if user_input is not None:
            instance, errors = await _async_validate(
                self.hass, entry.data[CONF_URL], user_input[CONF_TOKEN], entry.data.get(CONF_VERIFY_SSL, True)
            )
            if not errors:
                if entry.unique_id and instance["id"] != entry.unique_id:
                    return self.async_abort(reason="wrong_server")
                return self.async_update_reload_and_abort(
                    entry,
                    data={**entry.data, CONF_TOKEN: user_input[CONF_TOKEN].strip()},
                    reason="reauth_successful",
                )
        return self.async_show_form(
            step_id="reauth_confirm",
            data_schema=vol.Schema({vol.Required(CONF_TOKEN): TOKEN_SELECTOR}),
            errors=errors,
            description_placeholders={"name": entry.title},
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        """Options: polling interval and notice actions."""
        return Se7enxOptionsFlow(config_entry)


class Se7enxOptionsFlow(OptionsFlow):
    """Polling interval and the explicit opt-in for notice actions."""

    def __init__(self, config_entry: ConfigEntry) -> None:
        """Keep the entry id (newer HA versions also expose self.config_entry)."""
        self._entry_id = config_entry.entry_id

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> FlowResult:
        """Show / save the options."""
        if user_input is not None:
            return self.async_create_entry(
                title="",
                data={
                    CONF_SCAN_INTERVAL: int(user_input[CONF_SCAN_INTERVAL]),
                    CONF_ALLOW_NOTICE_ACTIONS: bool(user_input[CONF_ALLOW_NOTICE_ACTIONS]),
                },
            )
        entry = self.hass.config_entries.async_get_entry(self._entry_id)
        options = entry.options if entry else {}
        schema = vol.Schema(
            {
                vol.Required(CONF_SCAN_INTERVAL, default=options.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL)): NumberSelector(
                    NumberSelectorConfig(
                        min=MIN_SCAN_INTERVAL, max=MAX_SCAN_INTERVAL, step=5, mode=NumberSelectorMode.BOX, unit_of_measurement="s"
                    )
                ),
                vol.Required(CONF_ALLOW_NOTICE_ACTIONS, default=options.get(CONF_ALLOW_NOTICE_ACTIONS, False)): BooleanSelector(),
            }
        )
        return self.async_show_form(step_id="init", data_schema=schema)
