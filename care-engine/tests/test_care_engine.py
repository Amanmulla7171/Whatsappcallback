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


def test_chatbot_router_end_to_end_all_modes(monkeypatch):
    import types
    import uuid

    try:
        import psycopg  # noqa: F401
    except ModuleNotFoundError:
        pg = types.ModuleType("psycopg")
        pg.Connection = object
        pg_rows = types.ModuleType("psycopg.rows")
        pg_types = types.ModuleType("psycopg.types")
        pg_json = types.ModuleType("psycopg.types.json")
        pg_pool = types.ModuleType("psycopg_pool")
        pg_rows.dict_row = object()
        pg_json.Jsonb = lambda x: x
        pg_pool.ConnectionPool = object
        monkeypatch.setitem(sys.modules, "psycopg", pg)
        monkeypatch.setitem(sys.modules, "psycopg.rows", pg_rows)
        monkeypatch.setitem(sys.modules, "psycopg.types", pg_types)
        monkeypatch.setitem(sys.modules, "psycopg.types.json", pg_json)
        monkeypatch.setitem(sys.modules, "psycopg_pool", pg_pool)

    import app.main as main_mod
    from app.main import ChatbotQueryRequest, resolve_whatsapp_chatbot

    tenant_uuid = str(uuid.uuid4())
    group_uuid = str(uuid.uuid4())
    faq_uuid = str(uuid.uuid4())
    ticket_uuid = str(uuid.uuid4())

    sample_group = {
        "id": group_uuid,
        "enterprise_name": "Sunrise Traders",
        "dispatch_nos": "DSP-901",
        "invoice_nos": "INV-901",
        "courier_names": "DTDC",
        "status": "PENDING",
        "followup_stage": "DAY_3_SENT",
        "billing_date": datetime(2026, 12, 20, tzinfo=timezone.utc),
        "whatsapp_no": "919876543210",
        "state": "Maharashtra",
    }
    sample_faqs = [
        {
            "id": faq_uuid,
            "category": "RETURNS",
            "language_code": "en",
            "question": "What is your damaged goods policy?",
            "keywords": ["policy", "damaged", "replacement", "claim"],
            "answer_text": "Share damage photo + invoice within 48 hours for replacement.",
        }
    ]
    state_box = {"active_ticket": None, "triage_calls": []}

    class FakeResult:
        def __init__(self, row=None, rows=None):
            self._row = row
            self._rows = rows or ([] if row is None else [row])

        def fetchone(self):
            return self._row

        def fetchall(self):
            return self._rows

    class FakeConn:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def commit(self):
            return None

        def execute(self, sql, params=None):
            low = " ".join(sql.split()).lower()
            if "from cb_tenants" in low:
                return FakeResult(row={"id": tenant_uuid})
            if "from cb_vendor_groups" in low:
                return FakeResult(row=sample_group)
            if "select * from cb_support_tickets" in low:
                return FakeResult(row=state_box["active_ticket"])
            if "from cb_message_logs" in low:
                return FakeResult(rows=[{"direction": "INBOUND", "message_body": "Hi"}])
            if "from cb_faqs" in low:
                return FakeResult(rows=sample_faqs)
            if "from cb_payment_invoices" in low:
                return FakeResult(row={"id": str(uuid.uuid4()), "invoice_no": "INV-901", "enterprise_name": "Sunrise Traders", "total_amount": 45000, "balance_due": 45000})
            return FakeResult(row=None, rows=[])

    class FakeDb:
        def connection(self):
            return FakeConn()

    async def fake_triage(req):
        state_box["triage_calls"].append(req.model_dump())
        return {
            "ok": True,
            "confidence": 0.91,
            "alertSent": True,
            "ticket": {
                "id": ticket_uuid,
                "ticket_number": "TKT-20261224-1001",
                "department": "WAREHOUSE",
                "priority": "URGENT",
                "suggested_reply": "We logged your damaged parcel with Warehouse.",
            },
        }

    monkeypatch.setattr(main_mod, "db", FakeDb())
    monkeypatch.setattr(main_mod, "settings", _test_settings())
    monkeypatch.setattr(main_mod, "triage_issue", fake_triage)

    # 1. Greeting Bot
    r_greet = asyncio.run(resolve_whatsapp_chatbot(ChatbotQueryRequest(whatsapp_no="919876543210", message_text="Namaste")))
    assert r_greet["mode"] == "GREETING_BOT"
    assert r_greet["escalated"] is False
    assert len(r_greet["replyButtons"]) == 2

    # 2. Live Dispatch Status Bot
    r_status = asyncio.run(resolve_whatsapp_chatbot(ChatbotQueryRequest(whatsapp_no="919876543210", message_text="order status")))
    assert r_status["mode"] == "ORDER_STATUS_BOT"
    assert "DSP-901" in r_status["replyText"]

    # 3. FAQ Policy Match Bot + Helpful Button
    r_faq = asyncio.run(resolve_whatsapp_chatbot(ChatbotQueryRequest(whatsapp_no="919876543210", message_text="What is your damaged goods policy?")))
    assert r_faq["mode"] == "FAQ_BOT"
    assert r_faq["escalated"] is False
    assert r_faq["faqId"] == faq_uuid

    r_helpful = asyncio.run(
        resolve_whatsapp_chatbot(ChatbotQueryRequest(whatsapp_no="919876543210", message_text="Helpful", button_payload=f"FAQ_HELPFUL:{faq_uuid}"))
    )
    assert r_helpful["mode"] == "FAQ_FEEDBACK"

    # 4. Real Delivery Damage Complaint -> Escalates to Care Triage
    r_esc = asyncio.run(resolve_whatsapp_chatbot(ChatbotQueryRequest(whatsapp_no="919876543210", message_text="2 cartons arrived broken and leaking")))
    assert r_esc["mode"] == "CARE_ESCALATION"
    assert r_esc["escalated"] is True
    assert r_esc["ticket"]["ticket_number"] == "TKT-20261224-1001"
    assert len(state_box["triage_calls"]) == 1

    # 5. Human Handover Mute Guard (only mutes AFTER a human agent sets human_takeover_until)
    state_box["active_ticket"] = {
        "id": ticket_uuid,
        "clarification_count": 0,
        "human_takeover_until": None,
    }
    r_before_agent = asyncio.run(resolve_whatsapp_chatbot(ChatbotQueryRequest(whatsapp_no="919876543210", message_text="What is your damaged goods policy?")))
    assert r_before_agent["mode"] == "FAQ_BOT"

    state_box["active_ticket"] = {
        "id": ticket_uuid,
        "clarification_count": 0,
        "human_takeover_until": datetime.now(timezone.utc) + timedelta(hours=6),
    }
    r_mute = asyncio.run(resolve_whatsapp_chatbot(ChatbotQueryRequest(whatsapp_no="919876543210", message_text="Okay thanks when can we expect update?")))
    assert r_mute["mode"] == "HUMAN_HANDOVER_MUTED"
    assert r_mute["replyText"] == ""

    # 6. CSAT Yes / Reopen buttons
    r_csat_ok = asyncio.run(resolve_whatsapp_chatbot(ChatbotQueryRequest(whatsapp_no="919876543210", message_text="Yes", button_payload=f"CSAT_YES:{ticket_uuid}")))
    assert r_csat_ok["mode"] == "CSAT_RECORDED"
    r_csat_re = asyncio.run(resolve_whatsapp_chatbot(ChatbotQueryRequest(whatsapp_no="919876543210", message_text="No", button_payload=f"CSAT_REOPEN:{ticket_uuid}")))
    assert r_csat_re["mode"] == "CSAT_REOPENED"

    # 7. Auto-Link Inbound WhatsApp UTR Payment Reference
    r_utr = asyncio.run(
        resolve_whatsapp_chatbot(
            ChatbotQueryRequest(whatsapp_no="919876543210", message_text="Already paid NEFT UTR 884920192833 for INV-901")
        )
    )
    assert r_utr["mode"] == "PAYMENT_UTR_LOGGED"
    assert r_utr["utrNumber"] == "884920192833"
    assert r_utr["invoiceNo"] == "INV-901"
