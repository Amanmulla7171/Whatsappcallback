import asyncio
import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from datetime import datetime, timedelta, timezone
from app.config import CareSettings  # noqa: E402
from app.triage_graph import _detect_language, build_triage_graph, classify_bot_intent  # noqa: E402
from app.utils import (  # noqa: E402
    care_window_status as _care_window_status,
    compute_sla_due,
    match_best_faq_scored,
)


def _test_settings() -> CareSettings:
    return CareSettings(
        postgres_host="localhost",
        postgres_port=5432,
        postgres_db="dispatch_callback",
        postgres_user="postgres",
        postgres_password="pw",
        postgres_ssl=False,
        database_url="",
        gateway_base_url="http://localhost:3000",
        gateway_api_key="",
        internal_service_secret="",
        support_alert_template_name="cb_support_alert_v1",
        llm_api_key="",
        llm_model="gpt-4o-mini",
        llm_base_url="https://api.openai.com/v1",
        schema_sql_path="",
    )


def test_multilingual_detection():
    assert _detect_language("माझा माल अजून मिळाला नाही, खराब झाला आहे", "Maharashtra") == "mr"
    assert _detect_language("1 box kam hai aur 2 item tuta hai", "Uttar Pradesh") == "hi"
    assert _detect_language("માલ હજુ આવ્યો નથી, ઓછુ છે", "Gujarat") == "gu"
    assert _detect_language("Courier is delayed since yesterday", "Karnataka") == "en"


def test_langgraph_triage_rule_fallback():
    graph = build_triage_graph(_test_settings())

    res_damage = asyncio.run(
        graph.ainvoke(
            {
                "message_text": "2 cartons damaged and leaking during transit",
                "enterprise_name": "Alpha Stores",
                "state_name": "Maharashtra",
                "courier_names": "BlueDart",
                "total_amount": 32000,
                "source_channel": "WHATSAPP_CUSTOM",
            }
        )
    )
    assert res_damage["issue_category"] == "DAMAGED_GOODS"
    assert res_damage["department"] == "WAREHOUSE"
    assert res_damage["priority"] == "URGENT"
    assert res_damage["triage_mode"] == "RULE_FALLBACK"

    res_short = asyncio.run(
        graph.ainvoke(
            {
                "message_text": "4 box aaye 1 box kam hai missing",
                "enterprise_name": "Beta Traders",
                "state_name": "Gujarat",
                "courier_names": "DTDC",
                "total_amount": 5000,
                "source_channel": "WHATSAPP_CUSTOM",
            }
        )
    )
    assert res_short["issue_category"] == "SHORTAGE_OR_MISSING"
    assert res_short["department"] == "WAREHOUSE"
    assert res_short["is_partial_delivery"] is True

    res_mr_partial = asyncio.run(
        graph.ainvoke(
            {
                "message_text": "4 box aale pan 1 item damaged aani tutla aahe",
                "enterprise_name": "Pune Mart",
                "state_name": "Maharashtra",
                "courier_names": "BlueDart",
                "total_amount": 32000,
                "source_channel": "WHATSAPP_CUSTOM",
            }
        )
    )
    assert res_mr_partial["issue_category"] == "DAMAGED_GOODS"
    assert res_mr_partial["department"] == "WAREHOUSE"
    assert res_mr_partial["language_code"] == "mr"
    assert res_mr_partial["is_partial_delivery"] is True

    res_delay = asyncio.run(
        graph.ainvoke(
            {
                "message_text": "Courier still not arrived, tracking stuck",
                "enterprise_name": "Gamma Med",
                "state_name": "Karnataka",
                "courier_names": "Delhivery",
                "total_amount": 12000,
                "source_channel": "DAY5_NO",
            }
        )
    )
    assert res_delay["issue_category"] == "COURIER_DELAY"
    assert res_delay["department"] == "LOGISTICS"
    assert res_delay["priority"] == "URGENT"


def test_care_window_calculation():
    assert _care_window_status(None)[0] is False
    assert _care_window_status("2020-01-01T00:00:00Z")[0] is False
    recent = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    active, _, hrs_left = _care_window_status(recent)
    assert active is True
    assert hrs_left > 20.0
    assert compute_sla_due("URGENT") > datetime.now(timezone.utc) + timedelta(hours=1)


def test_langgraph_resilience_negation_clarification_and_faq_intents():
    settings = _test_settings()
    graph = build_triage_graph(settings)

    # 1. Negation guard: "no damage, only need GST invoice copy" must route to ACCOUNTS, not WAREHOUSE/DAMAGED_GOODS
    res_neg = asyncio.run(
        graph.ainvoke(
            {
                "message_text": "No damage at all, only need my GST invoice copy",
                "enterprise_name": "Sun Pharma Store",
                "state_name": "Gujarat",
                "source_channel": "WHATSAPP_CUSTOM",
            }
        )
    )
    assert res_neg["issue_category"] == "GENERAL_INQUIRY"
    assert res_neg["department"] == "ACCOUNTS"
    assert res_neg["needs_clarification"] is False

    # 2. Ambiguous 1-2 word message triggers clarification branch cleanly on first turn
    res_clarify = asyncio.run(
        graph.ainvoke(
            {
                "message_text": "Help check",
                "enterprise_name": "Delta Distributors",
                "state_name": "Maharashtra",
                "source_channel": "WHATSAPP_CUSTOM",
                "clarification_count": 0,
            }
        )
    )
    assert res_clarify["needs_clarification"] is True
    assert "Invoice" in res_clarify["clarify_question"]

    # 3. Policy question containing "damaged goods" separates cleanly from live complaints
    pol = asyncio.run(classify_bot_intent("What is your policy for damaged goods replacement?", settings))
    assert pol["intent"] == "FAQ_POLICY_QUESTION"

    comp = asyncio.run(classify_bot_intent("My box arrived damaged today on invoice INV-88", settings))
    assert comp["intent"] == "DELIVERY_COMPLAINT"

    # 4. Multilingual synonym + typo fuzzy FAQ match
    faqs = [
        {
            "id": "faq-inv",
            "category": "BILLING",
            "language_code": "en",
            "question": "How do I get my GST invoice copy?",
            "keywords": ["gst", "invoice", "copy"],
            "answer_text": "Download from your email or reply with Invoice No.",
        }
    ]
    matched, score = match_best_faq_scored("gst bill kaise milega", faqs)
    assert matched is not None and matched["id"] == "faq-inv"
    assert score >= 4.0
