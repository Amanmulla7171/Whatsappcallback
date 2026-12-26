from __future__ import annotations

import logging
import random
from datetime import datetime, timezone
from typing import Any

import httpx

logger = logging.getLogger("cb_care.calling")

LANGUAGE_LABELS: dict[str, str] = {
    "en": "English",
    "hi": "Hindi",
    "mr": "Marathi",
    "gu": "Gujarati",
    "ta": "Tamil",
    "te": "Telugu",
    "kn": "Kannada",
    "bn": "Bengali",
}


def resolve_voice_language(
    state_name: str | None,
    state_rules_map: dict[str, str] | None = None,
    fallback_code: str = "en",
) -> tuple[str, str]:
    """Resolves (language_code, language_label) using cb_state_rules or Indian state defaults."""
    norm = (state_name or "").strip().lower()
    code = ""
    if state_rules_map and norm and norm in state_rules_map:
        code = state_rules_map[norm]
    elif "maharashtra" in norm:
        code = "mr"
    elif "gujarat" in norm:
        code = "gu"
    elif any(s in norm for s in ("rajasthan", "madhya pradesh", "uttar pradesh", "bihar", "delhi", "haryana")):
        code = "hi"
    elif state_rules_map and "other" in state_rules_map:
        code = state_rules_map["other"]
    else:
        code = fallback_code or "en"

    clean_code = (code or "en").strip().lower()[:10]
    label = LANGUAGE_LABELS.get(clean_code, clean_code.title())
    return clean_code, label


def format_e164_phone(raw_phone: str | None, default_cc: str = "91") -> str:
    """Normalizes vendor phone numbers into E.164 format (+91XXXXXXXXXX) required by Dograh."""
    digits = "".join(ch for ch in str(raw_phone or "") if ch.isdigit())
    if not digits:
        return ""
    if len(digits) == 10:
        digits = f"{default_cc}{digits}"
    elif digits.startswith("0") and len(digits) == 11:
        digits = f"{default_cc}{digits[1:]}"
    return f"+{digits}"


def build_dograh_trigger_url(
    base_url: str,
    trigger_uuid: str,
    workflow_id: int,
    endpoint_mode: str,
) -> str:
    """Builds the Dograh Draft (/test/) or Published production trigger endpoint."""
    clean_base = (base_url or "").strip().rstrip("/")
    if not clean_base:
        return ""
    mode = (endpoint_mode or "test").strip().lower()
    raw_uuid = (trigger_uuid or "").strip()
    if raw_uuid.lower().startswith("workflow:"):
        wf_ref = raw_uuid.split(":", 1)[1].strip()
        if mode == "production":
            return f"{clean_base}/api/v1/public/agent/workflow/{wf_ref}"
        return f"{clean_base}/api/v1/public/agent/test/workflow/{wf_ref}"
    if raw_uuid:
        if mode == "production":
            return f"{clean_base}/api/v1/public/agent/{raw_uuid}"
        return f"{clean_base}/api/v1/public/agent/test/{raw_uuid}"
    if mode == "production":
        return f"{clean_base}/api/v1/public/agent/workflow/{workflow_id}"
    return f"{clean_base}/api/v1/public/agent/test/workflow/{workflow_id}"


def build_dograh_run_url(base_url: str, workflow_id: int, run_id: int | str) -> str:
    clean_base = (base_url or "").strip().rstrip("/")
    if not clean_base:
        return ""
    return f"{clean_base}/api/v1/workflow/{int(workflow_id)}/runs/{run_id}"


def map_http_error_hint(status_code: int, detail_text: str) -> str:
    hints = {
        400: "Telephony config incomplete or carrier KYC error (e.g. Exotel KYC 403).",
        401: "Invalid Dograh X-API-Key.",
        403: "Dograh API key organization mismatch.",
        404: "Dograh agent trigger/workflow not found or not published yet.",
        409: "Dograh workflow has no execution owner.",
        429: "Dograh concurrent call limit reached.",
        502: "Uncertain outbound call initiation on Dograh telephony carrier.",
    }
    prefix = hints.get(status_code, f"Dograh HTTP {status_code}")
    return f"{prefix} {detail_text[:240]}".strip()


