from __future__ import annotations

import asyncio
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
ALLOWED_BOT_INTENTS = (
    "FAQ_POLICY_QUESTION",
    "ORDER_STATUS_LOOKUP",
    "DELIVERY_COMPLAINT",
    "PAYMENT_OR_BILLING",
    "REQUEST_HUMAN_AGENT",
    "UNCLEAR",
)


class TriageState(TypedDict, total=False):
    message_text: str
    enterprise_name: str
    rmf_code: str
    state_name: str
    courier_names: str
    total_amount: float
    source_channel: str
    conversation_history: list[str]
    has_media: bool
    clarification_count: int
    language_code: str
    intent: str
    confidence: float
    needs_clarification: bool
    clarify_question: str
    extracted_items: list[str]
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
    retries_used: int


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


def _strip_negated_issue_terms(lower: str) -> str:
    """Prevent negated phrases like 'no damage, only need GST invoice' from firing DAMAGED_GOODS."""
    cleaned = re.sub(
        r"\b(no|not|without|zero|nhi|nahi|nathi)\s+(damage[d]?|broken|short|shortage|missing|delay(?:ed)?|wrong|issue[s]?|problem[s]?)\b",
        " _negated_ ",
        lower,
    )
    return cleaned


def _extract_item_mentions(text: str) -> list[str]:
    matches = re.findall(
        r"\b(\d+\s*(?:box|boxes|carton|cartons|pcs|pieces|strip|strips|bottle|bottles|unit|units|pack|packs)\b[^,.\n]{0,36})",
        text,
        flags=re.IGNORECASE,
    )
    cleaned: list[str] = []
    for m in matches[:5]:
        s = re.sub(r"\s+", " ", m).strip()
        if s and s not in cleaned:
            cleaned.append(s)
    return cleaned


def _looks_like_policy_question(lower: str) -> bool:
    has_q_cue = bool(
        re.search(
            r"\b(policy|rule|rules|process|procedure|how to|how do|how many days|what is the|kaise|kasa|kitne din|kya hota|documents required|claim process|return policy|replacement policy)\b|\?",
            lower,
        )
    )
    has_personal_incident = bool(
        re.search(
            r"\b(my |our |mere |humara |aamcha |tamaro |invoice |inv[- ]?\d+|lr[- ]?\d+|arrived|received|aaya|mila|milala|malyo|not received|nahi mila|broken today)\b",
            lower,
        )
    )
    return has_q_cue and not has_personal_incident


def _rule_classify_bot_intent(text: str, *, has_media: bool = False) -> dict[str, Any]:
    raw = (text or "").strip()
    lower = raw.lower()
    effective = _strip_negated_issue_terms(lower)

    if re.search(r"\b(agent|human|helpdesk|manager|executive|call me|baat karni|customer care|support team)\b", effective):
        return {"intent": "REQUEST_HUMAN_AGENT", "confidence": 0.92}

    if _looks_like_policy_question(lower):
        return {"intent": "FAQ_POLICY_QUESTION", "confidence": 0.84}

    if re.search(
        r"\b(status|track|tracking|docket|lr number|lr no|awb|courier details|dispatch details|invoice copy|bill copy|kab aayega|kahan hai|kuthe)\b",
        effective,
    ):
        return {"intent": "ORDER_STATUS_LOOKUP", "confidence": 0.88}

    if has_media or re.search(
        r"\b(damag\w*|broken|short\w*|missing|wrong item|defective|leak\w*|crush\w*|not arrived|not received|delay\w*|late|complain\w*|issue\w*|problem\w*|partial\w*)\b"
        r"|(tut\w*|toot\w*|kharab|kam hai|nahi mila|nahi aaya|galat|milala nahi|नुकसान|खराब|कमी|मिळाले नाही)",
        effective,
    ):
        return {"intent": "DELIVERY_COMPLAINT", "confidence": 0.88}

    if re.search(r"\b(invoice|gst|credit note|rate|bill amount|ledger|payment|paid|utr|neft|rtgs|imps|gpay|phonepe|overcharge|refund)\b", effective):
        return {"intent": "PAYMENT_OR_BILLING", "confidence": 0.82}

    if len(re.findall(r"[a-zA-Z0-9\u0900-\u097F\u0A80-\u0AFF]+", raw)) <= 2:
        return {"intent": "UNCLEAR", "confidence": 0.4}

    return {"intent": "FAQ_POLICY_QUESTION", "confidence": 0.68}


