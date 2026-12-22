from __future__ import annotations

import json
import re
import time
from typing import Any, Literal, TypedDict

import httpx
from langgraph.graph import END, START, StateGraph

from .config import CareSettings

ALLOWED_CATEGORIES = (
    "COURIER_DELAY",
    "SHORTAGE_OR_MISSING",
    "DAMAGED_GOODS",
    "WRONG_ITEM",
    "ADDRESS_ISSUE",
    "GENERAL_INQUIRY",
)

ALLOWED_DEPARTMENTS = ("LOGISTICS", "WAREHOUSE", "SUPPORT", "ACCOUNTS")
ALLOWED_PRIORITIES = ("LOW", "MEDIUM", "HIGH", "URGENT")


class TriageState(TypedDict, total=False):
    message_text: str
    enterprise_name: str
    rmf_code: str
    state_name: str
    courier_names: str
    total_amount: float
    source_channel: str
    conversation_history: list[str]
    language_code: str
    issue_category: str
    department: str
    priority: str
    is_partial_delivery: bool
    ai_summary: str
    suggested_reply: str
    triage_mode: Literal["LANGGRAPH_LLM", "RULE_FALLBACK"]
    llm_model: str
    tokens_used: int
    latency_ms: int


def _detect_language(text: str, state_name: str = "") -> str:
    if re.search(r"[\u0A80-\u0AFF]", text):
        return "gu"
    if re.search(r"[\u0900-\u097F]", text):
        # Differentiate Marathi markers from Hindi
        if any(w in text for w in ("आहे", "नाही", "मिळाले", "मिळाला", "खराब", "कमी", "माल", "आला")):
            if "आहे" in text or "मिळाल" in text or "आला नाही" in text:
                return "mr"
        return "hi"
    lower = text.lower()
    if any(w in lower for w in ("milala", "aala nahi", "tutla", "aamcha", "bhetla", "aahe", "krupaya")):
        return "mr"
    if any(w in lower for w in ("malyo", "nathi", "ochu", "bagdi", "tuti", "tamaro", "moklo")):
        return "gu"
    if any(w in lower for w in ("nahi aaya", "nahi mila", "kam hai", "kahan hai", "tuta", "toota", "galat", "bheja", "chahiye", "kab aayega")):
        return "hi"
    st = state_name.strip().lower()
    if st == "maharashtra":
        return "mr"
    if st == "gujarat":
        return "gu"
    return "en"


def _rule_classify(state: TriageState) -> dict[str, Any]:
    text = (state.get("message_text") or "").strip()
    lower = text.lower()
    source_channel = (state.get("source_channel") or "WHATSAPP_CUSTOM").upper()
    total_amount = float(state.get("total_amount") or 0)
    lang = state.get("language_code") or "en"

    is_partial = bool(
        re.search(
            r"\b(partial|half|short|missing|rest pending|remaining|only \d+|sirf \d+|baaki|baki|ek box|ek item|item kam)\b"
            r"|(\d+\s*(item|items|pcs|pieces|box|boxes|carton|cartons|unit|units)\s+(damaged|broken|tut\w*|toot\w*|short|missing|kam|wrong))"
            r"|\b(aale pan|milale pan|aaye par|mila par|arrived.*but)\b"
            r"|(कमी|कम|अधूर|ओछु)",
            lower,
        )
    )

    if any(k in lower for k in ("damag", "broken", "leak", "crush", "spoiled", "tut", "toot", "phut", "fut", "kharab", "nuksan", "खराब", "तुट", "नुकसान", "ટૂટ")):
        category = "DAMAGED_GOODS"
        department = "WAREHOUSE"
        priority = "URGENT" if total_amount >= 25000 else "HIGH"
    elif any(k in lower for k in ("short", "missing", "less", "incomplete", "kam hai", "nahi mila", "partial", "ochu", "कमी", "कम", "ओछु")) or is_partial:
        category = "SHORTAGE_OR_MISSING"
        department = "WAREHOUSE"
        priority = "URGENT" if total_amount >= 25000 else "HIGH"
        is_partial = True
    elif any(k in lower for k in ("wrong", "different", "mismatch", "galat", "badal", "गलत", "चूक", "ખોટું")):
        category = "WRONG_ITEM"
        department = "WAREHOUSE"
        priority = "HIGH" if total_amount >= 20000 else "MEDIUM"
    elif any(k in lower for k in ("address", "pincode", "pin code", "location", "pata", "wrong shop", "पत्ता", "सरनामुं")):
        category = "ADDRESS_ISSUE"
        department = "LOGISTICS"
        priority = "MEDIUM"
    elif any(k in lower for k in ("invoice", "gst", "credit note", "rate", "bill amount", "ledger", "payment", "overcharge")):
        category = "GENERAL_INQUIRY"
        department = "ACCOUNTS"
        priority = "MEDIUM"
    elif source_channel == "DAY5_NO" or any(
        k in lower for k in ("delay", "late", "not arrived", "not received", "track", "docket", "courier", "lr ", "awb", "nahi aaya", "kab aayega", "kahan", "milala nahi", "उशीर")
    ):
        category = "COURIER_DELAY"
        department = "LOGISTICS"
        priority = "URGENT" if source_channel == "DAY5_NO" or total_amount >= 25000 else "HIGH"
    else:
        category = "GENERAL_INQUIRY"
        department = "SUPPORT"
        priority = "MEDIUM"

    enterprise = state.get("enterprise_name") or "Franchisee"
    courier = state.get("courier_names") or "Courier"
    summary = f"[{category}] {enterprise}: \"{text[:140]}\" -> Routed to {department} ({priority})"

    reply_templates = {
        "mr": f"नमस्कार, तुमच्या तक्रारीची नोंद घेतली आहे ({category}). आमची {department} टीम व {courier} सोबत तपासून लवकरच कळवेल.",
        "hi": f"नमस्ते, आपकी शिकायत दर्ज कर ली गई है ({category})। हमारी {department} टीम {courier} से जांच कर जल्द अपडेट देगी।",
        "gu": f"નમસ્તે, તમારી ફરિયાદ નોંધાઈ ગઈ છે ({category}). અમારી {department} ટીમ {courier} સાથે તપાસ કરીને જલ્દી જાણ કરશે.",
        "en": f"Thank you. Your {category.replace('_', ' ').lower()} report has been assigned to our {department} team for immediate follow-up with {courier}.",
    }

    return {
        "issue_category": category,
        "department": department,
        "priority": priority,
        "is_partial_delivery": is_partial,
        "ai_summary": summary,
        "suggested_reply": reply_templates.get(lang, reply_templates["en"]),
        "triage_mode": "RULE_FALLBACK",
        "llm_model": "rule-v1",
        "tokens_used": 0,
    }


