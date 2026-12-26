"""Constants for the SE7ENX integration."""

from __future__ import annotations

import logging
import re
from typing import Final

DOMAIN: Final = "se7enx"
LOGGER = logging.getLogger(__package__)

CONF_URL: Final = "url"
CONF_TOKEN: Final = "token"
CONF_VERIFY_SSL: Final = "verify_ssl"
CONF_SCAN_INTERVAL: Final = "scan_interval"
CONF_ALLOW_NOTICE_ACTIONS: Final = "allow_notice_actions"

DEFAULT_SCAN_INTERVAL: Final = 30
MIN_SCAN_INTERVAL: Final = 10
MAX_SCAN_INTERVAL: Final = 300
REQUEST_TIMEOUT: Final = 10

PRAYERS: Final = ("fajr", "sunrise", "dhuhr", "asr", "maghrib", "isha")
IQAMA_PRAYERS: Final = ("fajr", "dhuhr", "asr", "maghrib", "isha")
NEXT_PRAYER_OPTIONS: Final = ["fajr", "dhuhr", "jumua", "asr", "maghrib", "isha"]
# Server MQTT state (overview "system.mqtt_state").
MQTT_STATES: Final = ("connected", "disconnected", "disabled")

# Same formats as the SE7ENX server (prayer notice ids).
NOTICE_ID_PATTERN: Final = (
    r"^(pn-\d{4}-\d{2}-\d{2}-(fajr|dhuhr|jumua|asr|maghrib|isha)-(adhan|iqama)"
    r"|mn-[a-f0-9]{20})$"
)
NOTICE_ID_RE: Final = re.compile(NOTICE_ID_PATTERN)

SERVICE_ACKNOWLEDGE: Final = "acknowledge_notice"
SERVICE_MARK_READ: Final = "mark_notice_read"
ATTR_NOTICE_ID: Final = "notice_id"
ATTR_CONFIG_ENTRY_ID: Final = "config_entry_id"

# Zone ids of the default SE7ENX building model.
ZONE_NAMES: Final = {
    "hall": "Prayer hall",
    "women": "Women's hall",
    "ablution": "Ablution area",
    "courtyard": "Courtyard",
    "minaret": "Minaret",
}

MAX_NOTICES_IN_ATTRIBUTES: Final = 10
