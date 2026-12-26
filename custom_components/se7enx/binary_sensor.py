"""Binary sensors: notices awaiting acknowledgement, Ramadan, Jumu'ah, server state."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
    BinarySensorEntityDescription,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN
from .coordinator import Se7enxCoordinator, Se7enxData
from .entity import Se7enxEntity


@dataclass(frozen=True, kw_only=True)
class Se7enxBinaryDescription(BinarySensorEntityDescription):
    """Binary sensor description with an extractor."""

    is_on_fn: Callable[[Se7enxData], bool | None]
    building: bool = False


def _system(field: str) -> Callable[[Se7enxData], bool | None]:
    def fn(data: Se7enxData) -> bool | None:
        value = (data.overview.get("system") or {}).get(field)
        return bool(value) if value is not None else None

    return fn


BINARY_SENSORS: tuple[Se7enxBinaryDescription, ...] = (
    Se7enxBinaryDescription(
        key="notice_awaiting",
        translation_key="notice_awaiting",
        is_on_fn=lambda d: len(d.open_notices()) > 0,
    ),
    Se7enxBinaryDescription(
        key="jumua_today",
        translation_key="jumua_today",
        is_on_fn=lambda d: any(row.get("jumua") for row in d.overview.get("prayers") or []),
    ),
    Se7enxBinaryDescription(
        key="ramadan",
        translation_key="ramadan",
        is_on_fn=lambda d: bool(d.overview.get("ramadan")),
    ),
    Se7enxBinaryDescription(
        key="simulation_mode",
        translation_key="simulation_mode",
        entity_category=EntityCategory.DIAGNOSTIC,
        is_on_fn=_system("dry_run"),
    ),
    Se7enxBinaryDescription(
        key="mqtt_connected",
        translation_key="mqtt_connected",
        device_class=BinarySensorDeviceClass.CONNECTIVITY,
        entity_category=EntityCategory.DIAGNOSTIC,
        # MQTT switched off on the server: no connection state to report
        # (the "MQTT state" diagnostic sensor reads "Disabled").
        is_on_fn=lambda d: None
        if (d.overview.get("system") or {}).get("mqtt_state") == "disabled"
        else _system("mqtt_connected")(d),
    ),
    Se7enxBinaryDescription(
        key="prayer_time_fallback",
        translation_key="prayer_time_fallback",
        device_class=BinarySensorDeviceClass.PROBLEM,
        entity_category=EntityCategory.DIAGNOSTIC,
        is_on_fn=_system("fallback_active"),
    ),
    Se7enxBinaryDescription(
        key="building_alarm",
        translation_key="building_alarm",
        device_class=BinarySensorDeviceClass.PROBLEM,
        is_on_fn=lambda d: any(a.get("severity") != "info" for a in (d.building or {}).get("alarms") or []) if d.building else None,
        building=True,
    ),
)


class Se7enxBinarySensor(Se7enxEntity, BinarySensorEntity):
    """On/off value from the coordinator snapshot."""

    entity_description: Se7enxBinaryDescription

    def __init__(self, coordinator: Se7enxCoordinator, description: Se7enxBinaryDescription) -> None:
        """Bind a description."""
        super().__init__(coordinator, description.key)
        self.entity_description = description

    @property
    def available(self) -> bool:
        """Building sensors need building data in the last snapshot."""
        if not super().available:
            return False
        if self.entity_description.building:
            return self.coordinator.data is not None and self.coordinator.data.building is not None
        return True

    @property
    def is_on(self) -> bool | None:
        """Current state."""
        return self.entity_description.is_on_fn(self.coordinator.data)


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    """Create the binary sensors."""
    coordinator: Se7enxCoordinator = hass.data[DOMAIN][entry.entry_id]
    async_add_entities(
        Se7enxBinarySensor(coordinator, d) for d in BINARY_SENSORS if not d.building or coordinator.building_enabled
    )