async def initiate_dograh_call(
    *,
    base_url: str,
    trigger_uuid: str,
    workflow_id: int,
    endpoint_mode: str,
    api_key: str,
    phone_number: str,
    customer_name: str,
    call_topic: str,
    language_label: str,
    session_id: str,
    company_name: str = "",
    order_id: str = "",
    callback_mode: str = "",
    previous_call_history: str = "",
    extra_context: dict[str, Any] | None = None,
    telephony_configuration_id: int | None = None,
    from_phone_number_id: int | None = None,
) -> dict[str, Any]:
    """Initiates an outbound Dograh call or simulates one cleanly when in simulator mode."""
    e164 = format_e164_phone(phone_number)
    if not e164:
        return {"ok": False, "status_code": 400, "error": "Missing or invalid vendor phone number."}

    mode = (endpoint_mode or "test").strip().lower()
    initial_ctx: dict[str, Any] = {
        "customer_name": customer_name,
        "call_topic": call_topic,
        "language": language_label,
        "session_id": session_id,
    }
    if company_name:
        initial_ctx["company_name"] = company_name
    if order_id:
        initial_ctx["order_id"] = order_id
    if callback_mode:
        initial_ctx["callback_mode"] = callback_mode
    if previous_call_history:
        initial_ctx["previous_call_history"] = previous_call_history
    if extra_context:
        for ek, ev in extra_context.items():
            if ev not in (None, "") and ek not in initial_ctx:
                initial_ctx[str(ek)] = str(ev)

    payload: dict[str, Any] = {
        "phone_number": e164,
        "initial_context": initial_ctx,
    }
    if telephony_configuration_id is not None:
        payload["telephony_configuration_id"] = telephony_configuration_id
    if from_phone_number_id is not None:
        payload["from_phone_number_id"] = from_phone_number_id

    if mode == "simulator":
        sim_run_id = int(datetime.now(timezone.utc).timestamp() * 1000) % 900000 + 10000
        return {
            "ok": True,
            "provider": "SIMULATOR",
            "endpoint_mode": "simulator",
            "workflow_run_id": sim_run_id,
            "workflow_run_name": f"WR-SIM-{sim_run_id}",
            "sent_payload": payload,
            "raw": {
                "status": "initiated",
                "workflow_run_id": sim_run_id,
                "workflow_run_name": f"WR-SIM-{sim_run_id}",
                "simulated": True,
                "sent_payload": payload,
            },
        }

    if not api_key:
        return {
            "ok": False,
            "status_code": 400,
            "error": "DOGRAH_API_KEY not configured on server (or switch mode to simulator for offline testing).",
            "sent_payload": payload,
        }

    url = build_dograh_trigger_url(base_url, trigger_uuid, workflow_id, mode)
    if not url:
        return {
            "ok": False,
            "status_code": 400,
            "error": "DOGRAH_BASE_URL not configured on server (set in .env or Dograh Config).",
            "sent_payload": payload,
        }

    try:
        headers = {"Content-Type": "application/json", "X-API-Key": api_key}
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
            target_url = url
            resp = await client.post(target_url, headers=headers, json=payload)
            clean_uuid = (trigger_uuid or "").strip()
            if (
                resp.status_code == 404
                and clean_uuid
                and not clean_uuid.lower().startswith("workflow:")
                and "/public/agent/workflow/" not in target_url
                and "/public/agent/test/workflow/" not in target_url
            ):
                alt_url = build_dograh_trigger_url(base_url, f"workflow:{clean_uuid}", workflow_id, mode)
                if alt_url and alt_url != target_url:
                    target_url = alt_url
                    resp = await client.post(target_url, headers=headers, json=payload)

            data = resp.json() if resp.content else {}
            if not resp.is_success:
                err_msg = map_http_error_hint(resp.status_code, resp.text or str(data))
                return {
                    "ok": False,
                    "status_code": resp.status_code,
                    "error": err_msg,
                    "sent_url": target_url,
                    "sent_payload": payload,
                    "raw": data,
                }
            return {
                "ok": True,
                "provider": "DOGRAH",
                "endpoint_mode": mode,
                "workflow_run_id": data.get("workflow_run_id"),
                "workflow_run_name": data.get("workflow_run_name"),
                "sent_url": target_url,
                "sent_payload": payload,
                "raw": data,
            }
    except Exception as exc:
        logger.warning("Dograh trigger call failed: %s", exc)
        return {"ok": False, "status_code": 0, "error": str(exc), "sent_url": url, "sent_payload": payload}


