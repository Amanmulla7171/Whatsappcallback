from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from difflib import SequenceMatcher
from typing import Any

SLA_HOURS_BY_PRIORITY: dict[str, int] = {
    "URGENT": 2,
    "HIGH": 6,
    "MEDIUM": 24,
    "LOW": 48,
}

_SYNONYM_MAP: dict[str, str] = {
    "bill": "invoice",
    "bills": "invoice",
    "billing": "invoice",
    "gst": "invoice",
    "tax": "invoice",
    "inv": "invoice",
    "docket": "tracking",
    "awb": "tracking",
    "lr": "tracking",
    "track": "tracking",
    "courier": "tracking",
    "pod": "tracking",
    "delivery": "dispatch",
    "delivered": "dispatch",
    "dispatched": "dispatch",
    "shipment": "dispatch",
    "tut": "damage",
    "tuta": "damage",
    "toota": "damage",
    "broken": "damage",
    "damaged": "damage",
    "leak": "damage",
    "leaked": "damage",
    "nuksan": "damage",
    "kharab": "damage",
    "short": "shortage",
    "missing": "shortage",
    "less": "shortage",
    "kam": "shortage",
    "ochu": "shortage",
    "delay": "delayed",
    "late": "delayed",
    "ushir": "delayed",
    "credit": "refund",
    "ledger": "accounts",
    "rate": "accounts",
    "payment": "accounts",
    "pay": "accounts",
    "paid": "accounts",
    "how": "policy",
    "kaise": "policy",
    "kasa": "policy",
    "rules": "policy",
    "time": "timeline",
    "days": "timeline",
    "din": "timeline",
    "kab": "timeline",
}


def normalize_semantic_tokens(text: str) -> set[str]:
    raw_tokens = re.findall(r"[a-z0-9\u0900-\u097f\u0a80-\u0aff]{2,}", (text or "").lower())
    out: set[str] = set()
    for tok in raw_tokens:
        out.add(tok)
        if tok in _SYNONYM_MAP:
            out.add(_SYNONYM_MAP[tok])
        for prefix in _SYNONYM_MAP:
            if len(tok) >= 4 and len(prefix) >= 4 and tok.startswith(prefix):
                out.add(_SYNONYM_MAP[prefix])
    return out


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


def match_best_faq_scored(
    message_text: str,
    faqs: list[dict[str, Any]],
    language_code: str = "",
) -> tuple[dict[str, Any] | None, float]:
    """Multilingual keyword + synonym + fuzzy-ratio matcher returning (faq, score)."""
    low = (message_text or "").lower().strip()
    tokens = normalize_semantic_tokens(low)
    if not tokens:
        return (None, 0.0)
    best_faq = None
    best_score = 0.0
    for faq in faqs:
        score = 0.0
        for kw in faq.get("keywords") or []:
            kw_low = str(kw or "").strip().lower()
            if not kw_low:
                continue
            if kw_low in low:
                score += 4.5
            else:
                kw_toks = normalize_semantic_tokens(kw_low)
                if kw_toks and kw_toks.issubset(tokens):
                    score += 3.5
                elif kw_toks & tokens:
                    score += 2.0

        q_text = str(faq.get("question") or "").lower()
        q_tokens = normalize_semantic_tokens(q_text)
        score += len(tokens & q_tokens) * 2.0

        # Fuzzy sequence boost for minor spelling mistakes ("invocie", "dockt")
        if q_text:
            ratio = SequenceMatcher(None, low[:120], q_text[:120]).ratio()
            if ratio >= 0.52:
                score += ratio * 3.5

        if language_code and str(faq.get("language_code") or "").lower() == language_code.lower():
            score += 0.75

        if score > best_score:
            best_score = score
            best_faq = faq

    if best_score >= 4.0 and best_faq is not None:
        return (best_faq, round(best_score, 2))
    return (None, round(best_score, 2))


def match_best_faq(message_text: str, faqs: list[dict[str, Any]]) -> dict[str, Any] | None:
    faq, _ = match_best_faq_scored(message_text, faqs)
    return faq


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


