from __future__ import annotations

import re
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


def match_best_faq(message_text: str, faqs: list[dict[str, Any]]) -> dict[str, Any] | None:
    low = (message_text or "").lower().strip()
    tokens = {t for t in re.findall(r"[a-z0-9\u0900-\u097f\u0a80-\u0aff]{2,}", low)}
    if not tokens:
        return None
    best_faq = None
    best_score = 0
    for faq in faqs:
        score = 0
        for kw in faq.get("keywords") or []:
            kw_low = str(kw or "").strip().lower()
            if kw_low and kw_low in low:
                score += 4
        q_tokens = {
            t
            for t in re.findall(
                r"[a-z0-9\u0900-\u097f\u0a80-\u0aff]{3,}",
                str(faq.get("question") or "").lower(),
            )
        }
        score += len(tokens & q_tokens) * 2
        if score > best_score:
            best_score = score
            best_faq = faq
    return best_faq if best_score >= 4 else None


_GREETING_ONLY_TOKENS = {
    "hi",
    "hii",
    "hiii",
    "hello",
    "helo",
    "hey",
    "namaste",
    "namaskar",
    "good",
    "morning",
    "afternoon",
    "evening",
    "sir",
    "madam",
    "maam",
    "team",
    "thanks",
    "thank",
    "you",
    "thx",
    "ok",
    "okay",
    "k",
    "kk",
    "menu",
    "help",
    "start",
    "info",
    "नमस्ते",
    "नमस्कार",
    "धन्यवाद",
    "शुभ",
    "प्रभात",
    "નમસ્તે",
    "આભાર",
}

_NON_GREETING_KEYWORDS = {
    "order",
    "dispatch",
    "status",
    "track",
    "tracking",
    "docket",
    "courier",
    "invoice",
    "bill",
    "damage",
    "damaged",
    "broken",
    "short",
    "missing",
    "wrong",
    "delay",
    "late",
    "issue",
    "problem",
    "complain",
    "complaint",
    "not",
    "nahi",
    "nathi",
    "naahi",
    "helpdesk",
    "support",
    "agent",
    "human",
    "payment",
    "paid",
    "refund",
    "1",
    "2",
    "stop",
}


def is_small_talk_greeting(message_text: str) -> bool:
    """Return True only for short greetings/thanks/menu prompts with no issue or order lookup intent."""
    cleaned = re.sub(r"[^\w\s\u0900-\u097f\u0a80-\u0aff]", " ", (message_text or "").lower()).strip()
    if not cleaned:
        return False
    words = [w for w in cleaned.split() if w]
    if not words or len(words) > 6:
        return False
    word_set = set(words)
    if word_set & _NON_GREETING_KEYWORDS:
        return False
    return all(w in _GREETING_ONLY_TOKENS for w in words)


def compute_available_call_slots(max_concurrent: int, active_count: int) -> int:
    """Compute remaining concurrent Dograh call slots bounded cleanly at zero."""
    safe_max = max(1, int(max_concurrent or 1))
    safe_active = max(0, int(active_count or 0))
    return max(0, safe_max - safe_active)