def _rule_classify(state: TriageState) -> dict[str, Any]:
    text = (state.get("message_text") or "").strip()
    lower = text.lower()
    effective = _strip_negated_issue_terms(lower)
    source_channel = (state.get("source_channel") or "WHATSAPP_CUSTOM").upper()
    total_amount = float(state.get("total_amount") or 0)
    lang = state.get("language_code") or "en"
    has_media = bool(state.get("has_media"))
    clarification_count = int(state.get("clarification_count") or 0)

    is_partial = bool(
        re.search(
            r"\b(partial|half|short|missing|rest pending|remaining|only \d+|sirf \d+|baaki|baki|ek box|ek item|item kam)\b"
            r"|(\d+\s*(item|items|pcs|pieces|box|boxes|carton|cartons|unit|units)\s+(damaged|broken|tut\w*|toot\w*|short|missing|kam|wrong))"
            r"|\b(aale pan|milale pan|aaye par|mila par|arrived.*but)\b"
            r"|(कमी|कम|अधूर|ओछु)",
            effective,
        )
    )

    confidence = 0.88
    if any(k in effective for k in ("damag", "broken", "leak", "crush", "spoiled", "tut", "toot", "phut", "fut", "kharab", "nuksan", "खराब", "तुट", "नुकसान", "ટૂટ")):
        category = "DAMAGED_GOODS"
        department = "WAREHOUSE"
        priority = "URGENT" if total_amount >= 25000 else "HIGH"
    elif any(k in effective for k in ("short", "missing", "less", "incomplete", "kam hai", "nahi mila", "partial", "ochu", "कमी", "कम", "ओछु")) or is_partial:
        category = "SHORTAGE_OR_MISSING"
        department = "WAREHOUSE"
        priority = "URGENT" if total_amount >= 25000 else "HIGH"
        is_partial = True
    elif any(k in effective for k in ("wrong", "different", "mismatch", "galat", "badal", "गलत", "चूक", "ખોટું")):
        category = "WRONG_ITEM"
        department = "WAREHOUSE"
        priority = "HIGH" if total_amount >= 20000 else "MEDIUM"
    elif any(k in effective for k in ("address", "pincode", "pin code", "location", "pata", "wrong shop", "पत्ता", "सरनामुं")):
        category = "ADDRESS_ISSUE"
        department = "LOGISTICS"
        priority = "MEDIUM"
    elif any(k in effective for k in ("invoice", "gst", "credit note", "rate", "bill amount", "ledger", "payment", "overcharge", "refund")):
        category = "GENERAL_INQUIRY"
        department = "ACCOUNTS"
        priority = "MEDIUM"
    elif source_channel == "DAY5_NO" or any(
        k in effective for k in ("delay", "late", "not arrived", "not received", "track", "docket", "courier", "lr ", "awb", "nahi aaya", "kab aayega", "kahan", "milala nahi", "उशीर")
    ):
        category = "COURIER_DELAY"
        department = "LOGISTICS"
        priority = "URGENT" if source_channel == "DAY5_NO" or total_amount >= 25000 else "HIGH"
    elif has_media:
        category = "DAMAGED_GOODS"
        department = "WAREHOUSE"
        priority = "HIGH"
        confidence = 0.72
    else:
        category = "GENERAL_INQUIRY"
        department = "SUPPORT"
        priority = "MEDIUM"
        words = re.findall(r"[a-zA-Z0-9\u0900-\u097F\u0A80-\u0AFF]+", text)
        confidence = 0.45 if len(words) <= 3 and source_channel == "WHATSAPP_CUSTOM" else 0.74

    needs_clarification = bool(
        confidence < 0.65
        and clarification_count < 1
        and source_channel == "WHATSAPP_CUSTOM"
        and not re.search(r"\b(agent|human|helpdesk|support|urgent|call)\b", effective)
    )

    enterprise = state.get("enterprise_name") or "Franchisee"
    courier = state.get("courier_names") or "Courier"
    extracted_items = _extract_item_mentions(text)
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
        "confidence": confidence,
        "needs_clarification": needs_clarification,
        "extracted_items": extracted_items,
        "ai_summary": summary,
        "suggested_reply": reply_templates.get(lang, reply_templates["en"]),
        "triage_mode": "RULE_FALLBACK",
        "llm_model": "rule-v2",
        "tokens_used": 0,
        "retries_used": 0,
    }