def render_payment_paid_message(template_str: str, inv: dict[str, Any]) -> str:
    """Render PAID confirmation WhatsApp message with invoice & UTR placeholders."""
    amt_val = float(inv.get("paid_amount") or inv.get("total_amount") or inv.get("invoice_amount") or 0)
    replacements = {
        "{{enterprise_name}}": str(inv.get("enterprise_name") or "Vendor"),
        "{{rmf_code}}": str(inv.get("rmf_code") or "-"),
        "{{invoice_no}}": str(inv.get("invoice_no") or "-"),
        "{{amount}}": f"{amt_val:,.2f}",
        "{{utr_no}}": str(inv.get("collected_utr") or inv.get("utr_no") or "-"),
        "{{state}}": str(inv.get("state") or "-"),
        "{{city}}": str(inv.get("city") or "-"),
    }
    msg = template_str or "Namaste {{enterprise_name}} ji! Aapka payment ₹{{amount}} (Invoice {{invoice_no}}) PAID mark ho gaya hai. Dhanyavaad!"
    for token, value in replacements.items():
        msg = msg.replace(token, value)
    return msg


def extract_webhook_call_disposition(
    call_disposition: str | None = None,
    outcome: str | None = None,
    call_status: str | None = None,
    raw_payload: dict[str, Any] | None = None,
    gathered_context: dict[str, Any] | None = None,
) -> tuple[str | None, dict[str, Any]]:
    """Merge Dograh gathered_context and pick best disposition across top-level and nested payload."""
    raw = raw_payload if isinstance(raw_payload, dict) else {}
    raw_ctx = raw.get("gathered_context") if isinstance(raw.get("gathered_context"), dict) else {}
    req_ctx = gathered_context if isinstance(gathered_context, dict) else {}
    merged_ctx: dict[str, Any] = {**raw_ctx, **req_ctx}
    best_disp = (
        (call_disposition or "").strip()
        or (outcome or "").strip()
        or str(merged_ctx.get("call_disposition") or merged_ctx.get("outcome") or "").strip()
        or str(raw.get("call_disposition") or raw.get("outcome") or "").strip()
        or (call_status or "").strip()
        or None
    )
    return best_disp, merged_ctx


def render_payment_unpaid_reminder(inv: dict[str, Any], custom_template: str | None = None) -> str:
    """Render polite UNPAID / PTP-due WhatsApp payment reminder before Voice call escalation."""
    pending_val = float(inv.get("balance_due") or inv.get("pending_amount") or inv.get("total_amount") or 0)
    due_txt = str(inv.get("promise_to_pay_date") or inv.get("due_date") or inv.get("billing_date") or "-")
    if custom_template and custom_template.strip():
        msg = custom_template.strip()
    else:
        msg = (
            "Namaste {{enterprise_name}} ji! Aapka Invoice *{{invoice_no}}* ka *₹{{pending_amount}}* balance pending hai "
            "(Due/PTP: {{due_date}}). Kripya payment karke UTR number / screenshot share karein. Dhanyavaad!"
        )
    replacements = {
        "{{enterprise_name}}": str(inv.get("enterprise_name") or "Vendor"),
        "{{rmf_code}}": str(inv.get("rmf_code") or "-"),
        "{{invoice_no}}": str(inv.get("invoice_no") or "-"),
        "{{pending_amount}}": f"{pending_val:,.2f}",
        "{{due_date}}": due_txt,
    }
    for token, value in replacements.items():
        msg = msg.replace(token, value)
    return msg


def extract_webhook_call_disposition(
    call_disposition: str | None = None,
    outcome: str | None = None,
    call_status: str | None = None,
    raw_payload: dict[str, Any] | None = None,
    gathered_context: dict[str, Any] | None = None,
) -> tuple[str | None, dict[str, Any]]:
    """Merge Dograh gathered_context and pick best disposition across top-level and nested payload."""
    raw = raw_payload if isinstance(raw_payload, dict) else {}
    raw_ctx = raw.get("gathered_context") if isinstance(raw.get("gathered_context"), dict) else {}
    req_ctx = gathered_context if isinstance(gathered_context, dict) else {}
    merged_ctx: dict[str, Any] = {**raw_ctx, **req_ctx}
    best_disp = (
        (call_disposition or "").strip()
        or (outcome or "").strip()
        or str(merged_ctx.get("call_disposition") or merged_ctx.get("outcome") or "").strip()
        or str(raw.get("call_disposition") or raw.get("outcome") or "").strip()
        or (call_status or "").strip()
        or None
    )
    return best_disp, merged_ctx
