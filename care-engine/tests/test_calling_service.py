import asyncio
import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import httpx  # noqa: E402
from datetime import datetime, timezone
from app.calling_service import (  # noqa: E402
    build_dograh_run_url,
    build_dograh_trigger_url,
    build_simulated_outcome_payload,
    extract_payment_call_details,
    fetch_dograh_run_details,
    format_e164_phone,
    initiate_dograh_call,
    is_within_ist_hours,
    map_http_error_hint,
    normalize_call_disposition,
    resolve_voice_language,
)
from app.utils import (  # noqa: E402
    compute_available_call_slots,
    is_small_talk_greeting,
    match_best_faq as _match_best_faq,
)


def test_dograh_url_builder_and_phone_normalization():
    assert format_e164_phone("9730971586") == "+919730971586"
    assert format_e164_phone("09730971586") == "+919730971586"
    assert format_e164_phone("919730971586@c.us") == "+919730971586"

    uuid = "5660e09b-4f6c-40ce-baf6-8303bda581cd"
    assert (
        build_dograh_trigger_url("https://191-215-48-107.sslip.io", uuid, 1, "test")
        == f"https://191-215-48-107.sslip.io/api/v1/public/agent/test/{uuid}"
    )
    assert (
        build_dograh_trigger_url("https://191-215-48-107.sslip.io", uuid, 1, "production")
        == f"https://191-215-48-107.sslip.io/api/v1/public/agent/{uuid}"
    )
    assert (
        build_dograh_run_url("https://191-215-48-107.sslip.io", 1, 28)
        == "https://191-215-48-107.sslip.io/api/v1/workflow/1/runs/28"
    )


def test_voice_language_and_disposition_mapping():
    rules = {"maharashtra": "mr", "other": "hi"}
    assert resolve_voice_language("Maharashtra", rules) == ("mr", "Marathi")
    assert resolve_voice_language("Gujarat", {}) == ("gu", "Gujarati")
    assert resolve_voice_language("Assam", rules) == ("hi", "Hindi")

    assert normalize_call_disposition("CONFIRMED") == "YES_ARRIVED"
    assert normalize_call_disposition("", "2 cartons short in parcel") == "SHORTAGE_OR_DAMAGE"
    assert normalize_call_disposition("", "Material courier delayed") == "COURIER_DELAY"
    assert "Exotel KYC 403" in map_http_error_hint(400, "carrier err")
    assert "Rate" in map_http_error_hint(429, "limit") or "limit" in map_http_error_hint(429, "limit")


