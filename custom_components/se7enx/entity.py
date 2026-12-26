"""Base entity for SE7ENX."""

from __future__ import annotations

from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN
from .coordinator import Se7enxCoordinator


class Se7enxEntity(CoordinatorEntity[Se7enxCoordinator]):
    """Entity bound to one SE7ENX installation (one device per server)."""

    _attr_has_entity_name = True

    def __init__(self, coordinator: Se7enxCoordinator, key: str) -> None:
        """Unique id = installation id + entity key (stable across host changes)."""
        super().__init__(coordinator)
        inst = coordinator.instance
        edition = str(inst.get("edition") or "core")
        self._attr_unique_id = f"{coordinator.instance_id}_{key}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, coordinator.instance_id)},
            name=str(inst.get("name") or "SE7ENX"),
            manufacturer="SE7ENX",
            model=f"SE7ENX {edition.capitalize()} Edition",
            sw_version=str(inst.get("version") or ""),
            configuration_url=coordinator.client.url,
        )