async def _llm_classify(state: TriageState, settings: CareSettings) -> dict[str, Any]:
    if not settings.llm_api_key:
        return _rule_classify(state)

    system_prompt = (
        "You are a resilient B2B Indian FMCG/Pharma dispatch support classifier. "
        "Understand English, Hindi, Marathi, Gujarati, Hinglish, and negations (e.g. 'no damage, need invoice copy' is ACCOUNTS not DAMAGED_GOODS). "
        "Return strict JSON with keys: "
        "issue_category (one of COURIER_DELAY, SHORTAGE_OR_MISSING, DAMAGED_GOODS, WRONG_ITEM, ADDRESS_ISSUE, GENERAL_INQUIRY), "
        "department (one of LOGISTICS, WAREHOUSE, SUPPORT, ACCOUNTS), "
        "priority (one of LOW, MEDIUM, HIGH, URGENT), "
        "is_partial_delivery (boolean), "
        "confidence (float 0.0 to 1.0 — below 0.65 only if message is genuinely vague/incomplete), "
        "extracted_items (array of item/qty strings if mentioned, else []), "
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
            "has_media": bool(state.get("has_media")),
            "recent_conversation": (state.get("conversation_history") or [])[-5:],
            "message": (state.get("message_text") or "")[:600],
        }
    )

    max_attempts = 3
    retries_used = 0
    for attempt in range(max_attempts):
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                resp = await client.post(
                    f"{settings.llm_base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {settings.llm_api_key}"},
                    json={
                        "model": settings.llm_model,
                        "temperature": 0,
                        "max_tokens": 280,
                        "response_format": {"type": "json_object"},
                        "messages": [
                            {"role": "system", "content": system_prompt},
                            {"role": "user", "content": user_prompt},
                        ],
                    },
                )
                if resp.status_code in (429, 500, 502, 503, 504) and attempt < max_attempts - 1:
                    retries_used += 1
                    await asyncio.sleep(0.25 * (2**attempt))
                    continue
                resp.raise_for_status()
                payload = resp.json()
                raw_content = payload["choices"][0]["message"]["content"]
                parsed = json.loads(raw_content)

                category = str(parsed.get("issue_category", "")).upper()
                department = str(parsed.get("department", "")).upper()
                priority = str(parsed.get("priority", "")).upper()
                if category not in ALLOWED_CATEGORIES or department not in ALLOWED_DEPARTMENTS or priority not in ALLOWED_PRIORITIES:
                    fb = _rule_classify(state)
                    fb["retries_used"] = retries_used
                    return fb

                conf_raw = parsed.get("confidence", 0.85)
                try:
                    confidence = max(0.0, min(1.0, float(conf_raw)))
                except (TypeError, ValueError):
                    confidence = 0.85

                clarification_count = int(state.get("clarification_count") or 0)
                needs_clarification = bool(
                    confidence < 0.65
                    and clarification_count < 1
                    and (state.get("source_channel") or "WHATSAPP_CUSTOM").upper() == "WHATSAPP_CUSTOM"
                )
                items_raw = parsed.get("extracted_items")
                extracted_items = [str(x).strip()[:80] for x in items_raw[:5] if str(x).strip()] if isinstance(items_raw, list) else []

                tokens = int((payload.get("usage") or {}).get("total_tokens") or 0)
                return {
                    "issue_category": category,
                    "department": department,
                    "priority": priority,
                    "is_partial_delivery": bool(parsed.get("is_partial_delivery", False)),
                    "confidence": confidence,
                    "needs_clarification": needs_clarification,
                    "extracted_items": extracted_items,
                    "ai_summary": str(parsed.get("ai_summary") or "")[:240] or f"[{category}] {state.get('enterprise_name')}",
                    "suggested_reply": str(parsed.get("suggested_reply") or "")[:400],
                    "triage_mode": "LANGGRAPH_LLM",
                    "llm_model": settings.llm_model,
                    "tokens_used": tokens,
                    "retries_used": retries_used,
                }
        except Exception:
            if attempt < max_attempts - 1:
                retries_used += 1
                await asyncio.sleep(0.25 * (2**attempt))
                continue
            fb = _rule_classify(state)
            fb["retries_used"] = retries_used
            return fb

    return _rule_classify(state)