async def _llm_classify(state: TriageState, settings: CareSettings) -> dict[str, Any]:
    if not settings.llm_api_key:
        return _rule_classify(state)

    system_prompt = (
        "You are a B2B Indian FMCG/Pharma dispatch support triage classifier. "
        "Classify the franchisee message (English, Hindi, Marathi, Gujarati, or Hinglish) into strict JSON with keys: "
        "issue_category (one of COURIER_DELAY, SHORTAGE_OR_MISSING, DAMAGED_GOODS, WRONG_ITEM, ADDRESS_ISSUE, GENERAL_INQUIRY), "
        "department (one of LOGISTICS, WAREHOUSE, SUPPORT, ACCOUNTS), "
        "priority (one of LOW, MEDIUM, HIGH, URGENT), "
        "is_partial_delivery (boolean), "
        "ai_summary (concise 1 sentence English summary <= 180 chars), "
        "suggested_reply (polite reply in vendor's language <= 240 chars)."
    )
    user_prompt = json.dumps(
        {
            "enterprise": state.get("enterprise_name"),
            "state": state.get("state_name"),
            "courier": state.get("courier_names"),
            "amount_inr": state.get("total_amount"),
            "channel": state.get("source_channel"),
            "language_hint": state.get("language_code"),
            "recent_conversation": (state.get("conversation_history") or [])[-5:],
            "message": (state.get("message_text") or "")[:600],
        }
    )

    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.post(
                f"{settings.llm_base_url}/chat/completions",
                headers={"Authorization": f"Bearer {settings.llm_api_key}"},
                json={
                    "model": settings.llm_model,
                    "temperature": 0,
                    "max_tokens": 240,
                    "response_format": {"type": "json_object"},
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                },
            )
            resp.raise_for_status()
            payload = resp.json()
            raw_content = payload["choices"][0]["message"]["content"]
            parsed = json.loads(raw_content)

            category = str(parsed.get("issue_category", "")).upper()
            department = str(parsed.get("department", "")).upper()
            priority = str(parsed.get("priority", "")).upper()
            if category not in ALLOWED_CATEGORIES or department not in ALLOWED_DEPARTMENTS or priority not in ALLOWED_PRIORITIES:
                return _rule_classify(state)

            tokens = int((payload.get("usage") or {}).get("total_tokens") or 0)
            return {
                "issue_category": category,
                "department": department,
                "priority": priority,
                "is_partial_delivery": bool(parsed.get("is_partial_delivery", False)),
                "ai_summary": str(parsed.get("ai_summary") or "")[:240] or f"[{category}] {state.get('enterprise_name')}",
                "suggested_reply": str(parsed.get("suggested_reply") or "")[:400],
                "triage_mode": "LANGGRAPH_LLM",
                "llm_model": settings.llm_model,
                "tokens_used": tokens,
            }
    except Exception:
        return _rule_classify(state)


def build_triage_graph(settings: CareSettings):
    """Compiles a stateful LangGraph triage workflow with deterministic multilingual fallback."""

    def node_detect(state: TriageState) -> dict[str, Any]:
        lang = _detect_language(state.get("message_text") or "", state.get("state_name") or "")
        return {"language_code": lang, "_start_ts": time.perf_counter()}

    async def node_classify(state: TriageState) -> dict[str, Any]:
        t0 = time.perf_counter()
        result = await _llm_classify(state, settings)
        result["latency_ms"] = max(1, int((time.perf_counter() - t0) * 1000))
        return result

    graph = StateGraph(TriageState)
    graph.add_node("detect_language", node_detect)
    graph.add_node("classify_concern", node_classify)
    graph.add_edge(START, "detect_language")
    graph.add_edge("detect_language", "classify_concern")
    graph.add_edge("classify_concern", END)
    return graph.compile()