def test_dograh_trigger_and_302_redirect_poll(monkeypatch):
    calls = []

    class MockResp:
        def __init__(self, status_code, json_data=None, text="", is_success=True):
            self.status_code = status_code
            self._json = json_data or {}
            self.text = text
            self.content = b"ok" if (json_data is not None or text) else b""
            self.is_success = is_success

        def json(self):
            return self._json

    class MockAsyncClient:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, headers=None, json=None):
            calls.append(("POST", url, headers, json, self.kwargs.get("follow_redirects")))
            if "error-429" in str(json):
                return MockResp(429, {"detail": "Concurrent limit reached"}, "Concurrent limit reached", False)
            return MockResp(200, {"status": "initiated", "workflow_run_id": 28, "workflow_run_name": "WR-TEST-3997"}, "", True)

        async def get(self, url, headers=None, timeout=None):
            calls.append(("GET", url, headers, None, self.kwargs.get("follow_redirects")))
            if url.endswith("/runs/28"):
                return MockResp(
                    200,
                    {
                        "status": "completed",
                        "recording_url": "https://191-215-48-107.sslip.io/api/v1/download/rec-28",
                        "transcript_url": "https://191-215-48-107.sslip.io/api/v1/download/tx-28",
                        "gathered_context": {"call_disposition": "COURIER_DELAY"},
                        "cost_info": {"usd": 0.04},
                    },
                )
            return MockResp(200, text="Agent: Delivery check.\nVendor: Parcel delayed at hub.")

    monkeypatch.setattr(httpx, "AsyncClient", MockAsyncClient)

    ok_res = asyncio.run(
        initiate_dograh_call(
            base_url="https://191-215-48-107.sslip.io",
            trigger_uuid="5660e09b-4f6c-40ce-baf6-8303bda581cd",
            workflow_id=1,
            endpoint_mode="test",
            api_key="dograh_secret_key",
            phone_number="9730971586",
            customer_name="Sunrise Realty Hub",
            call_topic="Dispatch confirmation",
            language_label="Marathi",
            session_id="cb-1",
        )
    )
    assert ok_res["ok"] is True
    assert ok_res["provider"] == "DOGRAH"
    assert ok_res["workflow_run_id"] == 28
    assert calls[0][1].endswith("/api/v1/public/agent/test/5660e09b-4f6c-40ce-baf6-8303bda581cd")
    assert calls[0][2]["X-API-Key"] == "dograh_secret_key"
    assert calls[0][3]["phone_number"] == "+919730971586"
    assert calls[0][3]["initial_context"]["language"] == "Marathi"

    rate_res = asyncio.run(
        initiate_dograh_call(
            base_url="https://191-215-48-107.sslip.io",
            trigger_uuid="5660e09b-4f6c-40ce-baf6-8303bda581cd",
            workflow_id=1,
            endpoint_mode="production",
            api_key="dograh_secret_key",
            phone_number="9730971586",
            customer_name="error-429",
            call_topic="Dispatch confirmation",
            language_label="Hindi",
            session_id="cb-2",
        )
    )
    assert rate_res["ok"] is False
    assert rate_res["status_code"] == 429

    poll_res = asyncio.run(
        fetch_dograh_run_details(
            base_url="https://191-215-48-107.sslip.io",
            workflow_id=1,
            run_id=28,
            api_key="dograh_secret_key",
        )
    )
    assert poll_res["ok"] is True
    assert "Parcel delayed at hub" in poll_res["transcript_text"]
    assert poll_res["recording_url"].endswith("/rec-28")
    assert calls[2][4] is True  # follow_redirects=True enabled for 302 storage downloads


def test_dispatch_alert_quiet_hours_and_faq_matching():
    # DISPATCH_ALERT preserves Day 0 alert semantics instead of prematurely confirming delivery arrival
    sim = build_simulated_outcome_payload(
        enterprise_name="Apex Distributors",
        language_code="mr",
        trigger_reason="DISPATCH_ALERT",
        disposition="YES_ARRIVED",
        dispatch_nos="MDOC-101",
    )
    assert sim["call_disposition"] == "DISPATCH_NOTIFIED"

    # 06:00 UTC = 11:30 IST (within 10..19); 17:00 UTC = 22:30 IST (outside 10..19)
    assert is_within_ist_hours(10, 19, datetime(2026, 12, 22, 6, 0, tzinfo=timezone.utc)) is True
    assert is_within_ist_hours(10, 19, datetime(2026, 12, 22, 17, 0, tzinfo=timezone.utc)) is False

    faqs = [
        {
            "id": "faq-1",
            "question": "How do I get courier contact details?",
            "keywords": ["courier number", "transporter contact", "lr copy"],
            "answer_text": "You can call DTDC helpline on 1800-xxx-xxxx with your LR number.",
        }
    ]
    matched = _match_best_faq("Please share courier number and lr copy", faqs)
    assert matched is not None
    assert matched["id"] == "faq-1"
    assert _match_best_faq("random unrelated greeting", faqs) is None


def test_greeting_guard_and_call_slots():
    assert is_small_talk_greeting("Hi") is True
    assert is_small_talk_greeting("Namaste team!") is True
    assert is_small_talk_greeting("thanks") is True
    assert is_small_talk_greeting("menu") is True
    assert is_small_talk_greeting("नमस्ते") is True

    # Real lookups / complaints / 1-2 intents must NOT be treated as small talk
    assert is_small_talk_greeting("1") is False
    assert is_small_talk_greeting("2") is False
    assert is_small_talk_greeting("order status") is False
    assert is_small_talk_greeting("hi 2 items broken in carton") is False
    assert is_small_talk_greeting("payment issue") is False

    assert compute_available_call_slots(3, 0) == 3
    assert compute_available_call_slots(3, 2) == 1
    assert compute_available_call_slots(3, 5) == 0
    assert compute_available_call_slots(0, 0) == 1


