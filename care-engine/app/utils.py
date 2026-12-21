from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

SLA_HOURS_BY_PRIORITY: dict[str, int] = {
    "URGENT": 2,
    "HIGH": 6,
    "MEDIUM": 24,
    "LOW": 48,
}


def compute_sla_due(priority: str, now_utc: datetime | None = None) -> datetime:
    base = now_utc or datetime.now(timezone.utc)
    hours = SLA_HOURS_BY_PRIORITY.get(priority.upper(), 24)
    return base + timedelta(hours=hours)


def care_window_status(last_inbound_wa_at: Any) -> tuple[bool, str | None, float]:
    if not last_inbound_wa_at:
        return (False, None, 0.0)
    if isinstance(last_inbound_wa_at, str):
        try:
            dt = datetime.fromisoformat(last_inbound_wa_at.replace("Z", "+00:00"))
        except ValueError:
            return (False, None, 0.0)
    else:
        dt = last_inbound_wa_at
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    expires = dt + timedelta(hours=24)
    remaining_hrs = (expires - datetime.now(timezone.utc)).total_seconds() / 3600.0
    return (remaining_hrs > 0, expires.isoformat(), round(max(0.0, remaining_hrs), 1))