async def classify_bot_intent(
    text: str,
    settings: CareSettings,
    *,
    has_media: bool = False,
    conversation_history: list[str] | None = None,
) -> dict[str, Any]:
    """Intent classifier separating policy FAQs from live complaints even when words like 'damage' appear."""
    rule_out = _rule_classify_bot_intent(text, has_media=has_media)
    if not settings.llm_api_key or rule_out["intent"] in ("REQUEST_HUMAN_AGENT", "ORDER_STATUS_LOOKUP") and rule_out["confidence"] >= 0.88:
        return rule_out

    prompt = (
        "Classify the WhatsApp message from a B2B Indian vendor into JSON `{intent, confidence}`. "
        "Allowed intents: FAQ_POLICY_QUESTION (general rules/policy/how-to question even if asking about damaged goods policy), "
        "ORDER_STATUS_LOOKUP (asking tracking/LR/docket/dispatch/bill status), "
        "DELIVERY_COMPLAINT (reporting an actual problem: broken box, shortage, wrong item, delay on their shipment), "
        "PAYMENT_OR_BILLING (asking about GST invoice, rate difference, credit note, payment), "
        "REQUEST_HUMAN_AGENT (asking to speak to a human/support manager), "
        "UNCLEAR (incomplete/ambiguous greeting or 1-word noise)."
    )
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.post(
                f"{settings.llm_base_url}/chat/completions",
                headers={"Authorization": f"Bearer {settings.llm_api_key}"},
                json={
                    "model": settings.llm_model,
                    "temperature": 0,
                    "max_tokens": 90,
                    "response_format": {"type": "json_object"},
                    "messages": [
                        {"role": "system", "content": prompt},
                        {"role": "user", "content": json.dumps({"has_media": has_media, "history": (conversation_history or [])[-3:], "message": text[:400]})},
                    ],
                },
            )
            resp.raise_for_status()
            parsed = json.loads(resp.json()["choices"][0]["message"]["content"])
            intent = str(parsed.get("intent", "")).upper()
            if intent in ALLOWED_BOT_INTENTS:
                conf = max(0.0, min(1.0, float(parsed.get("confidence", 0.85))))
                return {"intent": intent, "confidence": conf}
    except Exception:
        pass
    return rule_out


def build_triage_graph(settings: CareSettings):
    """Compiles a stateful multi-node LangGraph workflow with retry, negation safety & clarification branch."""

    def node_intake(state: TriageState) -> dict[str, Any]:
        clean_text = re.sub(r"\s+", " ", (state.get("message_text") or "").strip())
        lang = _detect_language(clean_text, state.get("state_name") or "")
        return {
            "message_text": clean_text,
            "language_code": lang,
        }

    async def node_classify(state: TriageState) -> dict[str, Any]:
        t0 = time.perf_counter()
        result = await _llm_classify(state, settings)
        result["latency_ms"] = max(1, int((time.perf_counter() - t0) * 1000))
        return result

    def route_after_classify(state: TriageState) -> Literal["clarify", "finalize"]:
        if state.get("needs_clarification"):
            return "clarify"
        return "finalize"

    def node_clarify(state: TriageState) -> dict[str, Any]:
        lang = state.get("language_code") or "en"
        clarify_prompts = {
            "mr": "कृपया तुमच्या ऑर्डरचा *Invoice / Dispatch नंबर* किंवा समस्येचा थोडक्यात तपशील (नुकसान / कमी माल / उशीर) पाठवा, जेणेकरून आम्ही योग्य टीमकडे तक्रार पाठवू शकू.",
            "hi": "कृपया अपने ऑर्डर का *Invoice / Dispatch नंबर* या समस्या (नुकसान / कम माल / देरी) लिखें, ताकि हम तुरंत सही टीम को टिकट भेज सकें।",
            "gu": "કૃપા કરીને તમારા ઓર્ડરનો *Invoice / Dispatch નંબર* અથવા સમસ્યા (નુકસાન / ઓછો માલ / વિલંબ) લખો, જેથી અમે તરત જ યોગ્ય ટીમને જાણ કરી શકીએ.",
            "en": "Could you please share your *Invoice / Dispatch No.* and what happened (delay, shortage, damaged item, or billing query) so we can route this right away?",
        }
        q = clarify_prompts.get(lang, clarify_prompts["en"])
        return {
            "clarify_question": q,
            "suggested_reply": q,
        }

    def node_finalize(state: TriageState) -> dict[str, Any]:
        return {"clarify_question": ""}

    graph = StateGraph(TriageState)
    graph.add_node("intake_normalize", node_intake)
    graph.add_node("classify_concern", node_classify)
    graph.add_node("clarify_node", node_clarify)
    graph.add_node("finalize_triage", node_finalize)
    graph.add_edge(START, "intake_normalize")
    graph.add_edge("intake_normalize", "classify_concern")
    graph.add_conditional_edges(
        "classify_concern",
        route_after_classify,
        {"clarify": "clarify_node", "finalize": "finalize_triage"},
    )
    graph.add_edge("clarify_node", END)
    graph.add_edge("finalize_triage", END)
    return graph.compile()