async def fetch_dograh_run_details(
    *,
    base_url: str,
    workflow_id: int,
    run_id: int,
    api_key: str,
) -> dict[str, Any]:
    """Fetches Dograh run state, recording_url, transcript_url (following 302 redirects), and cost_info."""
    if not api_key:
        return {"ok": False, "status_code": 400, "error": "DOGRAH_API_KEY not configured on server."}

    run_url = build_dograh_run_url(base_url, workflow_id, run_id)
    if not run_url:
        return {"ok": False, "status_code": 400, "error": "DOGRAH_BASE_URL not configured on server."}
    headers = {"X-API-Key": api_key}
    try:
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
            resp = await client.get(run_url, headers=headers)
            data = resp.json() if resp.content else {}
            if not resp.is_success:
                return {"ok": False, "status_code": resp.status_code, "error": map_http_error_hint(resp.status_code, resp.text), "raw": data}

            transcript_text = str(data.get("transcript_text") or "").strip()
            transcript_url = str(data.get("transcript_url") or "").strip()
            if not transcript_text and transcript_url:
                try:
                    t_resp = await client.get(transcript_url, headers=headers, timeout=15.0)
                    if t_resp.is_success and t_resp.text:
                        transcript_text = t_resp.text.strip()[:12000]
                except Exception as t_exc:
                    logger.warning("Transcript download failed for %s: %s", transcript_url, t_exc)

            return {
                "ok": True,
                "data": data,
                "status": str(data.get("status") or "").upper(),
                "recording_url": str(data.get("recording_url") or "").strip(),
                "transcript_url": transcript_url,
                "transcript_text": transcript_text,
                "gathered_context": data.get("gathered_context") or {},
                "cost_info": data.get("cost_info") or {},
            }
    except Exception as exc:
        return {"ok": False, "status_code": 0, "error": str(exc)}


def normalize_call_disposition(raw_disposition: str | None, transcript_text: str = "") -> str:
    val = (raw_disposition or "").strip().upper()
    if val in ("DISPATCH_NOTIFIED", "DISPATCH_CONFIRMED", "NOTIFIED", "INFORMED"):
        return "DISPATCH_NOTIFIED"
    if val in ("YES_ARRIVED", "YES", "CONFIRMED", "DELIVERED", "RECEIVED"):
        return "YES_ARRIVED"
    if val in ("WILL_PAY_PTP", "PTP", "PROMISED", "WILL_PAY", "PAYMENT_PROMISED"):
        return "WILL_PAY_PTP"
    if val in ("ALREADY_PAID_UTR", "ALREADY_PAID", "UTR_SHARED", "PAID_UTR"):
        return "ALREADY_PAID_UTR"
    if val in ("BILLING_DISPUTE", "DISPUTE", "RATE_DIFFERENCE", "LEDGER_MISMATCH"):
        return "BILLING_DISPUTE"
    if val in ("COURIER_DELAY", "DELAYED", "IN_TRANSIT", "NOT_ARRIVED", "NO"):
        return "COURIER_DELAY"
    if val in ("SHORTAGE_OR_DAMAGE", "SHORT", "DAMAGED", "PARTIAL_ISSUE", "PARTIAL"):
        return "SHORTAGE_OR_DAMAGE"
    if val in ("ZERO_ORDER_REENGAGED", "REORDERED", "ORDER_PLACED"):
        return "ZERO_ORDER_REENGAGED"
    if val in ("NO_ANSWER", "BUSY", "UNREACHABLE", "FAILED"):
        return "NO_ANSWER"

    low = (transcript_text or "").lower()
    if any(k in low for k in ("credit note", "rate difference", "bill wrong", "dispute", "overcharge")):
        return "BILLING_DISPUTE"
    if any(k in low for k in ("utr", "already paid", "paid yesterday", "bhej diya hai", "transfer kar diya")):
        return "ALREADY_PAID_UTR"
    if any(k in low for k in ("will pay", "promise", "tomorrow", "by friday", "by monday", "kal bhej", "payment dunga", "tareekh")):
        return "WILL_PAY_PTP"
    if any(k in low for k in ("neft", "rtgs", "gpay", "phonepe")):
        return "ALREADY_PAID_UTR"
    if any(k in low for k in ("short", "damage", "broken", "missing", "wrong item", "कम", "नुकसान")):
        return "SHORTAGE_OR_DAMAGE"
    if any(k in low for k in ("delay", "not arrived", "nahi aaya", "ट्रांजिट", "मिळाले नाही", "late")):
        return "COURIER_DELAY"
    if any(k in low for k in ("arrived", "received", "haan mil gaya", "ok confirmed", "मिळाले")):
        return "YES_ARRIVED"
    if val:
        return val[:40]
    return "CALLBACK_REQUESTED" if transcript_text else "NO_ANSWER"