def test_payment_calling_dispositions_extraction_and_simulation():
    assert normalize_call_disposition("ALREADY_PAID_UTR") == "ALREADY_PAID_UTR"
    assert normalize_call_disposition("", "I will pay tomorrow NEFT") == "WILL_PAY_PTP"
    assert normalize_call_disposition("", "We already paid UTR9988776655 yesterday") == "ALREADY_PAID_UTR"
    assert normalize_call_disposition("", "Wrong rate in invoice need credit note") == "BILLING_DISPUTE"

    now_ref = datetime(2026, 12, 24, 9, 0, tzinfo=timezone.utc)
    det_utr = extract_payment_call_details("Already transferred UTR 884920192833 yesterday", now_utc=now_ref)
    assert det_utr["utr_number"] == "884920192833"

    det_ptp = extract_payment_call_details("Will pay tomorrow via RTGS", now_utc=now_ref)
    assert det_ptp["promise_to_pay_date"] == "2026-12-25"

    sim_ptp = build_simulated_outcome_payload(
        enterprise_name="Patel Traders",
        language_code="gu",
        trigger_reason="PAYMENT_UNPAID",
        disposition="WILL_PAY_PTP",
        dispatch_nos="INV-2026-102",
    )
    assert sim_ptp["call_disposition"] == "WILL_PAY_PTP"
    assert sim_ptp["call_status"] == "COMPLETED"

    sim_dispute = build_simulated_outcome_payload(
        enterprise_name="Patel Traders",
        language_code="gu",
        trigger_reason="PAYMENT_UNPAID",
        disposition="BILLING_DISPUTE",
        dispatch_nos="INV-2026-102",
    )
    assert sim_dispute["call_disposition"] == "BILLING_DISPUTE"


def test_payment_unpaid_reminder_rendering():
    from app.utils import render_payment_unpaid_reminder, render_payment_paid_message

    inv = {
        "enterprise_name": "Sai Traders",
        "rmf_code": "RMF-1024",
        "invoice_no": "INV-909",
        "balance_due": 14500,
        "paid_amount": 14500,
        "promise_to_pay_date": "2026-12-26",
        "collected_utr": "UTR998811",
    }
    rem = render_payment_unpaid_reminder(inv)
    assert "Sai Traders" in rem
    assert "INV-909" in rem
    assert "14,500.00" in rem
    assert "2026-12-26" in rem
    paid_msg = render_payment_paid_message("", inv)
    assert "INV-909" in paid_msg
    assert "14,500.00" in paid_msg


