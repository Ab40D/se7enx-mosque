"""Sensors: prayer schedule, iqama, notices and (read-only) building data."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EntityCategory, UnitOfEnergy, UnitOfPower, UnitOfTemperature
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.typing import StateType
from homeassistant.util import dt as dt_util

from .const import (
    DOMAIN,
    IQAMA_PRAYERS,
    MAX_NOTICES_IN_ATTRIBUTES,
    MQTT_STATES,
    NEXT_PRAYER_OPTIONS,
    PRAYERS,
    ZONE_NAMES,
)
from .coordinator import Se7enxCoordinator, Se7enxData
from .entity import Se7enxEntity


def _ts(value: Any) -> datetime | None:
    return dt_util.parse_datetime(value) if isinstance(value, str) and value else None


def _notice_summary(notice: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": notice.get("id"),
        "kind": notice.get("kind"),
        "prayer": notice.get("prayer") or None,
        "title": notice.get("title") or None,
        "state": notice.get("state"),
        "due": notice.get("dueAt"),
        "expires": notice.get("expiresAt"),
    }


@dataclass(frozen=True, kw_only=True)
class Se7enxSensorDescription(SensorEntityDescription):
    """Sensor description with value/attribute extractors."""

    value_fn: Callable[[Se7enxData], StateType | datetime]
    attrs_fn: Callable[[Se7enxData], dict[str, Any] | None] | None = None
    building: bool = False


def _next_key(data: Se7enxData) -> str | None:
    nxt = data.overview.get("next") or {}
    if not nxt.get("key"):
        return None
    return "jumua" if nxt.get("jumua") else nxt["key"]


def _prayer_time(key: str) -> Callable[[Se7enxData], datetime | None]:
    def fn(data: Se7enxData) -> datetime | None:
        row = data.prayer(key)
        return _ts(row.get("iso")) if row else None

    return fn


def _prayer_attrs(key: str) -> Callable[[Se7enxData], dict[str, Any] | None]:
    def fn(data: Se7enxData) -> dict[str, Any] | None:
        row = data.prayer(key)
        if not row:
            return None
        return {"local_time": row.get("time"), "status": row.get("status"), "jumua": bool(row.get("jumua"))}

    return fn


def _iqama_time(key: str) -> Callable[[Se7enxData], datetime | None]:
    def fn(data: Se7enxData) -> datetime | None:
        row = data.prayer(key)
        iqama = (row or {}).get("iqama") or {}
        return _ts(iqama.get("iso"))

    return fn


def _iqama_attrs(key: str) -> Callable[[Se7enxData], dict[str, Any] | None]:
    def fn(data: Se7enxData) -> dict[str, Any] | None:
        iqama = ((data.prayer(key) or {}).get("iqama")) or {}
        if not iqama:
            return None
        return {"local_time": iqama.get("time"), "source": iqama.get("source"), "minutes_after_adhan": iqama.get("offsetMinutes")}

    return fn


def _hijri(data: Se7enxData) -> str | None:
    h = data.overview.get("hijri") or {}
    try:
        return f"{int(h['year']):04d}-{int(h['month']):02d}-{int(h['day']):02d}"
    except (KeyError, TypeError, ValueError):
        return None


def _energy(field: str) -> Callable[[Se7enxData], float | None]:
    def fn(data: Se7enxData) -> float | None:
        energy = (data.building or {}).get("energy") or {}
        value = energy.get(field)
        return float(value) if isinstance(value, (int, float)) else None

    return fn


def _mqtt_state(data: Se7enxData) -> str | None:
    system = data.overview.get("system") or {}
    state = system.get("mqtt_state")
    if state in MQTT_STATES:
        return state
    # Servers before 1.2.0-rc.2 only report the connection flag.
    if system.get("mqtt_connected") is None:
        return None
    return "connected" if system.get("mqtt_connected") else "disconnected"


def _alarm(alarm: dict[str, Any]) -> dict[str, Any]:
    # Who started an override is account data; it stays on the server.
    return {k: alarm.get(k) for k in ("code", "severity", "zone", "point", "until") if alarm.get(k) is not None}


def _alarms(data: Se7enxData) -> list[dict[str, Any]]:
    return [a for a in (data.building or {}).get("alarms") or [] if isinstance(a, dict)]


def _building_attrs(data: Se7enxData) -> dict[str, Any] | None:
    if not data.building:
        return None
    return {"data_source": data.building.get("mode"), "simulated": bool(data.building.get("simulated"))}


SENSORS: tuple[Se7enxSensorDescription, ...] = (
    Se7enxSensorDescription(
        key="next_prayer",
        translation_key="next_prayer",
        device_class=SensorDeviceClass.ENUM,
        options=NEXT_PRAYER_OPTIONS,
        value_fn=_next_key,
        attrs_fn=lambda d: {
            "adhan": (d.overview.get("next") or {}).get("iso"),
            "iqama": ((d.overview.get("next") or {}).get("iqama") or {}).get("iso"),
            "local_time": (d.overview.get("next") or {}).get("time"),
        },
    ),
    Se7enxSensorDescription(
        key="next_adhan",
        translation_key="next_adhan",
        device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=lambda d: _ts((d.overview.get("next") or {}).get("iso")),
    ),
    Se7enxSensorDescription(
        key="next_iqama",
        translation_key="next_iqama",
        device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=lambda d: _ts(((d.overview.get("next") or {}).get("iqama") or {}).get("iso")),
    ),
    *(
        Se7enxSensorDescription(
            key=f"prayer_{key}",
            translation_key=f"prayer_{key}",
            device_class=SensorDeviceClass.TIMESTAMP,
            value_fn=_prayer_time(key),
            attrs_fn=_prayer_attrs(key),
        )
        for key in PRAYERS
    ),
    *(
        Se7enxSensorDescription(
            key=f"iqama_{key}",
            translation_key=f"iqama_{key}",
            device_class=SensorDeviceClass.TIMESTAMP,
            value_fn=_iqama_time(key),
            attrs_fn=_iqama_attrs(key),
        )
        for key in IQAMA_PRAYERS
    ),
    Se7enxSensorDescription(
        # "disabled" when MQTT is switched off on the server (SE7ENX_MQTT=off):
        # a configuration choice, never reported as a lost connection.
        key="mqtt_state",
        translation_key="mqtt_state",
        device_class=SensorDeviceClass.ENUM,
        entity_category=EntityCategory.DIAGNOSTIC,
        options=list(MQTT_STATES),
        value_fn=_mqtt_state,
    ),
    Se7enxSensorDescription(
        key="hijri_date",
        translation_key="hijri_date",
        value_fn=_hijri,
        attrs_fn=lambda d: dict(d.overview.get("hijri") or {}) or None,
    ),
    Se7enxSensorDescription(
        key="notices_open",
        translation_key="notices_open",
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=lambda d: len(d.open_notices()),
        attrs_fn=lambda d: {
            "notices": [_notice_summary(n) for n in d.open_notices()[:MAX_NOTICES_IN_ATTRIBUTES]],
            "role": (d.overview.get("me") or {}).get("role"),
        },
    ),
    Se7enxSensorDescription(
        key="notices_missed",
        translation_key="notices_missed",
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=lambda d: len(d.missed_notices()),
    ),
    Se7enxSensorDescription(
        key="building_power",
        translation_key="building_power",
        device_class=SensorDeviceClass.POWER,
        state_class=SensorStateClass.MEASUREMENT,
        native_unit_of_measurement=UnitOfPower.KILO_WATT,
        suggested_display_precision=1,
        value_fn=_energy("powerKw"),
        attrs_fn=_building_attrs,
        building=True,
    ),
    Se7enxSensorDescription(
        key="building_energy_today",
        translation_key="building_energy_today",
        device_class=SensorDeviceClass.ENERGY,
        state_class=SensorStateClass.TOTAL_INCREASING,
        native_unit_of_measurement=UnitOfEnergy.KILO_WATT_HOUR,
        suggested_display_precision=1,
        value_fn=_energy("todayKwh"),
        attrs_fn=_building_attrs,
        building=True,
    ),
    Se7enxSensorDescription(
        key="building_alarms",
        translation_key="building_alarms",
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=lambda d: sum(1 for a in _alarms(d) if a.get("severity") != "info") if d.building else None,
        attrs_fn=lambda d: {"alarms": [_alarm(a) for a in _alarms(d)][:10], **(_building_attrs(d) or {})} if d.building else None,
        building=True,
    ),
)


class Se7enxSensor(Se7enxEntity, SensorEntity):
    """Value read from the coordinator snapshot."""

    entity_description: Se7enxSensorDescription

    def __init__(self, coordinator: Se7enxCoordinator, description: Se7enxSensorDescription) -> None:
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
    def native_value(self) -> StateType | datetime:
        """Current value."""
        return self.entity_description.value_fn(self.coordinator.data)

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """Extra attributes."""
        fn = self.entity_description.attrs_fn
        return fn(self.coordinator.data) if fn else None


class Se7enxZoneTemperature(Se7enxEntity, SensorEntity):
    """Temperature of one HVAC zone (read-only)."""

    _attr_translation_key = "zone_temperature"
    _attr_device_class = SensorDeviceClass.TEMPERATURE
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_native_unit_of_measurement = UnitOfTemperature.CELSIUS
    _attr_suggested_display_precision = 1

    def __init__(self, coordinator: Se7enxCoordinator, zone_id: str) -> None:
        """One entity per HVAC zone reported by the server."""
        super().__init__(coordinator, f"zone_{zone_id}_temperature")
        self._zone_id = zone_id
        if zone_id in ZONE_NAMES:
            # Standard zones have translated names.
            self._attr_translation_key = f"zone_{zone_id}_temperature"
        else:
            self._attr_translation_placeholders = {"zone": zone_id}

    def _zone(self) -> dict[str, Any] | None:
        building = self.coordinator.data.building if self.coordinator.data else None
        for zone in (building or {}).get("zones") or []:
            if zone.get("id") == self._zone_id:
                return zone
        return None

    @property
    def available(self) -> bool:
        """Unavailable when the zone or its HVAC data is missing."""
        zone = self._zone()
        return super().available and zone is not None and bool(zone.get("hvac"))

    @property
    def native_value(self) -> float | None:
        """Measured temperature."""
        hvac = (self._zone() or {}).get("hvac") or {}
        value = hvac.get("temperature")
        return float(value) if isinstance(value, (int, float)) else None

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """Setpoint, mode and data source."""
        zone = self._zone() or {}
        hvac = zone.get("hvac") or {}
        building = self.coordinator.data.building if self.coordinator.data else {}
        return {
            "setpoint": hvac.get("setpoint"),
            "hvac_mode": hvac.get("mode"),
            "season": hvac.get("season"),
            "power_kw": hvac.get("powerKw"),
            "occupied": zone.get("occupied"),
            "data_source": (building or {}).get("mode"),
            "simulated": bool((building or {}).get("simulated")),
        }


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    """Create the sensors this token may read."""
    coordinator: Se7enxCoordinator = hass.data[DOMAIN][entry.entry_id]
    entities: list[SensorEntity] = [
        Se7enxSensor(coordinator, d) for d in SENSORS if not d.building or coordinator.building_enabled
    ]
    building = coordinator.data.building if coordinator.data else None
    if coordinator.building_enabled and building:
        for zone in building.get("zones") or []:
            if zone.get("hvac") and zone.get("id"):
                entities.append(Se7enxZoneTemperature(coordinator, str(zone["id"])))
    async_add_entities(entities)