def extract_payment_call_details(
    transcript_text: str = "",
    gathered_context: dict[str, Any] | None = None,
    now_utc: datetime | None = None,
) -> dict[str, str | None]:
    """Extracts UTR reference and ISO Promise-to-Pay date from Dograh payment call outputs."""
    import re
    from datetime import timedelta

    ctx = gathered_context or {}
    text = f"{transcript_text or ''} {ctx.get('summary') or ''} {ctx.get('concern_summary') or ''}"

    utr = str(ctx.get("utr_number") or ctx.get("utr") or "").strip()
    if not utr:
        m_utr = re.search(r"\b(?:UTR|REF|TXN)[:\s#-]*([A-Z0-9]{10,22})\b|\b(\d{12,18})\b", text, flags=re.IGNORECASE)
        if m_utr:
            utr = (m_utr.group(1) or m_utr.group(2) or "").strip()

    ptp_date = str(ctx.get("promise_to_pay_date") or ctx.get("ptp_date") or "").strip()
    if ptp_date and not re.match(r"^\d{4}-\d{2}-\d{2}$", ptp_date):
        ptp_date = ""

    if not ptp_date:
        m_iso = re.search(r"\b(20\d{2}-\d{2}-\d{2})\b", text)
        m_dmy = re.search(r"\b(\d{1,2})[-/](\d{1,2})[-/](20\d{2})\b", text)
        base = (now_utc or datetime.now(timezone.utc) + timedelta(hours=5, minutes=30)).date()
        if m_iso:
            ptp_date = m_iso.group(1)
        elif m_dmy:
            d, mo, y = int(m_dmy.group(1)), int(m_dmy.group(2)), int(m_dmy.group(3))
            if 1 <= mo <= 12 and 1 <= d <= 31:
                ptp_date = f"{y:04d}-{mo:02d}-{d:02d}"
        else:
            low = text.lower()
            if "tomorrow" in low or "kal " in low or low.endswith(" kal"):
                ptp_date = (base + timedelta(days=1)).isoformat()
            elif "day after" in low or "parso" in low:
                ptp_date = (base + timedelta(days=2)).isoformat()
            elif "next week" in low or "agla hafta" in low:
                ptp_date = (base + timedelta(days=7)).isoformat()

    return {"utr_number": utr[:64] if utr else None, "promise_to_pay_date": ptp_date or None}


def is_within_ist_hours(start_hour: int = 10, end_hour: int = 19, now_utc: datetime | None = None) -> bool:
    """Checks whether current IST hour falls within [start_hour, end_hour)."""
    from datetime import timedelta

    utc_dt = now_utc or datetime.now(timezone.utc)
    ist_hour = (utc_dt + timedelta(hours=5, minutes=30)).hour
    s = max(0, min(int(start_hour), 23))
    e = max(1, min(int(end_hour), 24))
    if s >= e:
        return True
    return s <= ist_hour < e


