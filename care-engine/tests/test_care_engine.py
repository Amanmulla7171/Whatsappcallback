import asyncio
import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from datetime import datetime, timedelta, timezone
from app.config import CareSettings  # noqa: E402
from app.triage_graph import _detect_language, build_triage_graph  # noqa: E402
from app.utils import care_window_status as _care_window_status, compute_sla_due  # noqa: E402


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