def test_webhook_gathered_context_and_rich_initial_context(monkeypatch):
    from app.utils import extract_webhook_call_disposition

    best_disp, merged = extract_webhook_call_disposition(
        call_disposition=None,
        outcome=None,
        call_status="COMPLETED",
        raw_payload={"gathered_context": {"call_disposition": "ALREADY_PAID_UTR", "utr_number": "UTR778899"}},
        gathered_context={"concern_summary": "Paid via NEFT yesterday"},
    )
    assert best_disp == "ALREADY_PAID_UTR"
    assert merged["utr_number"] == "UTR778899"
    assert merged["concern_summary"] == "Paid via NEFT yesterday"

    captured = []

    class MockResp:
        status_code = 200
        is_success = True
        content = b"{}"
        text = "{}"
        def json(self):
            return {"status": "initiated", "workflow_run_id": 91, "workflow_run_name": "WR-91"}

    class MockClient:
        def __init__(self, **kwargs):
            pass
        async def __aenter__(self):
            return self
        async def __aexit__(self, *args):
            return False
        async def post(self, url, headers=None, json=None):
            captured.append(json)
            return MockResp()

    monkeypatch.setattr(httpx, "AsyncClient", MockClient)
    res = asyncio.run(
        initiate_dograh_call(
            base_url="https://191-215-48-107.sslip.io",
            trigger_uuid="5660e09b-4f6c-40ce-baf6-8303bda581cd",
            workflow_id=1,
            endpoint_mode="test",
            api_key="dograh_secret_key",
            phone_number="9730971586",
            customer_name="Patel Traders",
            call_topic="Payment reminder",
            language_label="Hindi",
            session_id="cb-call-1",
            company_name="Riyansh Ops",
            order_id="INV-707",
            callback_mode="PAYMENT_UNPAID",
            previous_call_history="WA(INBOUND): Kal bhej dunga",
            extra_context={"amount": "14500.0", "state": "Gujarat", "rmf_code": "RMF-707"},
        )
    )
    assert res["ok"] is True
    ctx = captured[0]["initial_context"]
    assert ctx["company_name"] == "Riyansh Ops"
    assert ctx["order_id"] == "INV-707"
    assert ctx["callback_mode"] == "PAYMENT_UNPAID"
    assert ctx["amount"] == "14500.0"
    assert ctx["state"] == "Gujarat"
    assert ctx["rmf_code"] == "RMF-707"
    assert "Kal bhej dunga" in ctx["previous_call_history"]
    assert res["sent_payload"]["initial_context"]["order_id"] == "INV-707"

    # Missing API key in test/production fails loudly instead of silently simulating
    no_key_res = asyncio.run(
        initiate_dograh_call(
            base_url="https://dograh.example.com",
            trigger_uuid="uuid-1",
            workflow_id=1,
            endpoint_mode="test",
            api_key="",
            phone_number="9730971586",
            customer_name="Patel Traders",
            call_topic="Payment reminder",
            language_label="Hindi",
            session_id="cb-call-2",
            order_id="INV-708",
        )
    )
    assert no_key_res["ok"] is False
    assert no_key_res["status_code"] == 400
    assert "DOGRAH_API_KEY" in no_key_res["error"]
    assert no_key_res["sent_payload"]["initial_context"]["order_id"] == "INV-708"

    # Explicit simulator mode simulates cleanly even without API key or base_url
    sim_res = asyncio.run(
        initiate_dograh_call(
            base_url="",
            trigger_uuid="",
            workflow_id=1,
            endpoint_mode="simulator",
            api_key="",
            phone_number="9730971586",
            customer_name="Patel Traders",
            call_topic="Payment reminder",
            language_label="Hindi",
            session_id="cb-call-3",
            order_id="INV-709",
        )
    )
    assert sim_res["ok"] is True
    assert sim_res["provider"] == "SIMULATOR"
    assert sim_res["sent_payload"]["initial_context"]["order_id"] == "INV-709"

    # Workflow UUID fallback: if /agent/test/<uuid> returns 404, retries /agent/test/workflow/<uuid>
    wf_calls = []

    class WfFallbackClient:
        def __init__(self, **kwargs):
            pass
        async def __aenter__(self):
            return self
        async def __aexit__(self, *args):
            return False
        async def post(self, url, headers=None, json=None):
            wf_calls.append(url)
            if "/workflow/" in url:
                return MockResp()
            class NotFoundResp:
                status_code = 404
                is_success = False
                content = b'{"detail":"not found"}'
                text = '{"detail":"not found"}'
                def json(self):
                    return {"detail": "not found"}
            return NotFoundResp()

    monkeypatch.setattr(httpx, "AsyncClient", WfFallbackClient)
    wf_res = asyncio.run(
        initiate_dograh_call(
            base_url="https://191-215-48-107.sslip.io",
            trigger_uuid="058d4bce-1a3b-57df-849f-a50d2388572d",
            workflow_id=1,
            endpoint_mode="test",
            api_key="dograh_secret_key",
            phone_number="9730971586",
            customer_name="Patel Traders",
            call_topic="Payment reminder",
            language_label="Hindi",
            session_id="cb-call-4",
        )
    )
    assert wf_res["ok"] is True
    assert len(wf_calls) == 2
    assert wf_calls[0].endswith("/api/v1/public/agent/test/058d4bce-1a3b-57df-849f-a50d2388572d")
    assert wf_calls[1].endswith("/api/v1/public/agent/test/workflow/058d4bce-1a3b-57df-849f-a50d2388572d")
    assert wf_res["sent_url"].endswith("/api/v1/public/agent/test/workflow/058d4bce-1a3b-57df-849f-a50d2388572d")