def build_simulated_outcome_payload(
    *,
    enterprise_name: str,
    language_code: str,
    trigger_reason: str,
    disposition: str,
    dispatch_nos: str = "",
) -> dict[str, Any]:
    """Generates realistic local QA call transcript & summary for simulator testing."""
    disp = normalize_call_disposition(disposition)
    docs = dispatch_nos or "recent dispatch"
    if trigger_reason == "ZERO_ORDER_15D" and disp == "YES_ARRIVED":
        disp = "ZERO_ORDER_REENGAGED"
    elif trigger_reason == "DISPATCH_ALERT" and disp == "YES_ARRIVED":
        disp = "DISPATCH_NOTIFIED"

    templates = {
        "DISPATCH_NOTIFIED": (
            f"Agent ({language_code}): Dispatch update for {docs} sent to {enterprise_name}. Please receive the parcel upon courier arrival.\nVendor ({enterprise_name}): Thank you, noted. We will receive {docs}.",
            f"Day 0 dispatch alert delivered for {docs} ({enterprise_name}).",
            28,
        ),
        "YES_ARRIVED": (
            f"Agent ({language_code}): Dispatch confirmation for {docs}.\nVendor ({enterprise_name}): Yes, material arrived completely and checked.",
            f"Voice call confirmed arrival of {docs} for {enterprise_name}. Status can be updated to YES.",
            38,
        ),
        "COURIER_DELAY": (
            f"Agent ({language_code}): Checking delivery of {docs}.\nVendor ({enterprise_name}): Parcel has not reached yet, courier hub delayed it.",
            f"Vendor reported courier delay on {docs} during {language_code.upper()} call. Routed to Logistics.",
            54,
        ),
        "SHORTAGE_OR_DAMAGE": (
            f"Agent ({language_code}): Confirming quantity for {docs}.\nVendor ({enterprise_name}): Received boxes but 2 items are short/damaged.",
            f"Vendor reported shortage/damage in {docs} during {language_code.upper()} call. Routed to Warehouse.",
            66,
        ),
        "ZERO_ORDER_REENGAGED": (
            f"Agent ({language_code}): Checking reorder schedule after 15+ days inactive.\nVendor ({enterprise_name}): We had stock left, placing fresh indent this week.",
            f"15-day zero-order check-in completed for {enterprise_name}. Vendor requested follow-up catalog.",
            45,
        ),
        "WILL_PAY_PTP": (
            f"Agent ({language_code}): Payment follow-up for unpaid invoice {docs}.\nVendor ({enterprise_name}): Will transfer payment tomorrow via NEFT/UPI.",
            f"Vendor promised payment tomorrow for {docs} ({enterprise_name}).",
            48,
        ),
        "ALREADY_PAID_UTR": (
            f"Agent ({language_code}): Payment follow-up for invoice {docs}.\nVendor ({enterprise_name}): Already paid via NEFT, UTR REF987654321012.",
            f"Vendor claimed payment already transferred (UTR REF987654321012) for {docs}.",
            42,
        ),
        "BILLING_DISPUTE": (
            f"Agent ({language_code}): Payment follow-up for invoice {docs}.\nVendor ({enterprise_name}): Invoice rate difference & credit note pending with Accounts.",
            f"Vendor raised billing/credit-note dispute on {docs}. Escalated to Accounts Care.",
            58,
        ),
        "NO_ANSWER": (
            f"Agent ({language_code}): Outbound call ringing...\nSystem: No answer after 4 rings.",
            f"No answer from {enterprise_name}. Marked for retry.",
            19,
        ),
    }
    transcript, summary, duration = templates.get(
        disp,
        (
            f"Agent ({language_code}): Follow-up call with {enterprise_name}.\nVendor: Please have support call back.",
            f"Call completed for {enterprise_name} ({disp}).",
            32,
        ),
    )
    return {
        "call_status": "NO_ANSWER" if disp == "NO_ANSWER" else "COMPLETED",
        "call_disposition": disp,
        "transcript_text": transcript,
        "ai_summary": summary,
        "duration_sec": duration,
        "recording_url": "",
        "workflow_run_name": f"WR-SIM-{random.randint(1000, 9999)}",
    }
