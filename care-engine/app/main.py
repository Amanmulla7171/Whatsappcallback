from __future__ import annotations

import asyncio
import logging
import random
import re
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

from .calling_service import (
    build_simulated_outcome_payload,
    extract_payment_call_details,
    fetch_dograh_run_details,
    format_e164_phone,
    initiate_dograh_call,
    is_within_ist_hours,
    normalize_call_disposition,
    resolve_voice_language,
)
from .config import CareSettings, load_settings
from .db import CareDatabase
from .triage_graph import _detect_language, build_triage_graph, classify_bot_intent
from .utils import care_window_status as _care_window_status
from .utils import compute_available_call_slots as _compute_available_call_slots
from .utils import compute_sla_due as _compute_sla_due
from .utils import is_small_talk_greeting as _is_small_talk_greeting
from .utils import match_best_faq as _match_best_faq
from .utils import render_payment_paid_message as _render_payment_paid_message
from .utils import render_payment_unpaid_reminder as _render_payment_unpaid_reminder
from .utils import extract_webhook_call_disposition as _extract_webhook_call_disposition
from .utils import match_best_faq_scored as _match_best_faq_scored
from .zero_orders import fetch_zero_order_franchisees

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger("cb_care.api")

settings: CareSettings = load_settings()
db = CareDatabase(settings)
triage_graph = build_triage_graph(settings)
_background_tasks: set[asyncio.Task[Any]] = set()


async def _send_via_gateway(
    *,
    phone_or_chat_id: str,
    text: str,
    is_support_alert: bool = False,
    use_template_if_expired: bool = False,
    buttons: list[dict[str, str]] | None = None,
    template_name: str | None = None,
    template_params: list[str] | None = None,
) -> dict[str, Any]:
    headers: dict[str, str] = {"Content-Type": "application/json"}
    if settings.gateway_api_key:
        headers["X-API-Key"] = settings.gateway_api_key
    if settings.internal_service_secret:
        headers["X-Internal-Token"] = settings.internal_service_secret

    use_tmpl = use_template_if_expired or bool(template_name)
    endpoint = "/api/messages/send-template" if use_tmpl else "/api/messages/send"
    body: dict[str, Any] = (
        {
            "chatId": phone_or_chat_id,
            "templateName": template_name or settings.support_alert_template_name,
            "languageCode": "en",
            "fallbackText": text,
            "params": template_params if template_params is not None else [text],
        }
        if use_tmpl
        else {
            "chatId": phone_or_chat_id,
            "text": text,
            "isSupportAlert": is_support_alert,
            **({"buttons": buttons} if buttons else {}),
        }
    )

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(f"{settings.gateway_base_url}{endpoint}", headers=headers, json=body)
            data = resp.json() if resp.content else {}
            return {"ok": resp.is_success, "status": resp.status_code, "data": data}
    except Exception as exc:
        logger.warning("Gateway send failed (%s): %s", endpoint, exc)
        return {"ok": False, "status": 0, "error": str(exc)}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        db.open()
        db.apply_migrations()
    except Exception as exc:
        logger.warning("Startup DB/migration step deferred: %s", exc)
    yield
    db.close()


app = FastAPI(title="CB Customer Care & LangGraph Triage Engine", version="2.0.0", lifespan=lifespan)


@app.middleware("http")
async def verify_internal_service_token(request: Request, call_next):
    if request.url.path != "/health" and settings.internal_service_secret:
        provided = (request.headers.get("x-internal-token") or "").strip()
        if not provided or not secrets.compare_digest(provided, settings.internal_service_secret):
            return JSONResponse(status_code=401, content={"ok": False, "detail": "Unauthorized internal service call"})
    return await call_next(request)


def _allowed_states_from_request(request: Request) -> list[str]:
    raw = (request.headers.get("x-allowed-states") or "").strip()
    if not raw:
        return []
    return [s.strip().lower() for s in raw.split(",") if s.strip()]


class TriageRequest(BaseModel):
    tenant_slug: str = "default-client"
    group_id: str | None = None
    call_log_id: str | None = None
    rmf_code: str | None = None
    enterprise_name: str | None = None
    whatsapp_no: str | None = None
    state: str | None = None
    city: str | None = None
    distributor_name: str | None = None
    courier_names: str | None = None
    total_amount: float = 0.0
    source_channel: str = "WHATSAPP_CUSTOM"
    message_text: str = Field(..., min_length=1)
    conversation_history: list[str] = Field(default_factory=list)
    has_media: bool = False
    media_id: str | None = None
    media_type: str | None = None
    media_filename: str | None = None
    clarification_count: int = 0
    notify_department: bool = True


class TicketReplyRequest(BaseModel):
    tenant_slug: str = "default-client"
    message: str = Field(..., min_length=1)
    actor: str = "Support Agent"
    next_status: str | None = "WAITING_VENDOR"
    force_template: bool = False
    human_takeover_hours: int = Field(default=12, ge=0, le=72)


class TicketPatchRequest(BaseModel):
    tenant_slug: str = "default-client"
    status: str | None = None
    department: str | None = None
    priority: str | None = None
    assigned_agent: str | None = None
    resolution_code: str | None = None
    note: str | None = None
    actor: str = "Support Agent"
    sync_group_yes: bool = False
    send_csat: bool = False


class InternalNoteRequest(BaseModel):
    tenant_slug: str = "default-client"
    note: str = Field(..., min_length=1)
    actor: str = "Support Agent"


class ViewingRequest(BaseModel):
    tenant_slug: str = "default-client"
    actor: str = Field(..., min_length=1)


class AutoAssignRequest(BaseModel):
    tenant_slug: str = "default-client"
    department: str = "ALL"
    limit: int = Field(default=50, ge=1, le=200)


class MacroUpsertRequest(BaseModel):
    tenant_slug: str = "default-client"
    id: str | None = None
    title: str = Field(..., min_length=2)
    department: str = "ALL"
    language_code: str = "en"
    body_text: str = Field(..., min_length=2)
    resolution_code: str | None = None
    is_active: bool = True


class ItemPatchRequest(BaseModel):
    tenant_slug: str = "default-client"
    item_status: str = Field(..., pattern="^(PENDING|ARRIVED|SHORT|DAMAGED|WRONG_ITEM)$")
    issue_qty: float = 0.0
    issue_note: str = ""
    ticket_id: str | None = None
    actor: str = "Warehouse Agent"


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "ok": True,
        "service": "cb-care-engine",
        "databaseConnected": db.ping(),
        "llmConfigured": bool(settings.llm_api_key),
        "llmModel": settings.llm_model if settings.llm_api_key else "rule-fallback-v1",
    }


def _db_load_triage_context(req: TriageRequest) -> tuple[dict[str, Any], dict[str, Any] | None]:
    with db.connection() as conn:
        tenant = conn.execute(
            "SELECT id, support_whatsapp_no, department_contacts_json FROM cb_tenants WHERE tenant_slug = %s LIMIT 1",
            (req.tenant_slug,),
        ).fetchone()
        if not tenant:
            raise HTTPException(status_code=404, detail=f"Tenant not found: {req.tenant_slug}")

        group_row = None
        if req.group_id:
            group_row = conn.execute(
                """
                SELECT id, rmf_code, enterprise_name, whatsapp_no, state, city, distributor_name, courier_names, total_amount, status
                FROM cb_vendor_groups
                WHERE id = %s::uuid AND tenant_id = %s::uuid
                LIMIT 1
                """,
                (req.group_id, tenant["id"]),
            ).fetchone()
        elif req.whatsapp_no:
            digits = "".join(ch for ch in req.whatsapp_no if ch.isdigit())
            if digits:
                group_row = conn.execute(
                    """
                    SELECT id, rmf_code, enterprise_name, whatsapp_no, state, city, distributor_name, courier_names, total_amount, status
                    FROM cb_vendor_groups
                    WHERE tenant_id = %s::uuid
                      AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') = %s
                    ORDER BY billing_date DESC, created_at DESC
                    LIMIT 1
                    """,
                    (tenant["id"], digits),
                ).fetchone()
        return tenant, group_row


def _db_persist_triage_ticket(
    *,
    req: TriageRequest,
    tenant_id: Any,
    resolved_group_id: Any,
    rmf_code: str,
    enterprise_name: str,
    whatsapp_no: str,
    state_name: str,
    city_name: str,
    distributor_name: str,
    category: str,
    department: str,
    priority: str,
    lang: str,
    is_partial: bool,
    ai_summary: str,
    suggested_reply: str,
    triage_mode: str,
    llm_model: str,
    tokens_used: int,
    latency_ms: int,
    quoted_excerpt: str,
    sla_due: datetime,
) -> tuple[dict[str, Any], bool]:
    with db.connection() as conn:
        existing = None
        if resolved_group_id:
            existing = conn.execute(
                """
                SELECT * FROM cb_support_tickets
                WHERE tenant_id = %s::uuid
                  AND group_id = %s::uuid
                  AND status IN ('OPEN', 'IN_PROGRESS', 'WAITING_VENDOR')
                  AND created_at > NOW() - INTERVAL '24 hours'
                ORDER BY created_at DESC
                LIMIT 1
                """,
                (tenant_id, resolved_group_id),
            ).fetchone()
        if not existing:
            digits = "".join(ch for ch in str(whatsapp_no or "") if ch.isdigit())
            if len(digits) >= 10:
                existing = conn.execute(
                    """
                    SELECT * FROM cb_support_tickets
                    WHERE tenant_id = %s::uuid
                      AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                      AND status IN ('OPEN', 'IN_PROGRESS', 'WAITING_VENDOR')
                      AND created_at > NOW() - INTERVAL '24 hours'
                    ORDER BY created_at DESC
                    LIMIT 1
                    """,
                    (tenant_id, digits[-10:]),
                ).fetchone()

        media_entry = (
            [{"mediaId": req.media_id, "mediaType": req.media_type or "file", "mediaFilename": req.media_filename}]
            if req.media_id
            else []
        )
        deduplicated = False
        dept_changed = False
        if existing:
            deduplicated = True
            prev_dept = str(existing.get("department") or "SUPPORT").upper()
            new_dept = department
            if prev_dept in ("SUPPORT", "LOGISTICS") and new_dept == "WAREHOUSE":
                dept_changed = True
            elif prev_dept == "SUPPORT" and new_dept != "SUPPORT":
                dept_changed = True
            else:
                new_dept = prev_dept
            new_cat = category if (dept_changed or existing.get("issue_category") == "GENERAL_INQUIRY") else existing.get("issue_category")
            ticket = conn.execute(
                """
                UPDATE cb_support_tickets
                SET
                  department = %s,
                  issue_category = %s,
                  priority = CASE
                    WHEN %s = 'URGENT' THEN 'URGENT'
                    WHEN %s = 'HIGH' AND priority IN ('LOW', 'MEDIUM') THEN 'HIGH'
                    ELSE priority
                  END,
                  ai_summary = %s,
                  original_message = COALESCE(original_message, '') || E'\\n' || %s,
                  media_urls_json = COALESCE(media_urls_json, '[]'::jsonb) || %s::jsonb,
                  updated_at = NOW()
                WHERE id = %s::uuid
                RETURNING *
                """,
                (new_dept, new_cat, priority, priority, ai_summary, req.message_text.strip(), Jsonb(media_entry), existing["id"]),
            ).fetchone()
        else:
            ticket_num = f"TKT-{datetime.now(timezone.utc).strftime('%Y%m%d')}-{random.randint(1000, 9999)}"
            ticket = conn.execute(
                """
                INSERT INTO cb_support_tickets (
                  tenant_id, ticket_number, group_id, call_log_id, rmf_code, enterprise_name, whatsapp_no,
                  state, city, distributor_name, source_channel, issue_category, department,
                  priority, status, language_code, original_message, ai_summary, suggested_reply,
                  triage_mode, sla_due_at, human_takeover_until, media_urls_json
                )
                VALUES (
                  %s::uuid, %s, %s::uuid, %s::uuid, %s, %s, %s,
                  %s, %s, %s, %s, %s, %s,
                  %s, 'OPEN', %s, %s, %s, %s,
                  %s, %s, NULL, %s::jsonb
                )
                RETURNING *
                """,
                (
                    tenant_id,
                    ticket_num,
                    resolved_group_id,
                    req.call_log_id,
                    rmf_code,
                    enterprise_name,
                    whatsapp_no,
                    state_name,
                    city_name,
                    distributor_name,
                    req.source_channel,
                    category,
                    department,
                    priority,
                    lang,
                    req.message_text.strip(),
                    ai_summary,
                    suggested_reply,
                    triage_mode,
                    sla_due,
                    Jsonb(media_entry),
                ),
            ).fetchone()

        assert ticket is not None
        conn.execute(
            """
            INSERT INTO cb_ticket_events (
              ticket_id, tenant_id, event_type, actor, body, llm_model, tokens_used, latency_ms, metadata_json
            )
            VALUES (%s::uuid, %s::uuid, 'AI_TRIAGE', 'care-engine', %s, %s, %s, %s, %s)
            """,
            (
                ticket["id"],
                tenant_id,
                ai_summary,
                llm_model,
                tokens_used,
                latency_ms,
                Jsonb(
                    {
                        "category": category,
                        "department": department,
                        "priority": priority,
                        "is_partial": is_partial,
                        "triage_mode": triage_mode,
                        "deduplicated": deduplicated,
                        "recent_conversation": (req.conversation_history or [])[-5:],
                    }
                ),
            ),
        )

        if resolved_group_id:
            conn.execute(
                """
                UPDATE cb_vendor_groups
                SET
                  quoted_status_note = %s,
                  status = CASE WHEN %s = TRUE AND status IN ('PENDING', 'NO', 'NO_REPLY') THEN 'PARTIAL_ISSUE' ELSE status END,
                  support_reason = COALESCE(NULLIF(support_reason, ''), %s),
                  updated_at = NOW()
                WHERE id = %s::uuid
                """,
                (quoted_excerpt, is_partial, f"{department}:{category}", resolved_group_id),
            )
        conn.commit()
        return ticket, deduplicated


def _db_mark_ticket_dept_notified(ticket_id: Any) -> None:
    with db.connection() as conn:
        conn.execute(
            "UPDATE cb_support_tickets SET department_notified_at = NOW() WHERE id = %s::uuid",
            (ticket_id,),
        )
        conn.commit()


@app.post("/api/care/triage")
async def triage_issue(req: TriageRequest) -> dict[str, Any]:
    tenant, group_row = await asyncio.to_thread(_db_load_triage_context, req)

    enterprise_name = (group_row or {}).get("enterprise_name") or req.enterprise_name or "Unknown Vendor"
    rmf_code = (group_row or {}).get("rmf_code") or req.rmf_code or ""
    state_name = (group_row or {}).get("state") or req.state or ""
    city_name = (group_row or {}).get("city") or req.city or ""
    distributor_name = (group_row or {}).get("distributor_name") or req.distributor_name or ""
    courier_names = (group_row or {}).get("courier_names") or req.courier_names or ""
    whatsapp_no = (group_row or {}).get("whatsapp_no") or req.whatsapp_no or ""
    total_amount = float((group_row or {}).get("total_amount") or req.total_amount or 0)
    resolved_group_id = (group_row or {}).get("id")

    graph_out = await triage_graph.ainvoke(
        {
            "message_text": req.message_text,
            "enterprise_name": enterprise_name,
            "rmf_code": rmf_code,
            "state_name": state_name,
            "courier_names": courier_names,
            "total_amount": total_amount,
            "source_channel": req.source_channel,
            "conversation_history": req.conversation_history,
            "has_media": req.has_media,
            "clarification_count": req.clarification_count,
        }
    )

    category = graph_out["issue_category"]
    department = graph_out["department"]
    priority = graph_out["priority"]
    lang = graph_out["language_code"]
    is_partial = bool(graph_out.get("is_partial_delivery"))
    ai_summary = graph_out["ai_summary"]
    suggested_reply = graph_out["suggested_reply"]
    triage_mode = graph_out["triage_mode"]
    llm_model = graph_out["llm_model"]
    tokens_used = int(graph_out.get("tokens_used") or 0)
    latency_ms = int(graph_out.get("latency_ms") or 1)
    quoted_excerpt = f'"{req.message_text.strip()[:160]}"'
    sla_due = _compute_sla_due(priority)

    ticket, deduplicated = await asyncio.to_thread(
        _db_persist_triage_ticket,
        req=req,
        tenant_id=tenant["id"],
        resolved_group_id=resolved_group_id,
        rmf_code=rmf_code,
        enterprise_name=enterprise_name,
        whatsapp_no=whatsapp_no,
        state_name=state_name,
        city_name=city_name,
        distributor_name=distributor_name,
        category=category,
        department=department,
        priority=priority,
        lang=lang,
        is_partial=is_partial,
        ai_summary=ai_summary,
        suggested_reply=suggested_reply,
        triage_mode=triage_mode,
        llm_model=llm_model,
        tokens_used=tokens_used,
        latency_ms=latency_ms,
        quoted_excerpt=quoted_excerpt,
        sla_due=sla_due,
    )

    alert_sent = False
    should_notify = bool(req.notify_department and (not deduplicated or ticket.get("department") == department))
    if req.notify_department and not deduplicated:
        dept_contacts = tenant.get("department_contacts_json") or {}
        target_phone = str(dept_contacts.get(department) or tenant.get("support_whatsapp_no") or "").strip()
        digits = "".join(ch for ch in target_phone if ch.isdigit())
        if len(digits) >= 10:
            if len(digits) == 10:
                digits = f"91{digits}"
            alert_text = (
                f"🎫 *Customer Care Ticket {ticket['ticket_number']} [{priority}]*\n"
                f"🏷️ *Dept:* {department} | *Issue:* {category}\n"
                f"🏢 *Vendor:* {enterprise_name} ({rmf_code or '-'})\n"
                f"📍 *Location:* {city_name or '-'}, {state_name or '-'}\n"
                f"💬 *Quoted:* {quoted_excerpt}\n"
                f"📝 *Summary:* {ai_summary}"
            )
            send_res = await _send_via_gateway(
                phone_or_chat_id=f"{digits}@c.us",
                text=alert_text,
                is_support_alert=True,
                use_template_if_expired=True,
            )
            alert_sent = bool(send_res.get("ok"))
            if alert_sent:
                await asyncio.to_thread(_db_mark_ticket_dept_notified, ticket["id"])

    return {
        "ok": True,
        "deduplicated": deduplicated,
        "alertSent": alert_sent,
        "confidence": graph_out.get("confidence", 0.85),
        "extractedItems": graph_out.get("extracted_items") or [],
        "retriesUsed": int(graph_out.get("retries_used") or 0),
        "ticket": ticket,
    }


@app.get("/api/care/tickets")
def list_tickets(
    tenant_slug: str = "default-client",
    department: str = "ALL",
    status: str = "ALL",
    priority: str = "ALL",
    state: str = "ALL",
    city: str = "ALL",
    sla_breached: str = "ALL",
    assigned_agent: str = "ALL",
    search: str = "",
    limit: int = Query(default=100, ge=1, le=500),
) -> dict[str, Any]:
    with db.connection() as conn:
        tenant = conn.execute(
            "SELECT id FROM cb_tenants WHERE tenant_slug = %s LIMIT 1", (tenant_slug,)
        ).fetchone()
        if not tenant:
            raise HTTPException(status_code=404, detail=f"Tenant not found: {tenant_slug}")

        stats = conn.execute(
            """
            SELECT
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'OPEN')::int AS open_count,
              COUNT(*) FILTER (WHERE status = 'IN_PROGRESS')::int AS in_progress_count,
              COUNT(*) FILTER (WHERE status = 'WAITING_VENDOR')::int AS waiting_vendor_count,
              COUNT(*) FILTER (WHERE status IN ('RESOLVED', 'CLOSED'))::int AS resolved_count,
              COUNT(*) FILTER (WHERE priority = 'URGENT' AND status IN ('OPEN', 'IN_PROGRESS'))::int AS urgent_open_count,
              COUNT(*) FILTER (WHERE sla_breached = TRUE AND status IN ('OPEN', 'IN_PROGRESS', 'WAITING_VENDOR'))::int AS sla_breached_count,
              COUNT(*) FILTER (WHERE department = 'LOGISTICS' AND status NOT IN ('RESOLVED', 'CLOSED'))::int AS logistics_open,
              COUNT(*) FILTER (WHERE department = 'WAREHOUSE' AND status NOT IN ('RESOLVED', 'CLOSED'))::int AS warehouse_open,
              COUNT(*) FILTER (WHERE department = 'SUPPORT' AND status NOT IN ('RESOLVED', 'CLOSED'))::int AS support_open,
              COUNT(*) FILTER (WHERE department = 'ACCOUNTS' AND status NOT IN ('RESOLVED', 'CLOSED'))::int AS accounts_open,
              COUNT(*) FILTER (WHERE COALESCE(TRIM(assigned_agent), '') = '' AND status NOT IN ('RESOLVED', 'CLOSED'))::int AS unassigned_open,
              ROUND((AVG(EXTRACT(EPOCH FROM (first_response_at - created_at)) / 60.0) FILTER (WHERE first_response_at IS NOT NULL))::numeric, 1) AS avg_frt_min,
              ROUND((AVG(EXTRACT(EPOCH FROM (resolved_at - created_at)) / 3600.0) FILTER (WHERE resolved_at IS NOT NULL))::numeric, 1) AS avg_mttr_hours,
              ROUND((AVG(csat_score) FILTER (WHERE csat_score IS NOT NULL))::numeric, 2) AS csat_avg,
              COUNT(*) FILTER (WHERE csat_score IS NOT NULL)::int AS csat_count,
              COALESCE(SUM(reopened_count), 0)::int AS reopened_total
            FROM cb_support_tickets
            WHERE tenant_id = %s::uuid
            """,
            (tenant["id"],),
        ).fetchone()

        rows = conn.execute(
            """
            SELECT
              t.*,
              COALESCE(g.last_inbound_wa_at, fm.last_inbound_wa_at) AS last_inbound_wa_at,
              g.dispatch_nos,
              g.invoice_nos,
              g.courier_names
            FROM cb_support_tickets t
            LEFT JOIN cb_vendor_groups g ON g.id = t.group_id
            LEFT JOIN cb_franchisee_master fm ON fm.tenant_id = t.tenant_id AND fm.rmf_code = t.rmf_code
            WHERE t.tenant_id = %s::uuid
              AND (%s = 'ALL' OR t.department = %s)
              AND (%s = 'ALL' OR t.status = %s)
              AND (%s = 'ALL' OR t.priority = %s)
              AND (%s = 'ALL' OR LOWER(COALESCE(t.state, '')) = LOWER(%s))
              AND (%s = 'ALL' OR LOWER(COALESCE(t.city, '')) = LOWER(%s))
              AND (%s = 'ALL' OR (%s = 'TRUE' AND t.sla_breached = TRUE) OR (%s = 'FALSE' AND t.sla_breached = FALSE))
              AND (
                %s = 'ALL'
                OR (%s = 'UNASSIGNED' AND COALESCE(TRIM(t.assigned_agent), '') = '')
                OR LOWER(COALESCE(t.assigned_agent, '')) = LOWER(%s)
              )
              AND (
                %s = ''
                OR t.ticket_number ILIKE '%%' || %s || '%%'
                OR t.enterprise_name ILIKE '%%' || %s || '%%'
                OR COALESCE(t.rmf_code, '') ILIKE '%%' || %s || '%%'
                OR COALESCE(t.original_message, '') ILIKE '%%' || %s || '%%'
              )
            ORDER BY
              CASE t.status WHEN 'OPEN' THEN 1 WHEN 'IN_PROGRESS' THEN 2 WHEN 'WAITING_VENDOR' THEN 3 ELSE 4 END,
              CASE t.priority WHEN 'URGENT' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'MEDIUM' THEN 3 ELSE 4 END,
              t.created_at DESC
            LIMIT %s::int
            """,
            (
                tenant["id"],
                department.upper(),
                department.upper(),
                status.upper(),
                status.upper(),
                priority.upper(),
                priority.upper(),
                state,
                state,
                city,
                city,
                sla_breached.upper(),
                sla_breached.upper(),
                sla_breached.upper(),
                assigned_agent,
                assigned_agent.upper(),
                assigned_agent,
                search,
                search,
                search,
                search,
                search,
                limit,
            ),
        ).fetchall()

    for r in rows:
        active, expires_at, hrs_left = _care_window_status(r.get("last_inbound_wa_at"))
        r["careWindowActive"] = active
        r["careWindowExpiresAt"] = expires_at
        r["careWindowHoursLeft"] = hrs_left

    return {"ok": True, "stats": stats, "tickets": rows}


@app.get("/api/care/tickets/{ticket_id}")
def get_ticket_detail(ticket_id: str, tenant_slug: str = "default-client") -> dict[str, Any]:
    with db.connection() as conn:
        row = conn.execute(
            """
            SELECT
              t.*,
              COALESCE(g.last_inbound_wa_at, fm.last_inbound_wa_at) AS last_inbound_wa_at,
              g.dispatch_nos,
              g.invoice_nos,
              g.courier_names,
              g.status AS group_status
            FROM cb_support_tickets t
            JOIN cb_tenants tn ON tn.id = t.tenant_id AND tn.tenant_slug = %s
            LEFT JOIN cb_vendor_groups g ON g.id = t.group_id
            LEFT JOIN cb_franchisee_master fm ON fm.tenant_id = t.tenant_id AND fm.rmf_code = t.rmf_code
            WHERE t.id = %s::uuid
            LIMIT 1
            """,
            (tenant_slug, ticket_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Ticket not found")

        active, expires_at, hrs_left = _care_window_status(row.get("last_inbound_wa_at"))
        row["careWindowActive"] = active
        row["careWindowExpiresAt"] = expires_at
        row["careWindowHoursLeft"] = hrs_left

        events = conn.execute(
            "SELECT * FROM cb_ticket_events WHERE ticket_id = %s::uuid ORDER BY created_at ASC",
            (ticket_id,),
        ).fetchall()

        items = []
        if row.get("group_id"):
            items = conn.execute(
                """
                SELECT id, excel_row_no, invoice_no, product_name, qty, total_amount, dispatch_doc_no,
                       item_status, issue_qty, issue_note
                FROM cb_dispatch_items
                WHERE group_id = %s::uuid
                ORDER BY excel_row_no ASC
                """,
                (row["group_id"],),
            ).fetchall()

    return {"ok": True, "ticket": row, "events": events, "items": items}


def _db_load_ticket_for_reply(tenant_slug: str, ticket_id: str) -> dict[str, Any]:
    with db.connection() as conn:
        ticket = conn.execute(
            """
            SELECT t.*, COALESCE(g.last_inbound_wa_at, fm.last_inbound_wa_at) AS last_inbound_wa_at
            FROM cb_support_tickets t
            JOIN cb_tenants tn ON tn.id = t.tenant_id AND tn.tenant_slug = %s
            LEFT JOIN cb_vendor_groups g ON g.id = t.group_id
            LEFT JOIN cb_franchisee_master fm ON fm.tenant_id = t.tenant_id AND fm.rmf_code = t.rmf_code
            WHERE t.id = %s::uuid
            LIMIT 1
            """,
            (tenant_slug, ticket_id),
        ).fetchone()
        if not ticket:
            raise HTTPException(status_code=404, detail="Ticket not found")
        return ticket


def _db_commit_ticket_reply(
    *,
    ticket_id: str,
    ticket: dict[str, Any],
    new_status: str,
    actor: str,
    message_text: str,
    used_template: bool,
    wa_msg_id: str,
    window_active: bool,
    digits: str,
    full_text: str,
    human_takeover_hours: int = 12,
) -> dict[str, Any]:
    with db.connection() as conn:
        updated = conn.execute(
            """
            UPDATE cb_support_tickets
            SET
              status = %s,
              assigned_agent = COALESCE(NULLIF(TRIM(assigned_agent), ''), %s),
              human_takeover_until = CASE
                WHEN %s IN ('RESOLVED', 'CLOSED') THEN NULL
                WHEN %s::int > 0 THEN NOW() + (%s::int * INTERVAL '1 hour')
                ELSE human_takeover_until
              END,
              first_response_at = COALESCE(first_response_at, NOW()),
              resolved_at = CASE WHEN %s IN ('RESOLVED', 'CLOSED') THEN COALESCE(resolved_at, NOW()) ELSE resolved_at END,
              updated_at = NOW()
            WHERE id = %s::uuid
            RETURNING *
            """,
            (new_status, actor, new_status, human_takeover_hours, human_takeover_hours, new_status, ticket_id),
        ).fetchone()
        conn.execute(
            """
            INSERT INTO cb_ticket_events (ticket_id, tenant_id, event_type, actor, body, metadata_json)
            VALUES (%s::uuid, %s::uuid, 'AGENT_REPLY', %s, %s, %s)
            """,
            (
                ticket_id,
                ticket["tenant_id"],
                actor,
                message_text,
                Jsonb({"usedTemplate": used_template, "waMessageId": wa_msg_id, "careWindowActive": window_active}),
            ),
        )
        conn.execute(
            """
            INSERT INTO cb_message_logs (
              tenant_id, group_id, direction, wa_message_id, whatsapp_no, stage, message_body, resolved_by, delivery_status, status_updated_at
            )
            VALUES (%s::uuid, %s::uuid, 'OUTBOUND', NULLIF(%s, ''), %s, 'CARE_REPLY', %s, %s, 'SENT', NOW())
            """,
            (ticket["tenant_id"], ticket.get("group_id"), wa_msg_id, digits, full_text, actor),
        )
        conn.commit()
        assert updated is not None
        return updated


@app.post("/api/care/tickets/{ticket_id}/reply")
async def reply_to_ticket(ticket_id: str, req: TicketReplyRequest) -> dict[str, Any]:
    ticket = await asyncio.to_thread(_db_load_ticket_for_reply, req.tenant_slug, ticket_id)

    digits = "".join(ch for ch in str(ticket.get("whatsapp_no") or "") if ch.isdigit())
    if len(digits) == 10:
        digits = f"91{digits}"
    if len(digits) < 10:
        raise HTTPException(status_code=400, detail="Ticket vendor has no valid WhatsApp phone number")

    window_active, _, _ = _care_window_status(ticket.get("last_inbound_wa_at"))
    used_template = bool(req.force_template or not window_active)

    full_text = f"[{ticket['ticket_number']}] {req.message.strip()}"
    send_res = await _send_via_gateway(
        phone_or_chat_id=f"{digits}@c.us",
        text=full_text,
        is_support_alert=used_template,
        use_template_if_expired=used_template,
    )
    if not send_res.get("ok"):
        raise HTTPException(
            status_code=502,
            detail=f"WhatsApp gateway send failed: {send_res.get('error') or send_res.get('data')}",
        )

    wa_msg_id = str((send_res.get("data") or {}).get("messageId") or "")
    new_status = req.next_status if req.next_status in ("OPEN", "IN_PROGRESS", "WAITING_VENDOR", "RESOLVED", "CLOSED") else "WAITING_VENDOR"

    updated = await asyncio.to_thread(
        _db_commit_ticket_reply,
        ticket_id=ticket_id,
        ticket=ticket,
        new_status=new_status,
        actor=req.actor,
        message_text=req.message.strip(),
        used_template=used_template,
        wa_msg_id=wa_msg_id,
        window_active=window_active,
        digits=digits,
        full_text=full_text,
        human_takeover_hours=req.human_takeover_hours,
    )

    return {"ok": True, "usedTemplateFallback": used_template, "careWindowActive": window_active, "ticket": updated}


def _db_patch_ticket(ticket_id: str, req: TicketPatchRequest) -> tuple[dict[str, Any], dict[str, Any], bool]:
    with db.connection() as conn:
        current = conn.execute(
            """
            SELECT t.*, COALESCE(g.last_inbound_wa_at, fm.last_inbound_wa_at) AS last_inbound_wa_at
            FROM cb_support_tickets t
            JOIN cb_tenants tn ON tn.id = t.tenant_id AND tn.tenant_slug = %s
            LEFT JOIN cb_vendor_groups g ON g.id = t.group_id
            LEFT JOIN cb_franchisee_master fm ON fm.tenant_id = t.tenant_id AND fm.rmf_code = t.rmf_code
            WHERE t.id = %s::uuid
            LIMIT 1
            """,
            (req.tenant_slug, ticket_id),
        ).fetchone()
        if not current:
            raise HTTPException(status_code=404, detail="Ticket not found")

        status_val = req.status.upper() if req.status else current["status"]
        dept_val = req.department.upper() if req.department else current["department"]
        prio_val = req.priority.upper() if req.priority else current["priority"]
        agent_val = req.assigned_agent if req.assigned_agent is not None else current.get("assigned_agent")
        res_code = req.resolution_code if req.resolution_code is not None else current.get("resolution_code")
        reopened_inc = 1 if current["status"] in ("RESOLVED", "CLOSED") and status_val in ("OPEN", "IN_PROGRESS") else 0

        updated = conn.execute(
            """
            UPDATE cb_support_tickets
            SET
              status = %s,
              department = %s,
              priority = %s,
              assigned_agent = %s,
              resolution_code = %s,
              reopened_count = COALESCE(reopened_count, 0) + %s,
              human_takeover_until = CASE WHEN %s IN ('RESOLVED', 'CLOSED') THEN NULL ELSE human_takeover_until END,
              first_response_at = COALESCE(first_response_at, NOW()),
              resolved_at = CASE WHEN %s IN ('RESOLVED', 'CLOSED') THEN COALESCE(resolved_at, NOW()) ELSE NULL END,
              updated_at = NOW()
            WHERE id = %s::uuid
            RETURNING *
            """,
            (status_val, dept_val, prio_val, agent_val, res_code, reopened_inc, status_val, status_val, ticket_id),
        ).fetchone()

        change_note = req.note or f"Status={status_val}, Dept={dept_val}, Priority={prio_val}" + (f", Resolution={res_code}" if res_code else "")
        conn.execute(
            """
            INSERT INTO cb_ticket_events (ticket_id, tenant_id, event_type, actor, body, metadata_json)
            VALUES (%s::uuid, %s::uuid, 'STATUS_CHANGE', %s, %s, %s)
            """,
            (
                ticket_id,
                current["tenant_id"],
                req.actor,
                change_note,
                Jsonb({"status": status_val, "department": dept_val, "priority": prio_val, "resolution_code": res_code}),
            ),
        )

        if req.sync_group_yes and current.get("group_id") and status_val in ("RESOLVED", "CLOSED"):
            conn.execute(
                """
                UPDATE cb_vendor_groups
                SET
                  status = 'YES',
                  quoted_status_note = COALESCE(%s, quoted_status_note),
                  followup2_text = COALESCE(followup2_text, 'Resolved via Customer Care'),
                  updated_at = NOW()
                WHERE id = %s::uuid
                """,
                (f"Resolved ({res_code or 'CARE'}): {change_note[:120]}", current["group_id"]),
            )
        conn.commit()
        assert updated is not None
        newly_resolved = status_val in ("RESOLVED", "CLOSED") and current["status"] not in ("RESOLVED", "CLOSED")
        return current, updated, newly_resolved


@app.patch("/api/care/tickets/{ticket_id}")
async def update_ticket(ticket_id: str, req: TicketPatchRequest) -> dict[str, Any]:
    current, updated, newly_resolved = await asyncio.to_thread(_db_patch_ticket, ticket_id, req)
    csat_sent = False
    if req.send_csat and newly_resolved:
        digits = "".join(ch for ch in str(updated.get("whatsapp_no") or "") if ch.isdigit())
        if len(digits) == 10:
            digits = f"91{digits}"
        window_active, _, _ = _care_window_status(current.get("last_inbound_wa_at"))
        if len(digits) >= 10 and window_active:
            csat_text = (
                f"✅ *Ticket {updated['ticket_number']} Resolved*\n"
                f"Was your concern resolved satisfactorily?"
            )
            csat_res = await _send_via_gateway(
                phone_or_chat_id=f"{digits}@c.us",
                text=csat_text,
                buttons=[
                    {"id": f"CSAT_YES:{ticket_id}", "title": "Yes, Resolved"},
                    {"id": f"CSAT_REOPEN:{ticket_id}", "title": "Reopen Issue"},
                ],
            )
            csat_sent = bool(csat_res.get("ok"))
            if csat_sent:
                with db.connection() as conn:
                    conn.execute("UPDATE cb_support_tickets SET csat_sent_at = NOW() WHERE id = %s::uuid", (ticket_id,))
                    conn.commit()

    return {"ok": True, "csatSent": csat_sent, "ticket": updated}


@app.post("/api/care/tickets/{ticket_id}/note")
def add_internal_note(ticket_id: str, req: InternalNoteRequest) -> dict[str, Any]:
    """Private internal agent note — logged on ticket timeline only, never sent to vendor."""
    with db.connection() as conn:
        tkt = conn.execute(
            """
            SELECT t.id, t.tenant_id FROM cb_support_tickets t
            JOIN cb_tenants tn ON tn.id = t.tenant_id AND tn.tenant_slug = %s
            WHERE t.id = %s::uuid LIMIT 1
            """,
            (req.tenant_slug, ticket_id),
        ).fetchone()
        if not tkt:
            raise HTTPException(status_code=404, detail="Ticket not found")
        ev = conn.execute(
            """
            INSERT INTO cb_ticket_events (ticket_id, tenant_id, event_type, actor, body, metadata_json)
            VALUES (%s::uuid, %s::uuid, 'INTERNAL_NOTE', %s, %s, %s)
            RETURNING *
            """,
            (ticket_id, tkt["tenant_id"], req.actor, req.note.strip(), Jsonb({"private": True})),
        ).fetchone()
        conn.execute("UPDATE cb_support_tickets SET updated_at = NOW() WHERE id = %s::uuid", (ticket_id,))
        conn.commit()
    return {"ok": True, "event": ev}


@app.post("/api/care/tickets/{ticket_id}/viewing")
def mark_ticket_viewing(ticket_id: str, req: ViewingRequest) -> dict[str, Any]:
    """Collision guard: records which Care agent is actively viewing this ticket."""
    with db.connection() as conn:
        row = conn.execute(
            """
            UPDATE cb_support_tickets t
            SET viewing_by = %s, viewing_at = NOW()
            FROM cb_tenants tn
            WHERE t.tenant_id = tn.id AND tn.tenant_slug = %s AND t.id = %s::uuid
            RETURNING t.id, t.viewing_by, t.viewing_at
            """,
            (req.actor.strip()[:64], req.tenant_slug, ticket_id),
        ).fetchone()
        conn.commit()
    if not row:
        raise HTTPException(status_code=404, detail="Ticket not found")
    return {"ok": True, **row}


@app.post("/api/care/tickets/auto-assign")
def auto_assign_tickets(req: AutoAssignRequest) -> dict[str, Any]:
    """Round-robin auto-assignment across active CARE_AGENT and CARE_MANAGER users."""
    with db.connection() as conn:
        tenant = conn.execute("SELECT id FROM cb_tenants WHERE tenant_slug = %s LIMIT 1", (req.tenant_slug,)).fetchone()
        if not tenant:
            raise HTTPException(status_code=404, detail=f"Tenant not found: {req.tenant_slug}")
        agents = conn.execute(
            """
            SELECT username, COALESCE(assigned_department, 'ALL') AS assigned_department, allowed_states
            FROM cb_users
            WHERE tenant_id = %s::uuid
              AND is_active = TRUE
              AND role IN ('CARE_AGENT', 'CARE_MANAGER')
            ORDER BY username ASC
            """,
            (tenant["id"],),
        ).fetchall()
        if not agents:
            return {"ok": True, "assignedCount": 0, "reason": "No active CARE_AGENT / CARE_MANAGER logins configured."}

        dept_upper = req.department.upper()
        unassigned = conn.execute(
            """
            SELECT id, ticket_number, department, state
            FROM cb_support_tickets
            WHERE tenant_id = %s::uuid
              AND status IN ('OPEN', 'IN_PROGRESS', 'WAITING_VENDOR')
              AND COALESCE(TRIM(assigned_agent), '') = ''
              AND (%s = 'ALL' OR department = %s)
            ORDER BY created_at ASC
            LIMIT %s::int
            """,
            (tenant["id"], dept_upper, dept_upper, req.limit),
        ).fetchall()

        assigned_count = 0
        idx = 0
        for t in unassigned:
            t_dept = str(t.get("department") or "SUPPORT").upper()
            t_state = str(t.get("state") or "").strip().lower()
            matching = [
                a for a in agents
                if (a["assigned_department"] in ("ALL", t_dept))
                and (not a["allowed_states"] or not t_state or t_state in [s.lower() for s in a["allowed_states"]])
            ]
            pool_agents = matching or agents
            chosen = pool_agents[idx % len(pool_agents)]
            idx += 1
            conn.execute(
                "UPDATE cb_support_tickets SET assigned_agent = %s, updated_at = NOW() WHERE id = %s::uuid",
                (chosen["username"], t["id"]),
            )
            conn.execute(
                """
                INSERT INTO cb_ticket_events (ticket_id, tenant_id, event_type, actor, body)
                VALUES (%s::uuid, %s::uuid, 'AUTO_ASSIGN', 'care-engine', %s)
                """,
                (t["id"], tenant["id"], f"Auto-assigned to {chosen['username']} ({t_dept})"),
            )
            assigned_count += 1
        conn.commit()
    return {"ok": True, "assignedCount": assigned_count}


@app.get("/api/care/macros")
def list_care_macros(tenant_slug: str = "default-client", department: str = "ALL") -> dict[str, Any]:
    with db.connection() as conn:
        tenant = conn.execute("SELECT id FROM cb_tenants WHERE tenant_slug = %s LIMIT 1", (tenant_slug,)).fetchone()
        if not tenant:
            raise HTTPException(status_code=404, detail=f"Tenant not found: {tenant_slug}")
        rows = conn.execute(
            """
            SELECT * FROM cb_care_macros
            WHERE tenant_id = %s::uuid AND is_active = TRUE
              AND (%s = 'ALL' OR department IN ('ALL', %s))
            ORDER BY usage_count DESC, title ASC
            """,
            (tenant["id"], department.upper(), department.upper()),
        ).fetchall()
    return {"ok": True, "macros": rows}


@app.post("/api/care/macros")
def upsert_care_macro(req: MacroUpsertRequest) -> dict[str, Any]:
    with db.connection() as conn:
        tenant = conn.execute("SELECT id FROM cb_tenants WHERE tenant_slug = %s LIMIT 1", (req.tenant_slug,)).fetchone()
        if not tenant:
            raise HTTPException(status_code=404, detail=f"Tenant not found: {req.tenant_slug}")
        if req.id:
            row = conn.execute(
                """
                UPDATE cb_care_macros
                SET title = %s, department = %s, language_code = %s, body_text = %s,
                    resolution_code = %s, is_active = %s, updated_at = NOW()
                WHERE id = %s::uuid AND tenant_id = %s::uuid
                RETURNING *
                """,
                (req.title.strip(), req.department.upper(), req.language_code.lower(), req.body_text.strip(), req.resolution_code, req.is_active, req.id, tenant["id"]),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Macro not found")
        else:
            row = conn.execute(
                """
                INSERT INTO cb_care_macros (tenant_id, title, department, language_code, body_text, resolution_code, is_active)
                VALUES (%s::uuid, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (tenant_id, title) DO UPDATE SET
                  department = EXCLUDED.department,
                  language_code = EXCLUDED.language_code,
                  body_text = EXCLUDED.body_text,
                  resolution_code = EXCLUDED.resolution_code,
                  is_active = EXCLUDED.is_active,
                  updated_at = NOW()
                RETURNING *
                """,
                (tenant["id"], req.title.strip(), req.department.upper(), req.language_code.lower(), req.body_text.strip(), req.resolution_code, req.is_active),
            ).fetchone()
        conn.commit()
    return {"ok": True, "macro": row}


@app.delete("/api/care/macros/{macro_id}")
def delete_care_macro(macro_id: str, tenant_slug: str = "default-client") -> dict[str, Any]:
    with db.connection() as conn:
        row = conn.execute(
            """
            DELETE FROM cb_care_macros m USING cb_tenants t
            WHERE m.tenant_id = t.id AND t.tenant_slug = %s AND m.id = %s::uuid
            RETURNING m.id
            """,
            (tenant_slug, macro_id),
        ).fetchone()
        conn.commit()
    if not row:
        raise HTTPException(status_code=404, detail="Macro not found")
    return {"ok": True, "id": macro_id}


@app.patch("/api/care/items/{item_id}")
def update_dispatch_item_exception(item_id: str, req: ItemPatchRequest) -> dict[str, Any]:
    with db.connection() as conn:
        item = conn.execute(
            """
            UPDATE cb_dispatch_items di
            SET item_status = %s, issue_qty = %s, issue_note = %s
            FROM cb_tenants tn
            WHERE di.id = %s::uuid AND di.tenant_id = tn.id AND tn.tenant_slug = %s
            RETURNING di.*
            """,
            (req.item_status, req.issue_qty, req.issue_note.strip(), item_id, req.tenant_slug),
        ).fetchone()
        if not item:
            raise HTTPException(status_code=404, detail="Dispatch item not found")

        if req.item_status in ("SHORT", "DAMAGED", "WRONG_ITEM"):
            conn.execute(
                """
                UPDATE cb_vendor_groups
                SET status = CASE WHEN status IN ('PENDING', 'NO', 'NO_REPLY', 'YES') THEN 'PARTIAL_ISSUE' ELSE status END,
                    quoted_status_note = %s,
                    updated_at = NOW()
                WHERE id = %s::uuid
                """,
                (f"Item Exception [{req.item_status}]: {item.get('product_name', '')} (Qty {req.issue_qty})", item["group_id"]),
            )
        if req.ticket_id:
            conn.execute(
                """
                INSERT INTO cb_ticket_events (ticket_id, tenant_id, event_type, actor, body, metadata_json)
                VALUES (%s::uuid, %s::uuid, 'ITEM_EXCEPTION', %s, %s, %s)
                """,
                (
                    req.ticket_id,
                    item["tenant_id"],
                    req.actor,
                    f"{item.get('product_name', '')} -> {req.item_status} (qty: {req.issue_qty}) {req.issue_note}".strip(),
                    Jsonb({"item_id": str(item["id"]), "item_status": req.item_status, "issue_qty": req.issue_qty}),
                ),
            )
        conn.commit()
    return {"ok": True, "item": item}


def _db_check_sla_breaches(tenant_slug: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    with db.connection() as conn:
        tenant = conn.execute(
            "SELECT id, support_whatsapp_no, department_contacts_json FROM cb_tenants WHERE tenant_slug = %s LIMIT 1",
            (tenant_slug,),
        ).fetchone()
        if not tenant:
            raise HTTPException(status_code=404, detail=f"Tenant not found: {tenant_slug}")

        breached = conn.execute(
            """
            UPDATE cb_support_tickets
            SET sla_breached = TRUE, updated_at = NOW()
            WHERE tenant_id = %s::uuid
              AND status IN ('OPEN', 'IN_PROGRESS', 'WAITING_VENDOR')
              AND sla_breached = FALSE
              AND sla_due_at IS NOT NULL
              AND sla_due_at < NOW()
            RETURNING id, ticket_number, enterprise_name, department, priority, ai_summary
            """,
            (tenant["id"],),
        ).fetchall()
        conn.commit()
        return tenant, breached


@app.post("/api/care/check-sla")
async def check_sla_breaches(tenant_slug: str = "default-client") -> dict[str, Any]:
    tenant, breached = await asyncio.to_thread(_db_check_sla_breaches, tenant_slug)

    alert_sent = False
    if breached:
        dept_contacts = tenant.get("department_contacts_json") or {}
        sup_phone = str(dept_contacts.get("SUPERVISOR") or tenant.get("support_whatsapp_no") or "").strip()
        digits = "".join(ch for ch in sup_phone if ch.isdigit())
        if len(digits) >= 10:
            if len(digits) == 10:
                digits = f"91{digits}"
            lines = [f"⏰ *SLA Breach Alert ({len(breached)} overdue Customer Care tickets)*"]
            for t in breached[:8]:
                lines.append(f"• *{t['ticket_number']}* [{t['priority']} / {t['department']}] — {t['enterprise_name']}")
            res = await _send_via_gateway(
                phone_or_chat_id=f"{digits}@c.us",
                text="\n".join(lines),
                is_support_alert=True,
                use_template_if_expired=True,
            )
            alert_sent = bool(res.get("ok"))

    return {"ok": True, "breachedCount": len(breached), "alertSent": alert_sent, "breachedTickets": breached}


@app.get("/api/analytics/zero-orders")
def get_zero_orders(
    tenant_slug: str = "default-client",
    days_back: int | None = None,
    state: str = "ALL",
    city: str = "ALL",
    distributor: str = "ALL",
    search: str = "",
    limit: int = Query(default=500, ge=1, le=5000),
) -> dict[str, Any]:
    with db.connection() as conn:
        result = fetch_zero_order_franchisees(
            conn,
            tenant_slug=tenant_slug,
            days_back=days_back,
            state_filter=state,
            city_filter=city,
            distributor_filter=distributor,
            search=search,
            limit=limit,
        )
        if not result.get("ok"):
            raise HTTPException(status_code=404, detail=result.get("error"))
        return result


# =========================================================================
# WhatsApp FAQ Knowledge Base & Self-Serve Chatbot Router
# =========================================================================


class FaqUpsertRequest(BaseModel):
    tenant_slug: str = "default-client"
    id: str | None = None
    category: str = "GENERAL"
    language_code: str = "en"
    question: str = Field(..., min_length=2)
    keywords: list[str] = Field(default_factory=list)
    answer_text: str = Field(..., min_length=2)
    is_active: bool = True


class ChatbotQueryRequest(BaseModel):
    tenant_slug: str = "default-client"
    group_id: str | None = None
    whatsapp_no: str | None = None
    message_text: str = Field(..., min_length=1)
    button_payload: str | None = None
    has_media: bool = False
    media_id: str | None = None
    media_type: str | None = None
    media_filename: str | None = None
    notify_department: bool = True


@app.get("/api/care/faqs")
def list_faqs(tenant_slug: str = "default-client", include_inactive: bool = False) -> dict[str, Any]:
    with db.connection() as conn:
        tenant = conn.execute("SELECT id FROM cb_tenants WHERE tenant_slug = %s LIMIT 1", (tenant_slug,)).fetchone()
        if not tenant:
            raise HTTPException(status_code=404, detail=f"Tenant not found: {tenant_slug}")
        rows = conn.execute(
            """
            SELECT * FROM cb_faqs
            WHERE tenant_id = %s::uuid
              AND (%s = TRUE OR is_active = TRUE)
            ORDER BY hit_count DESC, updated_at DESC
            """,
            (tenant["id"], include_inactive),
        ).fetchall()
    return {"ok": True, "faqs": rows}


@app.post("/api/care/faqs")
def upsert_faq(req: FaqUpsertRequest) -> dict[str, Any]:
    clean_kws = [str(k).strip().lower() for k in req.keywords if str(k).strip()]
    with db.connection() as conn:
        tenant = conn.execute("SELECT id FROM cb_tenants WHERE tenant_slug = %s LIMIT 1", (req.tenant_slug,)).fetchone()
        if not tenant:
            raise HTTPException(status_code=404, detail=f"Tenant not found: {req.tenant_slug}")
        if req.id:
            row = conn.execute(
                """
                UPDATE cb_faqs
                SET category = %s, language_code = %s, question = %s, keywords = %s::text[],
                    answer_text = %s, is_active = %s, updated_at = NOW()
                WHERE id = %s::uuid AND tenant_id = %s::uuid
                RETURNING *
                """,
                (req.category.upper(), req.language_code.lower(), req.question.strip(), clean_kws, req.answer_text.strip(), req.is_active, req.id, tenant["id"]),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="FAQ not found")
        else:
            row = conn.execute(
                """
                INSERT INTO cb_faqs (tenant_id, category, language_code, question, keywords, answer_text, is_active)
                VALUES (%s::uuid, %s, %s, %s, %s::text[], %s, %s)
                RETURNING *
                """,
                (tenant["id"], req.category.upper(), req.language_code.lower(), req.question.strip(), clean_kws, req.answer_text.strip(), req.is_active),
            ).fetchone()
        conn.commit()
    return {"ok": True, "faq": row}


@app.delete("/api/care/faqs/{faq_id}")
def delete_faq(faq_id: str, tenant_slug: str = "default-client") -> dict[str, Any]:
    with db.connection() as conn:
        row = conn.execute(
            """
            DELETE FROM cb_faqs f
            USING cb_tenants t
            WHERE f.tenant_id = t.id AND t.tenant_slug = %s AND f.id = %s::uuid
            RETURNING f.id
            """,
            (tenant_slug, faq_id),
        ).fetchone()
        conn.commit()
    if not row:
        raise HTTPException(status_code=404, detail="FAQ not found")
    return {"ok": True, "id": faq_id}


def _db_chatbot_lookup_and_faq(
    req: ChatbotQueryRequest,
    *,
    intent: str,
    confidence: float,
) -> dict[str, Any]:
    msg = req.message_text.strip()
    btn = (req.button_payload or "").strip()
    digits = "".join(ch for ch in str(req.whatsapp_no or "") if ch.isdigit())
    with db.connection() as conn:
        tenant = conn.execute("SELECT id FROM cb_tenants WHERE tenant_slug = %s LIMIT 1", (req.tenant_slug,)).fetchone()
        if not tenant:
            raise HTTPException(status_code=404, detail=f"Tenant not found: {req.tenant_slug}")

        group_row = None
        if req.group_id:
            group_row = conn.execute(
                "SELECT * FROM cb_vendor_groups WHERE id = %s::uuid AND tenant_id = %s::uuid LIMIT 1",
                (req.group_id, tenant["id"]),
            ).fetchone()
        elif digits:
            group_row = conn.execute(
                """
                SELECT * FROM cb_vendor_groups
                WHERE tenant_id = %s::uuid
                  AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                ORDER BY billing_date DESC, created_at DESC
                LIMIT 1
                """,
                (tenant["id"], digits[-10:]),
            ).fetchone()

        # Check CSAT buttons first: CSAT_YES:<uuid> / CSAT_REOPEN:<uuid>
        csat_yes = re.match(r"^CSAT_YES:([0-9a-fA-F-]{36})$", btn)
        csat_reopen = re.match(r"^CSAT_REOPEN:([0-9a-fA-F-]{36})$", btn)
        if csat_yes:
            tid = csat_yes.group(1)
            conn.execute(
                "UPDATE cb_support_tickets SET csat_score = 5, csat_responded_at = NOW() WHERE id = %s::uuid AND tenant_id = %s::uuid",
                (tid, tenant["id"]),
            )
            reply = "🙏 Thank you for confirming! We appreciate your feedback."
            conn.execute(
                """
                INSERT INTO cb_message_logs (tenant_id, group_id, direction, whatsapp_no, stage, message_body, parsed_intent, resolved_by, bot_intent, bot_confidence)
                VALUES (%s::uuid, %s::uuid, 'OUTBOUND', %s, 'CSAT_BOT', %s, 'CSAT_YES', 'RESOLVED_BY_BOT', 'CSAT_YES', 1.0)
                """,
                (tenant["id"], (group_row or {}).get("id"), digits or req.whatsapp_no or "", reply),
            )
            conn.commit()
            return {"handled": True, "response": {"ok": True, "mode": "CSAT_RECORDED", "escalated": False, "replyText": reply, "alertSent": False}}

        if csat_reopen:
            tid = csat_reopen.group(1)
            conn.execute(
                """
                UPDATE cb_support_tickets
                SET status = 'OPEN', csat_score = 1, csat_responded_at = NOW(),
                    reopened_count = COALESCE(reopened_count, 0) + 1,
                    sla_due_at = NOW() + INTERVAL '4 hours', updated_at = NOW()
                WHERE id = %s::uuid AND tenant_id = %s::uuid
                """,
                (tid, tenant["id"]),
            )
            conn.execute(
                """
                INSERT INTO cb_ticket_events (ticket_id, tenant_id, event_type, actor, body)
                VALUES (%s::uuid, %s::uuid, 'CSAT_REOPEN', 'Vendor', 'Vendor clicked Reopen Issue from WhatsApp CSAT survey.')
                """,
                (tid, tenant["id"]),
            )
            reply = "🔄 We have *reopened* your support ticket with priority. Our Customer Care team will follow up right away."
            conn.commit()
            return {"handled": True, "response": {"ok": True, "mode": "CSAT_REOPENED", "escalated": True, "replyText": reply, "alertSent": False}}

        if btn.startswith("FAQ_HELPFUL"):
            faq_id_match = re.match(r"^FAQ_HELPFUL:([0-9a-fA-F-]{36})$", btn)
            if faq_id_match:
                conn.execute("UPDATE cb_message_logs SET helpful_vote = 'HELPFUL' WHERE tenant_id = %s::uuid AND faq_id = %s::uuid", (tenant["id"], faq_id_match.group(1)))
            reply = "👍 Glad that helped! Message here anytime if you need dispatch status or support."
            conn.commit()
            return {"handled": True, "response": {"ok": True, "mode": "FAQ_FEEDBACK", "escalated": False, "replyText": reply, "alertSent": False}}

        # Check active Human Agent Takeover lock (mute bot while agent handles ticket)
        active_ticket = None
        if digits and btn not in ("TALK_TO_AGENT", "BOT_STATUS", "BOT_FAQ"):
            active_ticket = conn.execute(
                """
                SELECT * FROM cb_support_tickets
                WHERE tenant_id = %s::uuid
                  AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                  AND status IN ('OPEN', 'IN_PROGRESS', 'WAITING_VENDOR')
                ORDER BY created_at DESC
                LIMIT 1
                """,
                (tenant["id"], digits[-10:]),
            ).fetchone()
            if active_ticket and active_ticket.get("human_takeover_until"):
                ht_until = active_ticket["human_takeover_until"]
                if ht_until.tzinfo is None:
                    ht_until = ht_until.replace(tzinfo=timezone.utc)
                if ht_until > datetime.now(timezone.utc) and intent not in ("DELIVERY_COMPLAINT", "PAYMENT_OR_BILLING"):
                    conn.execute(
                        """
                        INSERT INTO cb_ticket_events (ticket_id, tenant_id, event_type, actor, body)
                        VALUES (%s::uuid, %s::uuid, 'VENDOR_MSG', 'Vendor', %s)
                        """,
                        (active_ticket["id"], tenant["id"], msg),
                    )
                    conn.execute("UPDATE cb_support_tickets SET updated_at = NOW() WHERE id = %s::uuid", (active_ticket["id"],))
                    conn.commit()
                    return {
                        "handled": True,
                        "response": {
                            "ok": True,
                            "mode": "HUMAN_HANDOVER_MUTED",
                            "escalated": False,
                            "ticketId": str(active_ticket["id"]),
                            "replyText": "",
                            "alertSent": False,
                        },
                    }

        # Load last 5 turns for conversation context
        recent_history: list[str] = []
        if digits:
            hist_rows = conn.execute(
                """
                SELECT direction, message_body
                FROM cb_message_logs
                WHERE tenant_id = %s::uuid
                  AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                  AND COALESCE(message_body, '') <> ''
                ORDER BY created_at DESC
                LIMIT 5
                """,
                (tenant["id"], digits[-10:]),
            ).fetchall()
            for hr in reversed(hist_rows):
                role_label = "Vendor" if str(hr.get("direction") or "").upper() == "INBOUND" else "Bot"
                recent_history.append(f"{role_label}: {str(hr.get('message_body') or '')[:140]}")

        lang_hint = _detect_language(msg, (group_row or {}).get("state") or "")

        if (btn == "BOT_MENU" or (_is_small_talk_greeting(msg) and intent not in ("DELIVERY_COMPLAINT", "ORDER_STATUS_LOOKUP", "REQUEST_HUMAN_AGENT"))):
            vendor_name = (group_row or {}).get("enterprise_name") or "Partner"
            reply = (
                f"🙏 Namaste *{vendor_name}*!\n"
                f"How can we assist you today?\n"
                f"• Send *status* to check your latest dispatch & courier\n"
                f"• Ask any *FAQ* (invoice copy, damage claim policy, courier timelines)\n"
                f"• Or describe any *shortage / damage / billing issue* to reach Customer Care."
            )
            conn.execute(
                """
                INSERT INTO cb_message_logs (tenant_id, group_id, direction, whatsapp_no, stage, message_body, parsed_intent, resolved_by, bot_intent, bot_confidence)
                VALUES (%s::uuid, %s::uuid, 'OUTBOUND', %s, 'GREETING_BOT', %s, 'GREETING', 'RESOLVED_BY_BOT', 'GREETING', 0.95)
                """,
                (tenant["id"], (group_row or {}).get("id"), digits or req.whatsapp_no or "", reply),
            )
            conn.commit()
            return {
                "handled": True,
                "response": {
                    "ok": True,
                    "mode": "GREETING_BOT",
                    "escalated": False,
                    "replyText": reply,
                    "replyButtons": [
                        {"id": "BOT_STATUS", "title": "Check Dispatch Status"},
                        {"id": "TALK_TO_AGENT", "title": "Talk to Support"},
                    ],
                    "alertSent": False,
                },
            }

        if btn != "TALK_TO_AGENT" and len(digits) >= 10:
            pay_det = extract_payment_call_details(transcript_text=msg)
            utr_found = pay_det.get("utr_number")
            is_pay_msg = bool(utr_found) or bool(
                re.search(r"\b(utr|neft|rtgs|imps|paid|transferred|gpay|phonepe|paytm)\b", msg, flags=re.IGNORECASE)
            )
            if is_pay_msg and (utr_found or req.has_media):
                open_inv = conn.execute(
                    """
                    SELECT id, invoice_no, enterprise_name, total_amount, balance_due
                    FROM cb_payment_invoices
                    WHERE tenant_id = %s::uuid
                      AND current_status IN ('UNPAID', 'PARTIAL', 'OVERDUE', 'PTP_PROMISED')
                      AND (
                        POSITION(LOWER(invoice_no) IN LOWER(%s)) > 0
                        OR REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                      )
                    ORDER BY
                      CASE WHEN POSITION(LOWER(invoice_no) IN LOWER(%s)) > 0 THEN 0 ELSE 1 END,
                      updated_at DESC
                    LIMIT 1
                    """,
                    (tenant["id"], msg, digits[-10:], msg),
                ).fetchone()
                if open_inv:
                    remark_txt = f"WhatsApp payment proof logged: {msg[:180]}"
                    conn.execute(
                        """
                        UPDATE cb_payment_invoices
                        SET current_status = 'ALREADY_PAID_CLAIMED',
                            collected_utr = COALESCE(%s, collected_utr),
                            vendor_remark = %s,
                            updated_at = NOW()
                        WHERE id = %s::uuid
                        """,
                        (utr_found, remark_txt, open_inv["id"]),
                    )
                    utr_note = f" (UTR: *{utr_found}*)" if utr_found else ""
                    reply = (
                        f"✅ Thank you! We received your payment reference{utr_note} for Invoice *{open_inv['invoice_no']}*. "
                        f"Our Accounts team is verifying it now."
                    )
                    conn.execute(
                        """
                        INSERT INTO cb_message_logs (tenant_id, group_id, direction, whatsapp_no, stage, message_body, parsed_intent, resolved_by, bot_intent, bot_confidence, media_id, media_type, media_filename)
                        VALUES (%s::uuid, %s::uuid, 'OUTBOUND', %s, 'PAYMENT_UTR_BOT', %s, 'PAYMENT_UTR_LOGGED', 'RESOLVED_BY_BOT', 'PAYMENT_OR_BILLING', 0.95, %s, %s, %s)
                        """,
                        (tenant["id"], (group_row or {}).get("id"), digits, reply, req.media_id, req.media_type, req.media_filename),
                    )
                    conn.commit()
                    return {
                        "handled": True,
                        "response": {
                            "ok": True,
                            "mode": "PAYMENT_UTR_LOGGED",
                            "escalated": False,
                            "invoiceId": str(open_inv["id"]),
                            "invoiceNo": open_inv["invoice_no"],
                            "utrNumber": utr_found,
                            "replyText": reply,
                            "alertSent": False,
                        },
                    }

        if (btn == "BOT_STATUS" or intent == "ORDER_STATUS_LOOKUP") and group_row:
            bdate = group_row["billing_date"].strftime("%d-%m-%Y") if hasattr(group_row["billing_date"], "strftime") else str(group_row["billing_date"])
            reply = (
                f"📦 *Live Dispatch Status — {group_row['enterprise_name']}*\n"
                f"• *Billing Date:* {bdate}\n"
                f"• *Dispatch Docs:* {group_row.get('dispatch_nos') or '-'}\n"
                f"• *Invoices:* {group_row.get('invoice_nos') or '-'}\n"
                f"• *Courier:* {group_row.get('courier_names') or '-'}\n"
                f"• *Current Status:* {group_row.get('status') or 'PENDING'} ({group_row.get('followup_stage') or 'UPLOADED'})\n\n"
                f"Reply *1* if material arrived or *2* if you have a delivery issue."
            )
            conn.execute(
                """
                INSERT INTO cb_message_logs (tenant_id, group_id, direction, whatsapp_no, stage, message_body, parsed_intent, resolved_by, bot_intent, bot_confidence)
                VALUES (%s::uuid, %s::uuid, 'OUTBOUND', %s, 'CHATBOT_LOOKUP', %s, 'ORDER_STATUS', 'RESOLVED_BY_BOT', %s, %s)
                """,
                (tenant["id"], group_row["id"], group_row.get("whatsapp_no") or req.whatsapp_no or "", reply, intent, confidence),
            )
            conn.commit()
            return {"handled": True, "response": {"ok": True, "mode": "ORDER_STATUS_BOT", "escalated": False, "replyText": reply, "alertSent": False}}

        if btn != "TALK_TO_AGENT" and intent in ("FAQ_POLICY_QUESTION", "PAYMENT_OR_BILLING", "ORDER_STATUS_LOOKUP", "UNCLEAR"):
            faqs = conn.execute(
                "SELECT * FROM cb_faqs WHERE tenant_id = %s::uuid AND is_active = TRUE",
                (tenant["id"],),
            ).fetchall()
            matched_faq, faq_score = _match_best_faq_scored(msg, faqs, language_code=lang_hint)
            if matched_faq:
                conn.execute("UPDATE cb_faqs SET hit_count = hit_count + 1 WHERE id = %s::uuid", (matched_faq["id"],))
                reply = f"💡 *{matched_faq['question']}*\n{matched_faq['answer_text']}\n\n_(Still need help? Tap *Talk to Agent* below.)_"
                conn.execute(
                    """
                    INSERT INTO cb_message_logs (tenant_id, group_id, direction, whatsapp_no, stage, message_body, parsed_intent, resolved_by, bot_intent, bot_confidence, faq_id)
                    VALUES (%s::uuid, %s::uuid, 'OUTBOUND', %s, 'FAQ_BOT', %s, 'FAQ_MATCH', 'RESOLVED_BY_BOT', %s, %s, %s::uuid)
                    """,
                    (tenant["id"], (group_row or {}).get("id"), req.whatsapp_no or "", reply, intent, min(1.0, faq_score / 10.0), matched_faq["id"]),
                )
                conn.commit()
                return {
                    "handled": True,
                    "response": {
                        "ok": True,
                        "mode": "FAQ_BOT",
                        "escalated": False,
                        "faqId": str(matched_faq["id"]),
                        "faqScore": faq_score,
                        "replyText": reply,
                        "replyButtons": [
                            {"id": f"FAQ_HELPFUL:{matched_faq['id']}", "title": "Helpful"},
                            {"id": "TALK_TO_AGENT", "title": "Talk to Agent"},
                        ],
                        "alertSent": False,
                    },
                }

        return {
            "handled": False,
            "resolvedGroupId": str(group_row["id"]) if group_row else req.group_id,
            "conversationHistory": recent_history,
            "clarificationCount": int((active_ticket or {}).get("clarification_count") or 0),
        }


@app.post("/api/care/chatbot")
async def resolve_whatsapp_chatbot(req: ChatbotQueryRequest) -> dict[str, Any]:
    """3-Tier WhatsApp Bot: (1) Interactive/CSAT/Human-Mute Guard, (2) Intent + Semantic FAQ, (3) Resilient LangGraph Care Escalation."""
    msg = req.message_text.strip()
    btn = (req.button_payload or "").strip()

    if btn == "TALK_TO_AGENT":
        intent_info = {"intent": "REQUEST_HUMAN_AGENT", "confidence": 1.0}
    else:
        intent_info = await classify_bot_intent(msg, settings, has_media=req.has_media)

    bot_outcome = await asyncio.to_thread(
        _db_chatbot_lookup_and_faq,
        req,
        intent=intent_info["intent"],
        confidence=float(intent_info.get("confidence") or 0.75),
    )
    if bot_outcome.get("handled"):
        return bot_outcome["response"]

    # Tier 3: Escalate to Resilient Multi-Node LangGraph Care Triage
    triage_out = await triage_issue(
        TriageRequest(
            tenant_slug=req.tenant_slug,
            group_id=bot_outcome.get("resolvedGroupId") or req.group_id,
            whatsapp_no=req.whatsapp_no,
            message_text=msg,
            conversation_history=bot_outcome.get("conversationHistory") or [],
            has_media=req.has_media,
            media_id=req.media_id,
            media_type=req.media_type,
            media_filename=req.media_filename,
            clarification_count=int(bot_outcome.get("clarificationCount") or 0),
            source_channel="WHATSAPP_CUSTOM",
            notify_department=req.notify_department,
        )
    )
    ticket = triage_out.get("ticket") or {}
    return {
        "ok": True,
        "mode": "CARE_ESCALATION",
        "escalated": True,
        "botIntent": intent_info["intent"],
        "confidence": triage_out.get("confidence", 0.85),
        "alertSent": bool(triage_out.get("alertSent")),
        "ticket": ticket,
        "replyText": ticket.get("suggested_reply") or f"Your message has been logged under Ticket {ticket.get('ticket_number', '')}.",
    }


# =========================================================================
# Module 1B: Calling Agent Engine (Dograh VPS + Zero-Order Auto-Calling)
# =========================================================================


class CallingConfigPatchRequest(BaseModel):
    tenant_slug: str = "default-client"
    dograh_base_url: str | None = None
    dograh_trigger_uuid: str | None = None
    dograh_workflow_id: int | None = None
    dograh_endpoint_mode: str | None = Field(default=None, pattern="^(test|production|simulator)$")
    auto_call_on_dispatch: bool | None = None
    auto_call_no_reply: bool | None = None
    auto_call_zero_order: bool | None = None
    escalation_call_days: int | None = Field(default=None, ge=1, le=90)
    call_start_hour: int | None = Field(default=None, ge=0, le=23)
    call_end_hour: int | None = Field(default=None, ge=1, le=24)
    max_call_retries: int | None = Field(default=None, ge=0, le=5)
    max_concurrent_calls: int | None = Field(default=None, ge=1, le=20)


class CallingEnqueueRequest(BaseModel):
    tenant_slug: str = "default-client"
    mode: str = Field(
        default="ZERO_ORDER_15D",
        pattern="^(DISPATCH_ALERT|ZERO_ORDER_15D|SELECTED_GROUPS|SINGLE_VENDOR|PAYMENT_UNPAID)$",
    )
    group_ids: list[str] = Field(default_factory=list)
    payment_invoice_ids: list[str] = Field(default_factory=list)
    rmf_code: str | None = None
    enterprise_name: str | None = None
    whatsapp_no: str | None = None
    state: str | None = None
    city: str | None = None
    language_code: str | None = None
    call_topic: str | None = None
    days_back: int = Field(default=15, ge=1, le=180)
    state_filter: str = "ALL"
    limit: int = Field(default=20, ge=1, le=200)
    respect_auto_flag: bool = False
    respect_calling_hours: bool = False
    simulate_outcome: str | None = None


class CallingWebhookRequest(BaseModel):
    tenant_slug: str = "default-client"
    call_log_id: str | None = None
    workflow_run_id: int | None = None
    call_id: int | str | None = None
    customer_name: str | None = None
    phone_number: str | None = None
    call_disposition: str | None = None
    outcome: str | None = None
    call_status: str | None = None
    duration_sec: int = 0
    recording_url: str | None = None
    transcript_url: str | None = None
    transcript_text: str | None = None
    ai_summary: str | None = None
    gathered_context: dict[str, Any] = Field(default_factory=dict)
    cost_info: dict[str, Any] = Field(default_factory=dict)
    raw_payload: dict[str, Any] = Field(default_factory=dict)


def _load_dograh_runtime(conn, tenant_slug: str) -> tuple[dict[str, Any], dict[str, Any]]:
    tenant = conn.execute(
        """
        SELECT id, tenant_slug,
               COALESCE(NULLIF(TRIM(brand_name), ''), NULLIF(TRIM(tenant_name), ''), 'Riyansh Ops') AS brand_name,
               COALESCE(NULLIF(TRIM(dograh_base_url), ''), %s) AS dograh_base_url,
               COALESCE(NULLIF(TRIM(dograh_trigger_uuid), ''), %s) AS dograh_trigger_uuid,
               COALESCE(dograh_workflow_id, %s) AS dograh_workflow_id,
               COALESCE(NULLIF(TRIM(dograh_endpoint_mode), ''), %s) AS dograh_endpoint_mode,
               COALESCE(auto_call_on_dispatch, FALSE) AS auto_call_on_dispatch,
               FALSE AS auto_call_no_reply,
               COALESCE(auto_call_zero_order, FALSE) AS auto_call_zero_order,
               COALESCE(zero_order_days, 15) AS zero_order_days,
               GREATEST(1, COALESCE(escalation_call_days, 7)) AS escalation_call_days,
               COALESCE(call_start_hour, 10) AS call_start_hour,
               COALESCE(call_end_hour, 19) AS call_end_hour,
               COALESCE(max_call_retries, 1) AS max_call_retries,
               GREATEST(1, COALESCE(max_concurrent_calls, 3)) AS max_concurrent_calls,
               COALESCE(auto_wa_on_paid, TRUE) AS auto_wa_on_paid,
               COALESCE(auto_call_on_unpaid, TRUE) AS auto_call_on_unpaid,
               COALESCE(NULLIF(TRIM(payment_paid_template_name), ''), 'cb_payment_paid_v1') AS payment_paid_template_name,
               COALESCE(
                 NULLIF(TRIM(payment_paid_message_template), ''),
                 'Namaste {{enterprise_name}} ji! Aapka payment ₹{{amount}} (Invoice {{invoice_no}}) PAID mark ho gaya hai. Dhanyavaad!'
               ) AS payment_paid_message_template
        FROM cb_tenants
        WHERE tenant_slug = %s
        LIMIT 1
        """,
        (
            settings.dograh_base_url,
            settings.dograh_trigger_uuid,
            settings.dograh_workflow_id,
            settings.dograh_endpoint_mode,
            tenant_slug,
        ),
    ).fetchone()
    if not tenant:
        raise HTTPException(status_code=404, detail=f"Tenant not found: {tenant_slug}")
    rules_rows = conn.execute(
        "SELECT LOWER(TRIM(state_name)) AS st, language_code FROM cb_state_rules WHERE tenant_id = %s::uuid AND is_active = TRUE",
        (tenant["id"],),
    ).fetchall()
    rules_map = {str(r["st"]): str(r["language_code"]) for r in rules_rows if r.get("st")}
    return tenant, rules_map


def _db_apply_call_completion_updates(
    *,
    is_dispatch_alert: bool,
    call_row: dict[str, Any],
    final_status: str,
    disp: str,
    summary_text: str,
    recording_url: str,
    transcript_url: str,
    transcript_text: str,
    routed_dept: str | None,
    duration_sec: int,
    cost_info: dict[str, Any],
    raw_payload: dict[str, Any],
    payment_details: dict[str, Any] | None = None,
    created_ticket_id: str | None = None,
) -> dict[str, Any] | None:
    with db.connection() as conn:
        if call_row.get("payment_invoice_id"):
            pd = payment_details or {}
            next_inv_status: str | None = None
            if disp == "ALREADY_PAID_UTR":
                next_inv_status = "ALREADY_PAID_CLAIMED"
            elif disp == "WILL_PAY_PTP":
                next_inv_status = "PTP_PROMISED"
            elif disp == "BILLING_DISPUTE":
                next_inv_status = "DISPUTED"

            conn.execute(
                """
                UPDATE cb_payment_invoices
                SET current_status = COALESCE(%s, current_status),
                    call_status = %s,
                    call_outcome = %s,
                    last_called_at = NOW(),
                    collected_utr = COALESCE(%s, collected_utr),
                    promise_to_pay_date = COALESCE(%s::date, promise_to_pay_date),
                    vendor_remark = %s,
                    care_ticket_id = COALESCE(%s::uuid, care_ticket_id),
                    updated_at = NOW()
                WHERE id = %s::uuid
                """,
                (
                    next_inv_status,
                    final_status,
                    disp,
                    pd.get("utr_number"),
                    pd.get("promise_to_pay_date"),
                    summary_text[:500],
                    created_ticket_id,
                    call_row["payment_invoice_id"],
                ),
            )

        if call_row.get("group_id"):
            if is_dispatch_alert:
                conn.execute(
                    """
                    UPDATE cb_vendor_groups
                    SET dispatch_call_status = %s,
                        dispatch_called_at = COALESCE(dispatch_called_at, NOW()),
                        dispatch_call_summary = %s,
                        last_call_status = %s,
                        last_call_disposition = %s,
                        last_call_summary = %s,
                        last_call_recording_url = COALESCE(NULLIF(%s, ''), last_call_recording_url),
                        last_called_at = NOW(),
                        updated_at = NOW()
                    WHERE id = %s::uuid
                    """,
                    (final_status, summary_text, final_status, disp, summary_text, recording_url, call_row["group_id"]),
                )
            elif disp == "YES_ARRIVED":
                conn.execute(
                    """
                    UPDATE cb_vendor_groups
                    SET status = 'YES',
                        quoted_status_note = %s,
                        escalation_call_status = %s,
                        escalation_called_at = COALESCE(escalation_called_at, NOW()),
                        last_call_status = %s,
                        last_call_disposition = %s,
                        last_call_summary = %s,
                        last_call_recording_url = COALESCE(NULLIF(%s, ''), last_call_recording_url),
                        last_called_at = NOW(),
                        last_replied_at = NOW(),
                        updated_at = NOW()
                    WHERE id = %s::uuid
                    """,
                    (f"[Voice Call Confirmed] {summary_text[:180]}", final_status, final_status, disp, summary_text, recording_url, call_row["group_id"]),
                )
            elif disp in ("COURIER_DELAY", "SHORTAGE_OR_DAMAGE", "CALLBACK_REQUESTED", "ZERO_ORDER_REENGAGED"):
                next_group_status = "PARTIAL_ISSUE" if disp == "SHORTAGE_OR_DAMAGE" else ("NO" if disp == "COURIER_DELAY" else None)
                conn.execute(
                    """
                    UPDATE cb_vendor_groups
                    SET status = COALESCE(%s, status),
                        quoted_status_note = %s,
                        escalation_call_status = %s,
                        escalation_called_at = COALESCE(escalation_called_at, NOW()),
                        last_call_status = %s,
                        last_call_disposition = %s,
                        last_call_summary = %s,
                        last_call_recording_url = COALESCE(NULLIF(%s, ''), last_call_recording_url),
                        last_called_at = NOW(),
                        updated_at = NOW()
                    WHERE id = %s::uuid
                    """,
                    (next_group_status, f"[Voice Call -> {routed_dept or 'CARE'}] {summary_text[:180]}", final_status, final_status, disp, summary_text, recording_url, call_row["group_id"]),
                )
            else:
                conn.execute(
                    """
                    UPDATE cb_vendor_groups
                    SET escalation_call_status = %s,
                        escalation_called_at = COALESCE(escalation_called_at, NOW()),
                        last_call_status = %s,
                        last_call_disposition = %s,
                        last_call_summary = %s,
                        last_call_recording_url = COALESCE(NULLIF(%s, ''), last_call_recording_url),
                        last_called_at = NOW(),
                        updated_at = NOW()
                    WHERE id = %s::uuid
                    """,
                    (final_status, final_status, disp, summary_text, recording_url, call_row["group_id"]),
                )

        updated_call = conn.execute(
            """
            UPDATE cb_call_logs
            SET call_status = %s,
                call_disposition = %s,
                duration_sec = CASE WHEN %s > 0 THEN %s ELSE duration_sec END,
                recording_url = COALESCE(NULLIF(%s, ''), recording_url),
                transcript_url = COALESCE(NULLIF(%s, ''), transcript_url),
                transcript_text = COALESCE(NULLIF(%s, ''), transcript_text),
                ai_summary = %s,
                department_routed = COALESCE(%s, department_routed),
                cost_info_json = CASE WHEN %s::text <> '{}' THEN %s::jsonb ELSE cost_info_json END,
                raw_payload_json = CASE WHEN %s::text <> '{}' THEN %s::jsonb ELSE raw_payload_json END,
                completed_at = COALESCE(completed_at, NOW()),
                updated_at = NOW()
            WHERE id = %s::uuid
            RETURNING *
            """,
            (
                final_status,
                disp,
                duration_sec,
                duration_sec,
                recording_url,
                transcript_url,
                transcript_text,
                summary_text,
                routed_dept,
                "{}",
                Jsonb(cost_info or {}),
                "{}",
                Jsonb(raw_payload or {}),
                call_row["id"],
            ),
        ).fetchone()
        conn.commit()
        return updated_call


async def _apply_call_completion(
    *,
    tenant_slug: str,
    call_row: dict[str, Any],
    call_status: str,
    raw_disposition: str | None,
    recording_url: str,
    transcript_url: str,
    transcript_text: str,
    ai_summary: str | None,
    duration_sec: int,
    cost_info: dict[str, Any],
    raw_payload: dict[str, Any],
    trigger_drain: bool = True,
) -> dict[str, Any]:
    """Finalizes cb_call_logs, updates cb_vendor_groups, auto-triages issues, and drains next queued calls."""
    disp = normalize_call_disposition(raw_disposition, transcript_text)
    final_status = (call_status or ("NO_ANSWER" if disp == "NO_ANSWER" else "COMPLETED")).upper()
    summary_text = (ai_summary or "").strip() or (
        f"Dograh call ({disp}): {(transcript_text or '').strip()[:240]}"
        if transcript_text
        else f"Dograh call finished with disposition {disp}"
    )

    routed_dept: str | None = None
    created_ticket: dict[str, Any] | None = None
    is_dispatch_alert = str(call_row.get("trigger_reason") or "").upper() == "DISPATCH_ALERT"
    is_payment_call = bool(call_row.get("payment_invoice_id")) or str(call_row.get("trigger_reason") or "").upper() == "PAYMENT_UNPAID"
    payment_details = (
        extract_payment_call_details(
            transcript_text=transcript_text or summary_text,
            gathered_context=(raw_payload or {}).get("gathered_context"),
        )
        if is_payment_call
        else {}
    )

    if is_payment_call and disp == "BILLING_DISPUTE":
        triage_msg = transcript_text.strip() or summary_text
        triage_out = await triage_issue(
            TriageRequest(
                tenant_slug=tenant_slug,
                call_log_id=str(call_row["id"]),
                rmf_code=call_row.get("rmf_code"),
                enterprise_name=call_row.get("enterprise_name"),
                whatsapp_no=call_row.get("whatsapp_no"),
                state=call_row.get("state"),
                city=call_row.get("city"),
                source_channel="PAYMENT_CALL",
                message_text=f"[Payment Billing Dispute] {triage_msg}",
                notify_department=True,
            )
        )
        created_ticket = triage_out.get("ticket")
        routed_dept = (created_ticket or {}).get("department") or "ACCOUNTS"
    elif not is_dispatch_alert and not is_payment_call and disp in ("COURIER_DELAY", "SHORTAGE_OR_DAMAGE", "CALLBACK_REQUESTED", "ZERO_ORDER_REENGAGED"):
        triage_msg = transcript_text.strip() or summary_text
        triage_out = await triage_issue(
            TriageRequest(
                tenant_slug=tenant_slug,
                group_id=str(call_row["group_id"]) if call_row.get("group_id") else None,
                call_log_id=str(call_row["id"]),
                rmf_code=call_row.get("rmf_code"),
                enterprise_name=call_row.get("enterprise_name"),
                whatsapp_no=call_row.get("whatsapp_no"),
                state=call_row.get("state"),
                city=call_row.get("city"),
                source_channel="CALLING_SUMMARY",
                message_text=triage_msg,
                notify_department=(disp in ("COURIER_DELAY", "SHORTAGE_OR_DAMAGE", "CALLBACK_REQUESTED")),
            )
        )
        created_ticket = triage_out.get("ticket")
        if created_ticket:
            routed_dept = created_ticket.get("department")

    updated_call = await asyncio.to_thread(
        _db_apply_call_completion_updates,
        is_dispatch_alert=is_dispatch_alert,
        call_row=call_row,
        final_status=final_status,
        disp=disp,
        summary_text=summary_text,
        recording_url=recording_url,
        transcript_url=transcript_url,
        transcript_text=transcript_text,
        routed_dept=routed_dept,
        duration_sec=duration_sec,
        cost_info=cost_info,
        raw_payload=raw_payload,
        payment_details=payment_details,
        created_ticket_id=str(created_ticket["id"]) if created_ticket and created_ticket.get("id") else None,
    )
    if trigger_drain:
        _schedule_calling_drain(tenant_slug)

    return {"callLog": updated_call, "ticket": created_ticket, "departmentRouted": routed_dept}


@app.get("/api/calling/config")
def get_calling_config(tenant_slug: str = "default-client") -> dict[str, Any]:
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, tenant_slug)
    return {
        "ok": True,
        "config": {
            "tenantSlug": tenant["tenant_slug"],
            "baseUrl": tenant["dograh_base_url"],
            "triggerUuid": tenant["dograh_trigger_uuid"],
            "workflowId": int(tenant["dograh_workflow_id"] or 1),
            "endpointMode": tenant["dograh_endpoint_mode"],
            "autoCallOnDispatch": bool(tenant["auto_call_on_dispatch"]),
            "autoCallNoReply": bool(tenant["auto_call_no_reply"]),
            "autoCallZeroOrder": bool(tenant["auto_call_zero_order"]),
            "escalationCallDays": int(tenant["escalation_call_days"] or 7),
            "callStartHour": int(tenant["call_start_hour"] if tenant.get("call_start_hour") is not None else 10),
            "callEndHour": int(tenant["call_end_hour"] if tenant.get("call_end_hour") is not None else 19),
            "maxCallRetries": int(tenant["max_call_retries"] if tenant.get("max_call_retries") is not None else 1),
            "maxConcurrentCalls": int(tenant.get("max_concurrent_calls") or 3),
            "hasApiKey": bool(settings.dograh_api_key),
        },
    }


@app.patch("/api/calling/config")
def patch_calling_config(req: CallingConfigPatchRequest) -> dict[str, Any]:
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, req.tenant_slug)
        conn.execute(
            """
            UPDATE cb_tenants
            SET dograh_base_url = COALESCE(%s, dograh_base_url),
                dograh_trigger_uuid = COALESCE(%s, dograh_trigger_uuid),
                dograh_workflow_id = COALESCE(%s, dograh_workflow_id),
                dograh_endpoint_mode = COALESCE(%s, dograh_endpoint_mode),
                auto_call_on_dispatch = COALESCE(%s, auto_call_on_dispatch),
                auto_call_no_reply = COALESCE(%s, auto_call_no_reply),
                auto_call_zero_order = COALESCE(%s, auto_call_zero_order),
                escalation_call_days = COALESCE(%s, escalation_call_days),
                call_start_hour = COALESCE(%s, call_start_hour),
                call_end_hour = COALESCE(%s, call_end_hour),
                max_call_retries = COALESCE(%s, max_call_retries),
                max_concurrent_calls = COALESCE(%s, max_concurrent_calls),
                updated_at = NOW()
            WHERE id = %s::uuid
            """,
            (
                req.dograh_base_url.rstrip("/") if req.dograh_base_url else None,
                req.dograh_trigger_uuid.strip() if req.dograh_trigger_uuid else None,
                req.dograh_workflow_id,
                req.dograh_endpoint_mode,
                req.auto_call_on_dispatch,
                req.auto_call_no_reply,
                req.auto_call_zero_order,
                req.escalation_call_days,
                req.call_start_hour,
                req.call_end_hour,
                req.max_call_retries,
                req.max_concurrent_calls,
                tenant["id"],
            ),
        )
        conn.commit()
    return get_calling_config(req.tenant_slug)


@app.get("/api/calling/logs")
def list_calling_logs(
    request: Request,
    tenant_slug: str = "default-client",
    call_status: str = "ALL",
    trigger_reason: str = "ALL",
    state: str = "ALL",
    language_code: str = "ALL",
    search: str = "",
    limit: int = Query(default=200, ge=1, le=1000),
) -> dict[str, Any]:
    allowed_states = _allowed_states_from_request(request)
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, tenant_slug)
        rows = conn.execute(
            """
            SELECT cl.*
            FROM cb_call_logs cl
            WHERE cl.tenant_id = %s::uuid
              AND (%s = 'ALL' OR cl.call_status = %s)
              AND (%s = 'ALL' OR cl.trigger_reason = %s)
              AND (%s = 'ALL' OR LOWER(COALESCE(cl.state, '')) = LOWER(%s))
              AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(cl.state, '')) = ANY(%s::text[]))
              AND (%s = 'ALL' OR LOWER(COALESCE(cl.language_code, '')) = LOWER(%s))
              AND (
                %s = ''
                OR cl.enterprise_name ILIKE '%%' || %s || '%%'
                OR COALESCE(cl.rmf_code, '') ILIKE '%%' || %s || '%%'
                OR COALESCE(cl.whatsapp_no, '') ILIKE '%%' || %s || '%%'
                OR COALESCE(cl.workflow_run_name, '') ILIKE '%%' || %s || '%%'
              )
            ORDER BY cl.created_at DESC
            LIMIT %s::int
            """,
            (
                tenant["id"],
                call_status,
                call_status,
                trigger_reason,
                trigger_reason,
                state,
                state,
                allowed_states,
                allowed_states,
                language_code,
                language_code,
                search,
                search,
                search,
                search,
                search,
                limit,
            ),
        ).fetchall()

        stats = conn.execute(
            """
            SELECT
              COUNT(*)::int AS total_calls,
              COUNT(*) FILTER (WHERE call_status IN ('QUEUED', 'INITIATED'))::int AS active_calls,
              COUNT(*) FILTER (WHERE call_status = 'COMPLETED')::int AS completed_calls,
              COUNT(*) FILTER (WHERE call_disposition = 'YES_ARRIVED')::int AS yes_verified_calls,
              COUNT(*) FILTER (WHERE trigger_reason = 'DISPATCH_ALERT')::int AS dispatch_calls,
              COUNT(*) FILTER (WHERE department_routed IS NOT NULL)::int AS escalated_calls,
              COUNT(*) FILTER (WHERE COALESCE(recording_url, '') <> '')::int AS recordings_ready,
              COALESCE(AVG(NULLIF(duration_sec, 0)), 0)::int AS avg_duration_sec
            FROM cb_call_logs
            WHERE tenant_id = %s::uuid
              AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY(%s::text[]))
            """,
            (tenant["id"], allowed_states, allowed_states),
        ).fetchone()
    return {"ok": True, "calls": rows, "stats": stats or {}}


def _db_reap_stale_calls(conn, tenant_id: Any, stale_minutes: int = 30) -> int:
    rows = conn.execute(
        """
        UPDATE cb_call_logs
        SET call_status = 'NO_ANSWER',
            call_disposition = COALESCE(call_disposition, 'NO_ANSWER'),
            error_message = COALESCE(NULLIF(error_message, ''), 'Timed out waiting for post-call webhook'),
            completed_at = COALESCE(completed_at, NOW()),
            updated_at = NOW()
        WHERE tenant_id = %s::uuid
          AND call_status = 'INITIATED'
          AND completed_at IS NULL
          AND created_at < NOW() - (%s * INTERVAL '1 minute')
        RETURNING id, group_id, payment_invoice_id, trigger_reason
        """,
        (tenant_id, max(5, int(stale_minutes))),
    ).fetchall()
    for r in rows:
        if r.get("payment_invoice_id"):
            conn.execute(
                "UPDATE cb_payment_invoices SET call_status = 'NO_ANSWER', call_outcome = COALESCE(call_outcome, 'NO_ANSWER'), updated_at = NOW() WHERE id = %s::uuid AND call_status = 'INITIATED'",
                (r["payment_invoice_id"],),
            )
        if r.get("group_id"):
            if str(r.get("trigger_reason") or "").upper() == "DISPATCH_ALERT":
                conn.execute(
                    "UPDATE cb_vendor_groups SET dispatch_call_status = 'NO_ANSWER', last_call_status = 'NO_ANSWER', updated_at = NOW() WHERE id = %s::uuid AND dispatch_call_status = 'INITIATED'",
                    (r["group_id"],),
                )
            else:
                conn.execute(
                    "UPDATE cb_vendor_groups SET escalation_call_status = 'NO_ANSWER', last_call_status = 'NO_ANSWER', updated_at = NOW() WHERE id = %s::uuid AND escalation_call_status = 'INITIATED'",
                    (r["group_id"],),
                )
    return len(rows)


def _db_prepare_and_enqueue_calling_batch(
    req: CallingEnqueueRequest,
    allowed_states: list[str],
) -> dict[str, Any]:
    with db.connection() as conn:
        tenant, rules_map = _load_dograh_runtime(conn, req.tenant_slug)

        if req.respect_auto_flag:
            if req.mode == "DISPATCH_ALERT" and not tenant["auto_call_on_dispatch"]:
                return {"skip": {"ok": True, "mode": req.mode, "skipped": True, "reason": "auto_call_on_dispatch disabled", "candidateCount": 0, "initiatedCount": 0, "queuedCount": 0, "failedCount": 0, "calls": []}}
            if req.mode == "ZERO_ORDER_15D" and not tenant["auto_call_zero_order"]:
                return {"skip": {"ok": True, "mode": req.mode, "skipped": True, "reason": "auto_call_zero_order disabled", "candidateCount": 0, "initiatedCount": 0, "queuedCount": 0, "failedCount": 0, "calls": []}}
            if req.mode == "PAYMENT_UNPAID" and not tenant["auto_call_on_unpaid"]:
                return {"skip": {"ok": True, "mode": req.mode, "skipped": True, "reason": "auto_call_on_unpaid disabled", "candidateCount": 0, "initiatedCount": 0, "queuedCount": 0, "failedCount": 0, "calls": []}}

        if req.respect_calling_hours and not is_within_ist_hours(int(tenant["call_start_hour"] or 10), int(tenant["call_end_hour"] or 19)):
            return {
                "skip": {
                    "ok": True,
                    "mode": req.mode,
                    "skipped": True,
                    "reason": "outside_ist_calling_hours",
                    "candidateCount": 0,
                    "initiatedCount": 0,
                    "queuedCount": 0,
                    "failedCount": 0,
                    "calls": [],
                }
            }

        candidates: list[dict[str, Any]] = []

        if req.mode == "SINGLE_VENDOR":
            resolved_phone = (req.whatsapp_no or "").strip()
            resolved_name = req.enterprise_name or ""
            resolved_state = req.state or ""
            resolved_city = req.city or ""
            resolved_group_id = req.group_ids[0] if req.group_ids else None
            resolved_docs = ""
            resolved_rmf = (req.rmf_code or "").strip()
            if not resolved_phone and resolved_group_id:
                g_row = conn.execute(
                    "SELECT id, rmf_code, enterprise_name, whatsapp_no, state, city, dispatch_nos FROM cb_vendor_groups WHERE tenant_id = %s::uuid AND id = %s::uuid LIMIT 1",
                    (tenant["id"], resolved_group_id),
                ).fetchone()
                if g_row:
                    resolved_phone = str(g_row.get("whatsapp_no") or "")
                    resolved_rmf = resolved_rmf or str(g_row.get("rmf_code") or "")
                    resolved_name = resolved_name or str(g_row.get("enterprise_name") or "")
                    resolved_state = resolved_state or str(g_row.get("state") or "")
                    resolved_city = resolved_city or str(g_row.get("city") or "")
                    resolved_docs = str(g_row.get("dispatch_nos") or "")
            if not resolved_phone and resolved_rmf:
                r_row = conn.execute(
                    "SELECT id, enterprise_name, whatsapp_no, state, city, dispatch_nos FROM cb_vendor_groups WHERE tenant_id = %s::uuid AND LOWER(TRIM(rmf_code)) = LOWER(TRIM(%s)) AND COALESCE(NULLIF(TRIM(whatsapp_no), ''), '') <> '' ORDER BY billing_date DESC, created_at DESC LIMIT 1",
                    (tenant["id"], resolved_rmf),
                ).fetchone()
                if not r_row:
                    r_row = conn.execute(
                        "SELECT NULL::uuid AS id, enterprise_name, whatsapp_no, state, city, '' AS dispatch_nos FROM cb_franchisee_master WHERE tenant_id = %s::uuid AND LOWER(TRIM(rmf_code)) = LOWER(TRIM(%s)) AND COALESCE(NULLIF(TRIM(whatsapp_no), ''), '') <> '' LIMIT 1",
                        (tenant["id"], resolved_rmf),
                    ).fetchone()
                if r_row:
                    resolved_phone = str(r_row.get("whatsapp_no") or "")
                    resolved_group_id = resolved_group_id or (str(r_row["id"]) if r_row.get("id") else None)
                    resolved_name = resolved_name or str(r_row.get("enterprise_name") or "")
                    resolved_state = resolved_state or str(r_row.get("state") or "")
                    resolved_city = resolved_city or str(r_row.get("city") or "")
                    resolved_docs = str(r_row.get("dispatch_nos") or "")
            if not resolved_phone:
                raise HTTPException(status_code=400, detail="whatsapp_no required for SINGLE_VENDOR calling")
            if not resolved_docs or not resolved_state or not resolved_rmf:
                phone_digits_sv = "".join(ch for ch in resolved_phone if ch.isdigit())
                last10_sv = phone_digits_sv[-10:] if len(phone_digits_sv) >= 10 else phone_digits_sv
                if last10_sv:
                    p_row = conn.execute(
                        """
                        SELECT id, rmf_code, enterprise_name, state, city, dispatch_nos
                        FROM cb_vendor_groups
                        WHERE tenant_id = %s::uuid
                          AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                        ORDER BY billing_date DESC, created_at DESC
                        LIMIT 1
                        """,
                        (tenant["id"], last10_sv),
                    ).fetchone()
                    if not p_row:
                        p_row = conn.execute(
                            """
                            SELECT NULL::uuid AS id, rmf_code, enterprise_name, state, city, '' AS dispatch_nos
                            FROM cb_franchisee_master
                            WHERE tenant_id = %s::uuid
                              AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                            LIMIT 1
                            """,
                            (tenant["id"], last10_sv),
                        ).fetchone()
                    if p_row:
                        resolved_group_id = resolved_group_id or (str(p_row["id"]) if p_row.get("id") else None)
                        resolved_rmf = resolved_rmf or str(p_row.get("rmf_code") or "")
                        if not resolved_name or resolved_name == "Vendor":
                            resolved_name = str(p_row.get("enterprise_name") or resolved_name or "Vendor")
                        resolved_state = resolved_state or str(p_row.get("state") or "")
                        resolved_city = resolved_city or str(p_row.get("city") or "")
                        resolved_docs = resolved_docs or str(p_row.get("dispatch_nos") or "")
            candidates.append(
                {
                    "group_id": resolved_group_id,
                    "rmf_code": resolved_rmf,
                    "enterprise_name": resolved_name or "Vendor",
                    "whatsapp_no": resolved_phone,
                    "state": resolved_state,
                    "city": resolved_city,
                    "dispatch_nos": resolved_docs,
                    "trigger_reason": "MANUAL",
                    "call_topic": req.call_topic or "Callback delivery confirmation check-in",
                }
            )
        elif req.mode == "DISPATCH_ALERT":
            rows = conn.execute(
                """
                SELECT g.id AS group_id, g.rmf_code, g.enterprise_name, g.whatsapp_no, g.state, g.city,
                       g.dispatch_nos, g.courier_names, g.item_count, g.total_amount
                FROM cb_vendor_groups g
                LEFT JOIN cb_franchisee_master fm
                  ON fm.tenant_id = g.tenant_id AND fm.rmf_code = g.rmf_code
                WHERE g.tenant_id = %s::uuid
                  AND COALESCE(fm.voice_opted_out, FALSE) = FALSE
                  AND COALESCE(g.dispatch_call_status, 'PENDING') = 'PENDING'
                  AND COALESCE(NULLIF(TRIM(g.whatsapp_no), ''), '') <> ''
                  AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR g.id = ANY(%s::uuid[]))
                  AND (%s = 'ALL' OR LOWER(COALESCE(g.state, '')) = LOWER(%s))
                  AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(g.state, '')) = ANY(%s::text[]))
                ORDER BY g.created_at DESC
                LIMIT %s::int
                """,
                (
                    tenant["id"],
                    req.group_ids,
                    req.group_ids or [],
                    req.state_filter,
                    req.state_filter,
                    allowed_states,
                    allowed_states,
                    req.limit,
                ),
            ).fetchall()
            for r in rows:
                candidates.append(
                    {
                        **r,
                        "trigger_reason": "DISPATCH_ALERT",
                        "call_topic": f"Day 0 Dispatch Alert: {r.get('item_count') or 1} items ({r.get('dispatch_nos') or '-'}) dispatched via {r.get('courier_names') or 'courier'}. Please receive the parcel.",
                    }
                )
        elif req.mode == "SELECTED_GROUPS":
            if not req.group_ids:
                raise HTTPException(status_code=400, detail="group_ids required for SELECTED_GROUPS")
            rows = conn.execute(
                """
                SELECT id AS group_id, rmf_code, enterprise_name, whatsapp_no, state, city, dispatch_nos, status
                FROM cb_vendor_groups
                WHERE tenant_id = %s::uuid
                  AND id = ANY(%s::uuid[])
                  AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY(%s::text[]))
                LIMIT %s::int
                """,
                (tenant["id"], req.group_ids, allowed_states, allowed_states, req.limit),
            ).fetchall()
            for r in rows:
                candidates.append(
                    {
                        **r,
                        "trigger_reason": "NOT_ARRIVED" if r.get("status") == "NO" else ("PARTIAL_ISSUE" if r.get("status") == "PARTIAL_ISSUE" else "NO_REPLY"),
                        "call_topic": f"Delivery verification for dispatch {r.get('dispatch_nos') or '-'}",
                    }
                )
        elif req.mode == "PAYMENT_UNPAID":
            rows = conn.execute(
                """
                SELECT p.id AS payment_invoice_id, p.rmf_code, p.enterprise_name, p.whatsapp_no, p.state, p.city,
                       p.invoice_no, p.balance_due AS pending_amount, p.total_amount AS invoice_amount, p.due_date, p.current_status
                FROM cb_payment_invoices p
                LEFT JOIN cb_franchisee_master fm
                  ON fm.tenant_id = p.tenant_id AND fm.rmf_code = p.rmf_code
                WHERE p.tenant_id = %s::uuid
                  AND COALESCE(fm.voice_opted_out, FALSE) = FALSE
                  AND p.current_status IN ('UNPAID', 'PARTIAL', 'OVERDUE')
                  AND p.call_status IN ('NONE', 'NO_ANSWER', 'FAILED')
                  AND COALESCE(p.call_retries, 0) <= %s::int
                  AND COALESCE(NULLIF(TRIM(p.whatsapp_no), ''), '') <> ''
                  AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR p.id = ANY(%s::uuid[]))
                  AND (%s = 'ALL' OR LOWER(COALESCE(p.state, '')) = LOWER(%s))
                  AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(p.state, '')) = ANY(%s::text[]))
                ORDER BY COALESCE(p.balance_due, p.total_amount, 0) DESC, p.due_date ASC NULLS LAST, p.created_at DESC
                LIMIT %s::int
                """,
                (
                    tenant["id"],
                    int(tenant["max_call_retries"] if tenant.get("max_call_retries") is not None else 1),
                    req.payment_invoice_ids,
                    req.payment_invoice_ids or [],
                    req.state_filter,
                    req.state_filter,
                    allowed_states,
                    allowed_states,
                    req.limit,
                ),
            ).fetchall()
            for r in rows:
                amt = float(r.get("pending_amount") or r.get("invoice_amount") or 0)
                due = str(r.get("due_date") or "overdue")
                candidates.append(
                    {
                        **r,
                        "group_id": None,
                        "dispatch_nos": r.get("invoice_no") or "",
                        "trigger_reason": "PAYMENT_UNPAID",
                        "call_topic": f"Payment reminder: Invoice {r.get('invoice_no') or '-'} pending ₹{amt:,.2f} (Due: {due}). Collect payment date / UTR or billing issue.",
                    }
                )
        elif req.mode == "ZERO_ORDER_15D":
            zo = fetch_zero_order_franchisees(
                conn,
                tenant_slug=req.tenant_slug,
                days_back=req.days_back,
                state_filter=req.state_filter,
                limit=req.limit,
            )
            for v in zo.get("vendors") or []:
                if not v.get("whatsapp_no"):
                    continue
                candidates.append(
                    {
                        "group_id": None,
                        "rmf_code": v.get("rmf_code") or "",
                        "enterprise_name": v.get("enterprise_name") or "Vendor",
                        "whatsapp_no": v.get("whatsapp_no"),
                        "state": v.get("state") or "",
                        "city": v.get("city") or "",
                        "dispatch_nos": "",
                        "trigger_reason": "ZERO_ORDER_15D",
                        "call_topic": f"Check-in after {v.get('days_since_last_order') or req.days_back} days with zero orders",
                    }
                )
        else:
            raise HTTPException(status_code=400, detail=f"Unsupported calling mode: {req.mode}")

        conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s::text))", (str(tenant["id"]),))
        _db_reap_stale_calls(conn, tenant["id"], stale_minutes=30)

        # Global 6-hour per-phone cooldown for automated batch campaigns so a vendor is never double-called same day
        is_batch_auto = req.mode in ("DISPATCH_ALERT", "ZERO_ORDER_15D", "PAYMENT_UNPAID") and not req.simulate_outcome
        seen_batch_phones: set[str] = set()
        inserted_rows: list[dict[str, Any]] = []
        base_ts = int(datetime.now(timezone.utc).timestamp())
        for idx, item in enumerate(candidates):
            phone_digits = "".join(ch for ch in str(item.get("whatsapp_no") or "") if ch.isdigit())
            last10 = phone_digits[-10:] if len(phone_digits) >= 10 else phone_digits
            if is_batch_auto and last10:
                if last10 in seen_batch_phones:
                    continue
                recent_hit = conn.execute(
                    """
                    SELECT 1 FROM cb_call_logs
                    WHERE tenant_id = %s::uuid
                      AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                      AND call_status IN ('QUEUED', 'INITIATED', 'COMPLETED')
                      AND created_at >= NOW() - INTERVAL '6 hours'
                    LIMIT 1
                    """,
                    (tenant["id"], last10),
                ).fetchone()
                if recent_hit:
                    continue
                seen_batch_phones.add(last10)

            lang_code, lang_label = resolve_voice_language(item.get("state"), rules_map, req.language_code or "en")
            if req.language_code and req.mode == "SINGLE_VENDOR":
                lang_code, lang_label = resolve_voice_language("", {}, req.language_code)

            hist_parts: list[str] = []
            if last10:
                prev_calls = conn.execute(
                    """
                    SELECT trigger_reason, COALESCE(call_disposition, call_status) AS outcome, COALESCE(ai_summary, '') AS summary
                    FROM cb_call_logs
                    WHERE tenant_id = %s::uuid
                      AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                    ORDER BY created_at DESC
                    LIMIT 2
                    """,
                    (tenant["id"], last10),
                ).fetchall()
                for pc in prev_calls:
                    hist_parts.append(f"PrevCall({pc.get('trigger_reason')}:{pc.get('outcome')}): {str(pc.get('summary') or '')[:90]}")
                prev_msgs = conn.execute(
                    """
                    SELECT direction, COALESCE(message_body, '') AS body
                    FROM cb_message_logs
                    WHERE tenant_id = %s::uuid
                      AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                      AND COALESCE(message_body, '') <> ''
                    ORDER BY created_at DESC
                    LIMIT 2
                    """,
                    (tenant["id"], last10),
                ).fetchall()
                for pm in prev_msgs:
                    hist_parts.append(f"WA({pm.get('direction')}): {str(pm.get('body') or '')[:80]}")

            order_ref = str(item.get("dispatch_nos") or item.get("invoice_no") or "").strip()
            init_ctx: dict[str, Any] = {
                "company_name": str(tenant.get("brand_name") or "Riyansh Ops"),
                "order_id": order_ref,
                "callback_mode": str(item.get("trigger_reason") or req.mode),
                "previous_call_history": " | ".join(hist_parts)[:400],
            }
            if item.get("rmf_code"):
                init_ctx["rmf_code"] = str(item["rmf_code"])
            if item.get("state"):
                init_ctx["state"] = str(item["state"])
            if item.get("city"):
                init_ctx["city"] = str(item["city"])
            if item.get("courier_names"):
                init_ctx["courier_name"] = str(item["courier_names"])
            if item.get("item_count") is not None:
                init_ctx["item_count"] = str(item["item_count"])
            amt_val = item.get("pending_amount") if item.get("pending_amount") is not None else item.get("total_amount")
            if amt_val is not None:
                init_ctx["amount"] = str(amt_val)
            if item.get("due_date"):
                init_ctx["due_date"] = str(item["due_date"])
            init_meta = {"initial_context": init_ctx}
            session_id = f"cb-call-{item.get('rmf_code') or 'vendor'}-{base_ts}-{idx}"
            row = conn.execute(
                """
                INSERT INTO cb_call_logs (
                  tenant_id, group_id, payment_invoice_id, rmf_code, enterprise_name, whatsapp_no, state, city,
                  trigger_reason, language_code, language_label, provider, endpoint_mode,
                  workflow_id, session_id, call_topic, call_status, raw_payload_json
                )
                VALUES (
                  %s::uuid, %s::uuid, %s::uuid, %s, %s, %s, %s, %s,
                  %s, %s, %s, 'DOGRAH', %s,
                  %s, %s, %s, 'QUEUED', %s::jsonb
                )
                RETURNING *
                """,
                (
                    tenant["id"],
                    item.get("group_id"),
                    item.get("payment_invoice_id"),
                    item.get("rmf_code") or "",
                    item.get("enterprise_name") or "Unknown Vendor",
                    str(item.get("whatsapp_no") or ""),
                    item.get("state") or "",
                    item.get("city") or "",
                    item.get("trigger_reason") or "MANUAL",
                    lang_code,
                    lang_label,
                    tenant["dograh_endpoint_mode"],
                    int(tenant["dograh_workflow_id"] or 1),
                    session_id,
                    item.get("call_topic") or "",
                    Jsonb(init_meta),
                ),
            ).fetchone()
            assert row is not None
            row["_dispatch_nos"] = str(item.get("dispatch_nos") or "")
            inserted_rows.append(row)

            if item.get("payment_invoice_id"):
                conn.execute(
                    """
                    UPDATE cb_payment_invoices
                    SET call_status = 'QUEUED',
                        call_log_id = %s::uuid,
                        call_retries = COALESCE(call_retries, 0) + 1,
                        updated_at = NOW()
                    WHERE id = %s::uuid
                    """,
                    (row["id"], item["payment_invoice_id"]),
                )

            if item.get("group_id"):
                if (item.get("trigger_reason") or "").upper() == "DISPATCH_ALERT":
                    conn.execute(
                        "UPDATE cb_vendor_groups SET dispatch_call_status = 'QUEUED', last_call_status = 'QUEUED', updated_at = NOW() WHERE id = %s::uuid",
                        (item["group_id"],),
                    )
                else:
                    conn.execute(
                        """
                        UPDATE cb_vendor_groups
                        SET escalation_call_status = 'QUEUED',
                            escalation_call_retries = COALESCE(escalation_call_retries, 0) + 1,
                            last_call_status = 'QUEUED',
                            updated_at = NOW()
                        WHERE id = %s::uuid
                        """,
                        (item["group_id"],),
                    )
        conn.commit()
        return {"tenant": tenant, "insertedRows": inserted_rows}


def _db_claim_queued_calls_for_dispatch(
    tenant_slug: str,
    *,
    only_call_ids: list[str] | None = None,
    ignore_slot_cap: bool = False,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, tenant_slug)
        conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s::text))", (str(tenant["id"]),))
        _db_reap_stale_calls(conn, tenant["id"], stale_minutes=30)

        active_row = conn.execute(
            "SELECT COUNT(*)::int AS active_cnt FROM cb_call_logs WHERE tenant_id = %s::uuid AND call_status = 'INITIATED'",
            (tenant["id"],),
        ).fetchone()
        active_cnt = int((active_row or {}).get("active_cnt") or 0)
        max_conc = int(tenant.get("max_concurrent_calls") or 3)
        slots = 50 if ignore_slot_cap else _compute_available_call_slots(max_conc, active_cnt)
        if slots <= 0:
            conn.commit()
            return tenant, []

        if only_call_ids:
            due = conn.execute(
                """
                SELECT * FROM cb_call_logs
                WHERE tenant_id = %s::uuid AND call_status = 'QUEUED' AND id = ANY(%s::uuid[])
                ORDER BY created_at ASC
                LIMIT %s::int
                FOR UPDATE SKIP LOCKED
                """,
                (tenant["id"], only_call_ids, slots),
            ).fetchall()
        else:
            due = conn.execute(
                """
                SELECT * FROM cb_call_logs
                WHERE tenant_id = %s::uuid AND call_status = 'QUEUED'
                ORDER BY created_at ASC
                LIMIT %s::int
                FOR UPDATE SKIP LOCKED
                """,
                (tenant["id"], slots),
            ).fetchall()

        claimed: list[dict[str, Any]] = []
        for row in due:
            upd = conn.execute(
                "UPDATE cb_call_logs SET call_status = 'INITIATED', updated_at = NOW() WHERE id = %s::uuid RETURNING *",
                (row["id"],),
            ).fetchone()
            if upd:
                claimed.append(upd)
        conn.commit()
        return tenant, claimed


def _db_finalize_dispatch_attempt(call_row: dict[str, Any], trig: dict[str, Any]) -> dict[str, Any]:
    call_status = "INITIATED" if trig.get("ok") else "FAILED"
    existing_raw = call_row.get("raw_payload_json") if isinstance(call_row.get("raw_payload_json"), dict) else {}
    merged_raw = {
        **existing_raw,
        "sent_payload": trig.get("sent_payload") or existing_raw.get("sent_payload"),
        "dograh_response": trig.get("raw") or {},
    }
    with db.connection() as conn:
        updated = conn.execute(
            """
            UPDATE cb_call_logs
            SET call_status = %s,
                provider = %s,
                endpoint_mode = %s,
                workflow_run_id = COALESCE(%s, workflow_run_id),
                workflow_run_name = COALESCE(%s, workflow_run_name),
                error_message = %s,
                raw_payload_json = %s::jsonb,
                completed_at = CASE WHEN %s = 'FAILED' THEN NOW() ELSE completed_at END,
                updated_at = NOW()
            WHERE id = %s::uuid
            RETURNING *
            """,
            (
                call_status,
                trig.get("provider") or "DOGRAH",
                trig.get("endpoint_mode") or call_row.get("endpoint_mode"),
                trig.get("workflow_run_id"),
                trig.get("workflow_run_name"),
                trig.get("error"),
                Jsonb(merged_raw),
                call_status,
                call_row["id"],
            ),
        ).fetchone()
        if call_row.get("payment_invoice_id"):
            conn.execute(
                "UPDATE cb_payment_invoices SET call_status = %s, last_called_at = NOW(), updated_at = NOW() WHERE id = %s::uuid",
                (call_status, call_row["payment_invoice_id"]),
            )
        if call_row.get("group_id"):
            if str(call_row.get("trigger_reason") or "").upper() == "DISPATCH_ALERT":
                conn.execute(
                    "UPDATE cb_vendor_groups SET dispatch_call_status = %s, dispatch_called_at = NOW(), last_call_status = %s, last_called_at = NOW(), updated_at = NOW() WHERE id = %s::uuid",
                    (call_status, call_status, call_row["group_id"]),
                )
            else:
                conn.execute(
                    "UPDATE cb_vendor_groups SET escalation_call_status = %s, escalation_called_at = NOW(), last_call_status = %s, last_called_at = NOW(), updated_at = NOW() WHERE id = %s::uuid",
                    (call_status, call_status, call_row["group_id"]),
                )
        conn.commit()
        assert updated is not None
        return updated


async def _dispatch_single_claimed_call(tenant: dict[str, Any], call_row: dict[str, Any]) -> dict[str, Any]:
    e164_phone = format_e164_phone(call_row.get("whatsapp_no"))
    raw_meta = call_row.get("raw_payload_json") if isinstance(call_row.get("raw_payload_json"), dict) else {}
    ctx_meta = raw_meta.get("initial_context") if isinstance(raw_meta.get("initial_context"), dict) else {}
    trig = await initiate_dograh_call(
        base_url=tenant["dograh_base_url"],
        trigger_uuid=tenant["dograh_trigger_uuid"],
        workflow_id=int(call_row.get("workflow_id") or tenant["dograh_workflow_id"] or 1),
        endpoint_mode=tenant["dograh_endpoint_mode"],
        api_key=settings.dograh_api_key,
        phone_number=e164_phone,
        customer_name=str(call_row.get("enterprise_name") or "Vendor"),
        call_topic=str(call_row.get("call_topic") or "Dispatch confirmation"),
        language_label=str(call_row.get("language_label") or "English"),
        session_id=str(call_row.get("session_id") or f"cb-call-{call_row['id']}"),
        company_name=str(ctx_meta.get("company_name") or tenant.get("brand_name") or "Riyansh Ops"),
        order_id=str(ctx_meta.get("order_id") or ""),
        callback_mode=str(ctx_meta.get("callback_mode") or call_row.get("trigger_reason") or "MANUAL"),
        previous_call_history=str(ctx_meta.get("previous_call_history") or ""),
        extra_context={
            k: ctx_meta[k]
            for k in ("rmf_code", "state", "city", "courier_name", "item_count", "amount", "due_date")
            if ctx_meta.get(k) not in (None, "")
        },
    )
    updated = await asyncio.to_thread(_db_finalize_dispatch_attempt, call_row, trig)
    return {"ok": bool(trig.get("ok")), "callLog": updated}


async def _drain_calling_queue(
    tenant_slug: str,
    *,
    only_call_ids: list[str] | None = None,
    ignore_slot_cap: bool = False,
) -> dict[str, Any]:
    dispatched: list[dict[str, Any]] = []
    initiated_count = 0
    failed_count = 0

    for _ in range(5):
        tenant, claimed = await asyncio.to_thread(
            _db_claim_queued_calls_for_dispatch,
            tenant_slug,
            only_call_ids=only_call_ids,
            ignore_slot_cap=ignore_slot_cap,
        )
        if not claimed:
            break
        outcomes = await asyncio.gather(*[_dispatch_single_claimed_call(tenant, row) for row in claimed])
        any_failed = False
        for out in outcomes:
            dispatched.append(out["callLog"])
            if out["ok"]:
                initiated_count += 1
            else:
                failed_count += 1
                any_failed = True
        if not any_failed:
            break

    return {"dispatched": dispatched, "initiatedCount": initiated_count, "failedCount": failed_count}


def _schedule_calling_drain(tenant_slug: str) -> None:
    try:
        task = asyncio.create_task(_drain_calling_queue(tenant_slug))
    except RuntimeError:
        return
    _background_tasks.add(task)
    task.add_done_callback(lambda t: _background_tasks.discard(t))


@app.post("/api/calling/drain")
async def drain_calling_queue(tenant_slug: str = "default-client") -> dict[str, Any]:
    """Reaps stale INITIATED calls (>15m) and dispatches any QUEUED calls up to free slots."""
    out = await _drain_calling_queue(tenant_slug)
    return {
        "ok": True,
        "initiatedCount": out["initiatedCount"],
        "failedCount": out["failedCount"],
        "dispatchedCount": len(out["dispatched"]),
    }


@app.post("/api/calling/enqueue")
async def enqueue_calling_batch(req: CallingEnqueueRequest, request: Request) -> dict[str, Any]:
    allowed_states = _allowed_states_from_request(request)
    prep = await asyncio.to_thread(_db_prepare_and_enqueue_calling_batch, req, allowed_states)
    if prep.get("skip"):
        return prep["skip"]

    tenant = prep["tenant"]
    inserted_rows: list[dict[str, Any]] = prep["insertedRows"]
    dispatch_nos_map = {str(r["id"]): str(r.get("_dispatch_nos") or "") for r in inserted_rows}
    batch_ids = [str(r["id"]) for r in inserted_rows]

    drain_res = await _drain_calling_queue(
        req.tenant_slug,
        only_call_ids=batch_ids,
        ignore_slot_cap=bool(req.simulate_outcome),
    )
    dispatched_by_id = {str(r["id"]): r for r in drain_res["dispatched"]}

    results: list[dict[str, Any]] = []
    for row in inserted_rows:
        rid = str(row["id"])
        cur = dispatched_by_id.get(rid) or row
        if req.simulate_outcome and cur.get("call_status") == "INITIATED":
            sim = build_simulated_outcome_payload(
                enterprise_name=str(cur.get("enterprise_name") or "Vendor"),
                language_code=str(cur.get("language_code") or "en"),
                trigger_reason=str(cur.get("trigger_reason") or "MANUAL"),
                disposition=req.simulate_outcome,
                dispatch_nos=dispatch_nos_map.get(rid, ""),
            )
            completed = await _apply_call_completion(
                tenant_slug=req.tenant_slug,
                call_row=cur,
                call_status=sim["call_status"],
                raw_disposition=sim["call_disposition"],
                recording_url=sim["recording_url"],
                transcript_url="",
                transcript_text=sim["transcript_text"],
                ai_summary=sim["ai_summary"],
                duration_sec=sim["duration_sec"],
                cost_info={},
                raw_payload={"simulated": True, **sim},
                trigger_drain=False,
            )
            results.append(completed["callLog"])
        else:
            row.pop("_dispatch_nos", None)
            results.append(cur)

    queued_count = sum(1 for r in results if r.get("call_status") == "QUEUED")
    return {
        "ok": True,
        "mode": req.mode,
        "candidateCount": len(inserted_rows),
        "initiatedCount": drain_res["initiatedCount"],
        "queuedCount": queued_count,
        "failedCount": drain_res["failedCount"],
        "maxConcurrentCalls": int(tenant.get("max_concurrent_calls") or 3),
        "calls": results,
    }


def _db_load_call_for_sync(tenant_slug: str, call_log_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, tenant_slug)
        call_row = conn.execute(
            "SELECT * FROM cb_call_logs WHERE id = %s::uuid AND tenant_id = %s::uuid LIMIT 1",
            (call_log_id, tenant["id"]),
        ).fetchone()
        if not call_row:
            raise HTTPException(status_code=404, detail="Call log not found")
        return tenant, call_row


@app.post("/api/calling/runs/{call_log_id}/sync")
async def sync_dograh_call_run(
    call_log_id: str,
    tenant_slug: str = "default-client",
    simulate_outcome: str | None = None,
) -> dict[str, Any]:
    tenant, call_row = await asyncio.to_thread(_db_load_call_for_sync, tenant_slug, call_log_id)

    if simulate_outcome or call_row.get("provider") == "SIMULATOR" or not settings.dograh_api_key:
        sim = build_simulated_outcome_payload(
            enterprise_name=str(call_row.get("enterprise_name") or "Vendor"),
            language_code=str(call_row.get("language_code") or "en"),
            trigger_reason=str(call_row.get("trigger_reason") or "MANUAL"),
            disposition=simulate_outcome or "YES_ARRIVED",
        )
        return await _apply_call_completion(
            tenant_slug=tenant_slug,
            call_row=call_row,
            call_status=sim["call_status"],
            raw_disposition=sim["call_disposition"],
            recording_url="",
            transcript_url="",
            transcript_text=sim["transcript_text"],
            ai_summary=sim["ai_summary"],
            duration_sec=sim["duration_sec"],
            cost_info={},
            raw_payload={"simulatedSync": True},
        )

    if not call_row.get("workflow_run_id"):
        raise HTTPException(status_code=400, detail="Call log has no Dograh workflow_run_id to poll")

    details = await fetch_dograh_run_details(
        base_url=tenant["dograh_base_url"],
        workflow_id=int(call_row.get("workflow_id") or tenant["dograh_workflow_id"] or 1),
        run_id=int(call_row["workflow_run_id"]),
        api_key=settings.dograh_api_key,
    )
    if not details.get("ok"):
        raise HTTPException(status_code=502, detail=details.get("error") or "Failed to sync from Dograh")

    gathered = details.get("gathered_context") or {}
    disp = str(gathered.get("call_disposition") or gathered.get("outcome") or details.get("status") or "")
    return await _apply_call_completion(
        tenant_slug=tenant_slug,
        call_row=call_row,
        call_status=details.get("status") or "COMPLETED",
        raw_disposition=disp,
        recording_url=details.get("recording_url") or "",
        transcript_url=details.get("transcript_url") or "",
        transcript_text=details.get("transcript_text") or "",
        ai_summary=str(gathered.get("concern_summary") or gathered.get("summary") or ""),
        duration_sec=int((details.get("data") or {}).get("duration_sec") or 0),
        cost_info=details.get("cost_info") or {},
        raw_payload=details.get("data") or {},
    )


def _db_load_initiated_calls_for_reconcile(tenant_slug: str, min_age_minutes: int = 5, limit: int = 15) -> tuple[dict[str, Any], list[dict[str, Any]], int]:
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, tenant_slug)
        stale_candidates = conn.execute(
            """
            SELECT * FROM cb_call_logs
            WHERE tenant_id = %s::uuid
              AND provider = 'DOGRAH'
              AND call_status = 'INITIATED'
              AND workflow_run_id IS NOT NULL
              AND created_at < NOW() - (%s * INTERVAL '1 minute')
            ORDER BY created_at ASC
            LIMIT %s::int
            """,
            (tenant["id"], max(1, int(min_age_minutes)), max(1, min(int(limit), 50))),
        ).fetchall()
        reaped = _db_reap_stale_calls(conn, tenant["id"], stale_minutes=30)
        conn.commit()
        return tenant, stale_candidates, reaped


@app.post("/api/calling/reconcile")
async def reconcile_initiated_dograh_calls(
    tenant_slug: str = "default-client",
    min_age_minutes: int = 5,
    limit: int = 15,
) -> dict[str, Any]:
    """Actively polls Dograh run status for missed/delayed post-call webhooks before reaping stale calls."""
    tenant, candidates, reaped = await asyncio.to_thread(
        _db_load_initiated_calls_for_reconcile,
        tenant_slug,
        min_age_minutes,
        limit,
    )
    recovered = 0
    if settings.dograh_api_key:
        for row in candidates:
            details = await fetch_dograh_run_details(
                base_url=tenant["dograh_base_url"],
                workflow_id=int(row.get("workflow_id") or tenant["dograh_workflow_id"] or 1),
                run_id=int(row["workflow_run_id"]),
                api_key=settings.dograh_api_key,
            )
            if not details.get("ok"):
                continue
            status_upper = str(details.get("status") or "").upper()
            if status_upper in ("COMPLETED", "FAILED", "ERROR", "CANCELLED", "NO_ANSWER"):
                gathered = details.get("gathered_context") or {}
                disp = str(gathered.get("call_disposition") or gathered.get("outcome") or status_upper)
                await _apply_call_completion(
                    tenant_slug=tenant_slug,
                    call_row=row,
                    call_status=status_upper,
                    raw_disposition=disp,
                    recording_url=details.get("recording_url") or "",
                    transcript_url=details.get("transcript_url") or "",
                    transcript_text=details.get("transcript_text") or "",
                    ai_summary=str(gathered.get("concern_summary") or gathered.get("summary") or ""),
                    duration_sec=int((details.get("data") or {}).get("duration_sec") or 0),
                    cost_info=details.get("cost_info") or {},
                    raw_payload=details.get("data") or {},
                    trigger_drain=False,
                )
                recovered += 1
    return {"ok": True, "checkedCount": len(candidates), "recoveredCount": recovered, "reapedStaleCount": reaped}


def _db_resolve_or_create_webhook_call(req: CallingWebhookRequest, run_id_num: int | None) -> tuple[dict[str, Any], dict[str, Any]]:
    with db.connection() as conn:
        tenant, rules_map = _load_dograh_runtime(conn, req.tenant_slug)
        call_row = None
        if req.call_log_id:
            call_row = conn.execute(
                "SELECT * FROM cb_call_logs WHERE id = %s::uuid AND tenant_id = %s::uuid LIMIT 1",
                (req.call_log_id, tenant["id"]),
            ).fetchone()
        elif run_id_num is not None:
            call_row = conn.execute(
                "SELECT * FROM cb_call_logs WHERE tenant_id = %s::uuid AND workflow_run_id = %s LIMIT 1",
                (tenant["id"], run_id_num),
            ).fetchone()

        if not call_row:
            digits = "".join(ch for ch in str(req.phone_number or "") if ch.isdigit())
            group_row = None
            if len(digits) >= 10:
                group_row = conn.execute(
                    """
                    SELECT id, rmf_code, enterprise_name, whatsapp_no, state, city
                    FROM cb_vendor_groups
                    WHERE tenant_id = %s::uuid
                      AND REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\\D', '', 'g') LIKE '%%' || %s
                    ORDER BY billing_date DESC, created_at DESC
                    LIMIT 1
                    """,
                    (tenant["id"], digits[-10:]),
                ).fetchone()

            lang_code, lang_label = resolve_voice_language((group_row or {}).get("state"), rules_map, "en")
            call_row = conn.execute(
                """
                INSERT INTO cb_call_logs (
                  tenant_id, group_id, rmf_code, enterprise_name, whatsapp_no, state, city,
                  trigger_reason, language_code, language_label, provider, workflow_id,
                  workflow_run_id, call_status
                )
                VALUES (
                  %s::uuid, %s::uuid, %s, %s, %s, %s, %s,
                  'MANUAL', %s, %s, 'DOGRAH', %s,
                  %s, 'COMPLETED'
                )
                RETURNING *
                """,
                (
                    tenant["id"],
                    (group_row or {}).get("id"),
                    (group_row or {}).get("rmf_code") or "",
                    req.customer_name or (group_row or {}).get("enterprise_name") or "Vendor",
                    digits or req.phone_number or "",
                    (group_row or {}).get("state") or "",
                    (group_row or {}).get("city") or "",
                    lang_code,
                    lang_label,
                    int(tenant["dograh_workflow_id"] or 1),
                    run_id_num,
                ),
            ).fetchone()
            conn.commit()
        assert call_row is not None
        return tenant, call_row


@app.post("/api/calling/webhook")
async def ingest_calling_webhook(req: CallingWebhookRequest) -> dict[str, Any]:
    """Post-call webhook receiver (Dograh direct or forwarded via n8n dograh-lecture-call-result)."""
    run_id_num: int | None = req.workflow_run_id
    if run_id_num is None and req.call_id is not None:
        try:
            run_id_num = int(str(req.call_id).strip())
        except ValueError:
            run_id_num = None

    _, call_row = await asyncio.to_thread(_db_resolve_or_create_webhook_call, req, run_id_num)

    transcript_txt = (req.transcript_text or "").strip()
    if not transcript_txt and req.transcript_url and settings.dograh_api_key:
        try:
            async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
                t_resp = await client.get(req.transcript_url, headers={"X-API-Key": settings.dograh_api_key})
                if t_resp.is_success:
                    transcript_txt = t_resp.text.strip()[:12000]
        except Exception:
            pass

    best_disp, merged_ctx = _extract_webhook_call_disposition(
        call_disposition=req.call_disposition,
        outcome=req.outcome,
        call_status=req.call_status,
        raw_payload=req.raw_payload,
        gathered_context=req.gathered_context,
    )
    merged_raw = dict(req.raw_payload or req.model_dump())
    if merged_ctx:
        merged_raw["gathered_context"] = merged_ctx
    ai_sum = req.ai_summary or str(merged_ctx.get("concern_summary") or merged_ctx.get("summary") or "").strip() or None

    completed = await _apply_call_completion(
        tenant_slug=req.tenant_slug,
        call_row=call_row,
        call_status=req.call_status or "COMPLETED",
        raw_disposition=best_disp,
        recording_url=(req.recording_url or "").strip(),
        transcript_url=(req.transcript_url or "").strip(),
        transcript_text=transcript_txt,
        ai_summary=ai_sum,
        duration_sec=req.duration_sec,
        cost_info=req.cost_info,
        raw_payload=merged_raw,
    )
    return {"ok": True, **completed}


def _db_get_recording_url(tenant_slug: str, call_log_id: str) -> str | None:
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, tenant_slug)
        row = conn.execute(
            "SELECT recording_url FROM cb_call_logs WHERE id = %s::uuid AND tenant_id = %s::uuid LIMIT 1",
            (call_log_id, tenant["id"]),
        ).fetchone()
        return str(row["recording_url"]) if row and row.get("recording_url") else None


@app.get("/api/calling/recording/{call_log_id}")
async def proxy_call_recording(call_log_id: str, tenant_slug: str = "default-client") -> Response:
    """Streams Dograh audio recording (following 302 redirects) without exposing X-API-Key to browsers."""
    rec_url = await asyncio.to_thread(_db_get_recording_url, tenant_slug, call_log_id)
    if not rec_url:
        raise HTTPException(status_code=404, detail="Call recording URL not available yet")
    headers = {"X-API-Key": settings.dograh_api_key} if settings.dograh_api_key else {}
    try:
        async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as client:
            resp = await client.get(rec_url, headers=headers)
            if not resp.is_success:
                raise HTTPException(status_code=resp.status_code, detail=f"Recording fetch HTTP {resp.status_code}")
            ctype = resp.headers.get("content-type", "audio/mpeg")
            return Response(content=resp.content, media_type=ctype)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Failed to stream recording: {exc}")


# ── Module 3: Payment Collection & Accounts Portal Endpoints ────────────────


class PaymentConfigPatchRequest(BaseModel):
    tenant_slug: str = "default-client"
    auto_wa_on_paid: bool | None = None
    auto_call_on_unpaid: bool | None = None
    payment_paid_template_name: str | None = None
    payment_paid_message_template: str | None = None


class PaymentNotifyPaidRequest(BaseModel):
    tenant_slug: str = "default-client"
    invoice_ids: list[str] = Field(default_factory=list)
    only_unsent: bool = True
    force_template: bool = False
    limit: int = Field(default=200, ge=1, le=500)


class PaymentNotifyUnpaidRequest(BaseModel):
    tenant_slug: str = "default-client"
    invoice_ids: list[str] = Field(default_factory=list)
    ptp_due_only: bool = False
    force_template: bool = False
    custom_message: str | None = None
    limit: int = Field(default=100, ge=1, le=300)


class PaymentEnqueueCallsRequest(BaseModel):
    tenant_slug: str = "default-client"
    invoice_ids: list[str] = Field(default_factory=list)
    state_filter: str = "ALL"
    limit: int = Field(default=50, ge=1, le=200)
    respect_auto_flag: bool = False
    respect_calling_hours: bool = False
    simulate_outcome: str | None = None


class PaymentInvoicePatchRequest(BaseModel):
    tenant_slug: str = "default-client"
    current_status: str | None = None
    paid_amount: float | None = None
    pending_amount: float | None = None
    collected_utr: str | None = None
    promise_to_pay_date: str | None = None
    vendor_remark: str | None = None
    send_paid_receipt: bool = False


@app.get("/api/payments/config")
def get_payment_config(tenant_slug: str = "default-client") -> dict[str, Any]:
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, tenant_slug)
    return {
        "ok": True,
        "config": {
            "tenantSlug": tenant["tenant_slug"],
            "autoWaOnPaid": bool(tenant.get("auto_wa_on_paid", True)),
            "autoCallOnUnpaid": bool(tenant.get("auto_call_on_unpaid", True)),
            "paymentPaidTemplateName": tenant.get("payment_paid_template_name") or "cb_payment_paid_v1",
            "paymentPaidMessageTemplate": tenant.get("payment_paid_message_template") or "",
        },
    }


@app.patch("/api/payments/config")
def patch_payment_config(req: PaymentConfigPatchRequest) -> dict[str, Any]:
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, req.tenant_slug)
        conn.execute(
            """
            UPDATE cb_tenants
            SET auto_wa_on_paid = COALESCE(%s, auto_wa_on_paid),
                auto_call_on_unpaid = COALESCE(%s, auto_call_on_unpaid),
                payment_paid_template_name = COALESCE(NULLIF(TRIM(%s), ''), payment_paid_template_name),
                payment_paid_message_template = COALESCE(NULLIF(TRIM(%s), ''), payment_paid_message_template),
                updated_at = NOW()
            WHERE id = %s::uuid
            """,
            (
                req.auto_wa_on_paid,
                req.auto_call_on_unpaid,
                req.payment_paid_template_name,
                req.payment_paid_message_template,
                tenant["id"],
            ),
        )
        conn.commit()
    return get_payment_config(req.tenant_slug)


@app.get("/api/payments/invoices")
def list_payment_invoices(
    request: Request,
    tenant_slug: str = "default-client",
    status: str = "ALL",
    call_status: str = "ALL",
    state: str = "ALL",
    upload_id: str | None = None,
    ptp_filter: str = "ALL",
    aging_filter: str = "ALL",
    search: str = "",
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
) -> dict[str, Any]:
    allowed_states = _allowed_states_from_request(request)
    status_norm = status.strip().upper()
    call_status_norm = call_status.strip().upper()
    state_norm = state.strip()
    ptp_norm = ptp_filter.strip().upper()
    aging_norm = aging_filter.strip().upper()
    q_like = f"%{search.strip()}%"

    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, tenant_slug)
        invoices = conn.execute(
            """
            SELECT p.*,
                   p.total_amount AS invoice_amount,
                   p.balance_due AS pending_amount,
                   p.billing_date AS invoice_date,
                   p.excel_payment_status AS initial_status,
                   GREATEST(0, ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(p.due_date, p.billing_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::date)))::int AS aging_days,
                   c.workflow_run_id,
                   c.recording_url,
                   c.transcript_text,
                   c.ai_summary AS call_ai_summary,
                   c.language_label AS call_language_label,
                   c.duration_sec AS call_duration_sec,
                   t.ticket_number AS care_ticket_number,
                   t.status AS care_ticket_status,
                   ml.message_body AS last_wa_reply_text,
                   ml.media_id AS last_wa_media_id,
                   ml.media_type AS last_wa_media_type,
                   ml.created_at AS last_wa_reply_at
            FROM cb_payment_invoices p
            LEFT JOIN cb_call_logs c ON c.id = p.call_log_id
            LEFT JOIN cb_support_tickets t ON t.id = p.care_ticket_id
            LEFT JOIN LATERAL (
              SELECT m.message_body, m.media_id, m.media_type, m.created_at
              FROM cb_message_logs m
              WHERE m.tenant_id = p.tenant_id
                AND m.direction = 'INBOUND'
                AND LENGTH(REGEXP_REPLACE(COALESCE(p.whatsapp_no, ''), '\\D', '', 'g')) >= 10
                AND RIGHT(REGEXP_REPLACE(COALESCE(m.whatsapp_no, ''), '\\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(COALESCE(p.whatsapp_no, ''), '\\D', '', 'g'), 10)
              ORDER BY m.created_at DESC
              LIMIT 1
            ) ml ON TRUE
            WHERE p.tenant_id = %s::uuid
              AND (%s = 'ALL' OR p.current_status = %s)
              AND (%s = 'ALL' OR p.call_status = %s)
              AND (%s = 'ALL' OR LOWER(COALESCE(p.state, '')) = LOWER(%s))
              AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(p.state, '')) = ANY(%s::text[]))
              AND (%s::text IS NULL OR p.upload_id = %s::uuid)
              AND (
                %s = 'ALL'
                OR (%s = 'TODAY' AND p.promise_to_pay_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
                OR (%s = 'OVERDUE' AND p.promise_to_pay_date < (NOW() AT TIME ZONE 'Asia/Kolkata')::date AND p.current_status <> 'PAID')
                OR (%s = 'UPCOMING' AND p.promise_to_pay_date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
              )
              AND (
                %s = 'ALL'
                OR (%s = '0_7' AND p.current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(p.due_date, p.billing_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 0 AND 7)
                OR (%s = '8_15' AND p.current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(p.due_date, p.billing_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 8 AND 15)
                OR (%s = '16_30' AND p.current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(p.due_date, p.billing_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 16 AND 30)
                OR (%s = '30_PLUS' AND p.current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(p.due_date, p.billing_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::date)) > 30)
                OR (%s = 'BROKEN_PTP' AND p.current_status <> 'PAID' AND p.promise_to_pay_date < (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
              )
              AND (
                %s = '%%'
                OR p.invoice_no ILIKE %s
                OR p.rmf_code ILIKE %s
                OR p.enterprise_name ILIKE %s
                OR p.whatsapp_no ILIKE %s
                OR COALESCE(p.collected_utr, '') ILIKE %s
                OR COALESCE(p.state, '') ILIKE %s
                OR COALESCE(p.city, '') ILIKE %s
              )
            ORDER BY
              CASE p.current_status
                WHEN 'DISPUTED' THEN 1
                WHEN 'OVERDUE' THEN 2
                WHEN 'UNPAID' THEN 3
                WHEN 'PARTIAL' THEN 4
                WHEN 'PTP_PROMISED' THEN 5
                WHEN 'ALREADY_PAID_CLAIMED' THEN 6
                WHEN 'PAID' THEN 7
                ELSE 8
              END,
              p.updated_at DESC
            LIMIT %s::int OFFSET %s::int
            """,
            (
                tenant["id"],
                status_norm,
                status_norm,
                call_status_norm,
                call_status_norm,
                state_norm,
                state_norm,
                allowed_states,
                allowed_states,
                upload_id,
                upload_id,
                ptp_norm,
                ptp_norm,
                ptp_norm,
                ptp_norm,
                aging_norm,
                aging_norm,
                aging_norm,
                aging_norm,
                aging_norm,
                aging_norm,
                q_like,
                q_like,
                q_like,
                q_like,
                q_like,
                q_like,
                q_like,
                q_like,
                limit,
                offset,
            ),
        ).fetchall()

        kpis = conn.execute(
            """
            SELECT
              COUNT(*)::int AS total_invoices,
              COALESCE(SUM(total_amount), 0)::numeric(14,2) AS total_amount,
              COUNT(*) FILTER (WHERE current_status = 'PAID')::int AS paid_count,
              COALESCE(SUM(total_amount) FILTER (WHERE current_status = 'PAID'), 0)::numeric(14,2) AS paid_amount,
              COUNT(*) FILTER (WHERE current_status IN ('UNPAID', 'PARTIAL', 'OVERDUE'))::int AS unpaid_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status IN ('UNPAID', 'PARTIAL', 'OVERDUE', 'PTP_PROMISED', 'DISPUTED')), 0)::numeric(14,2) AS pending_amount,
              COUNT(*) FILTER (WHERE wa_paid_notify_status = 'SENT')::int AS wa_notified_count,
              COUNT(*) FILTER (WHERE wa_paid_notify_status = 'FAILED')::int AS wa_failed_count,
              COUNT(*) FILTER (WHERE call_status IN ('QUEUED', 'INITIATED', 'COMPLETED', 'NO_ANSWER', 'FAILED'))::int AS called_count,
              COUNT(*) FILTER (WHERE current_status = 'PTP_PROMISED' OR call_outcome = 'WILL_PAY_PTP')::int AS ptp_count,
              COUNT(*) FILTER (WHERE current_status = 'ALREADY_PAID_CLAIMED' OR call_outcome = 'ALREADY_PAID_UTR')::int AS utr_claimed_count,
              COUNT(*) FILTER (WHERE current_status = 'DISPUTED' OR call_outcome = 'BILLING_DISPUTE')::int AS disputed_count,
              COUNT(*) FILTER (WHERE promise_to_pay_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date AND current_status <> 'PAID')::int AS ptp_due_today,
              COUNT(*) FILTER (WHERE promise_to_pay_date < (NOW() AT TIME ZONE 'Asia/Kolkata')::date AND current_status <> 'PAID')::int AS ptp_overdue,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 0 AND 7)::int AS aging_0_7_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 0 AND 7), 0)::numeric(14,2) AS aging_0_7_amount,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 8 AND 15)::int AS aging_8_15_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 8 AND 15), 0)::numeric(14,2) AS aging_8_15_amount,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 16 AND 30)::int AS aging_16_30_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 16 AND 30), 0)::numeric(14,2) AS aging_16_30_amount,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) > 30)::int AS aging_30_plus_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) > 30), 0)::numeric(14,2) AS aging_30_plus_amount_count,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 0 AND 7)::int AS aging_0_7_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 0 AND 7), 0)::numeric(14,2) AS aging_0_7_amount,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 8 AND 15)::int AS aging_8_15_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 8 AND 15), 0)::numeric(14,2) AS aging_8_15_amount,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 16 AND 30)::int AS aging_16_30_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 16 AND 30), 0)::numeric(14,2) AS aging_16_30_amount,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) > 30)::int AS aging_30_plus_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) > 30), 0)::numeric(14,2) AS aging_30_plus_amount
            FROM cb_payment_invoices
            WHERE tenant_id = %s::uuid
              AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY(%s::text[]))
            """,
            (tenant["id"], allowed_states, allowed_states),
        ).fetchone()

        uploads = conn.execute(
            """
            SELECT id, file_name, file_name AS filename, total_rows, paid_count AS paid_rows, unpaid_count AS unpaid_rows, skipped_rows, created_at
            FROM cb_payment_uploads
            WHERE tenant_id = %s::uuid
            ORDER BY created_at DESC
            LIMIT 25
            """,
            (tenant["id"],),
        ).fetchall()

    return {"ok": True, "invoices": invoices, "kpis": kpis or {}, "uploads": uploads}


@app.post("/api/payments/notify-paid")
async def notify_paid_payment_invoices(
    request: Request,
    req: PaymentNotifyPaidRequest,
) -> dict[str, Any]:
    allowed_states = _allowed_states_from_request(request)

    def _load_due() -> tuple[dict[str, Any], list[dict[str, Any]]]:
        with db.connection() as conn:
            tenant, _ = _load_dograh_runtime(conn, req.tenant_slug)
            rows = conn.execute(
                """
                SELECT p.*
                FROM cb_payment_invoices p
                WHERE p.tenant_id = %s::uuid
                  AND p.current_status = 'PAID'
                  AND COALESCE(NULLIF(TRIM(p.whatsapp_no), ''), '') <> ''
                  AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR p.id = ANY(%s::uuid[]))
                  AND (NOT %s OR COALESCE(p.wa_paid_notify_status, 'NONE') IN ('NONE', 'PENDING', 'FAILED'))
                  AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(p.state, '')) = ANY(%s::text[]))
                ORDER BY p.created_at DESC
                LIMIT %s::int
                """,
                (
                    tenant["id"],
                    req.invoice_ids,
                    req.invoice_ids or [],
                    req.only_unsent,
                    allowed_states,
                    allowed_states,
                    req.limit,
                ),
            ).fetchall()
            return tenant, rows

    tenant, due_rows = await asyncio.to_thread(_load_due)
    if not due_rows:
        return {"ok": True, "candidateCount": 0, "sentCount": 0, "failedCount": 0, "results": []}

    template_name = str(tenant.get("payment_paid_template_name") or "cb_payment_paid_v1")
    message_tmpl = str(tenant.get("payment_paid_message_template") or "")
    sem = asyncio.Semaphore(10)

    async def _send_one_paid(inv: dict[str, Any]) -> dict[str, Any]:
        async with sem:
            rendered_text = _render_payment_paid_message(message_tmpl, inv)
            send_res = await _send_via_gateway(
                phone_or_chat_id=str(inv["whatsapp_no"]),
                text=rendered_text,
                is_support_alert=False,
                use_template_if_expired=req.force_template,
                template_name=template_name if req.force_template else None,
                template_params=[
                    str(inv.get("enterprise_name") or "Vendor"),
                    f"{float(inv.get('paid_amount') or inv.get('total_amount') or inv.get('invoice_amount') or 0):,.2f}",
                    str(inv.get("invoice_no") or "-"),
                ]
                if req.force_template
                else None,
            )
            ok_sent = bool(send_res.get("ok"))
            notify_status = "SENT" if ok_sent else "FAILED"
            err_msg = None if ok_sent else str((send_res.get("data") or {}).get("error") or send_res.get("error") or f"HTTP {send_res.get('status')}")

            def _mark_notify(inv_id: Any = inv["id"], st: str = notify_status, err: str | None = err_msg) -> None:
                with db.connection() as conn:
                    conn.execute(
                        """
                        UPDATE cb_payment_invoices
                        SET wa_paid_notify_status = %s,
                            wa_paid_notified_at = CASE WHEN %s = 'SENT' THEN NOW() ELSE wa_paid_notified_at END,
                            vendor_remark = COALESCE(%s, vendor_remark),
                            updated_at = NOW()
                        WHERE id = %s::uuid
                        """,
                        (st, st, f"WA Failed: {err[:180]}" if err else None, inv_id),
                    )
                    conn.commit()

            await asyncio.to_thread(_mark_notify)
            return {
                "invoiceId": str(inv["id"]),
                "invoiceNo": inv.get("invoice_no"),
                "enterpriseName": inv.get("enterprise_name"),
                "whatsappNo": inv.get("whatsapp_no"),
                "status": notify_status,
                "error": err_msg,
            }

    results = list(await asyncio.gather(*[_send_one_paid(inv) for inv in due_rows]))
    sent_count = sum(1 for r in results if r["status"] == "SENT")
    failed_count = len(results) - sent_count

    return {
        "ok": True,
        "candidateCount": len(due_rows),
        "sentCount": sent_count,
        "failedCount": failed_count,
        "results": results,
    }


@app.post("/api/payments/notify-unpaid")
async def notify_unpaid_payment_invoices(
    request: Request,
    req: PaymentNotifyUnpaidRequest,
) -> dict[str, Any]:
    """Send polite WhatsApp payment reminder for UNPAID / PTP-due-today invoices before Voice escalation."""
    allowed_states = _allowed_states_from_request(request)

    def _load_due() -> tuple[dict[str, Any], list[dict[str, Any]]]:
        with db.connection() as conn:
            tenant, _ = _load_dograh_runtime(conn, req.tenant_slug)
            rows = conn.execute(
                """
                SELECT p.*
                FROM cb_payment_invoices p
                WHERE p.tenant_id = %s::uuid
                  AND p.current_status IN ('UNPAID', 'PARTIAL', 'OVERDUE', 'PTP_PROMISED')
                  AND COALESCE(NULLIF(TRIM(p.whatsapp_no), ''), '') <> ''
                  AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR p.id = ANY(%s::uuid[]))
                  AND (NOT %s OR p.promise_to_pay_date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
                  AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(p.state, '')) = ANY(%s::text[]))
                ORDER BY COALESCE(p.due_date, p.billing_date, p.created_at::date) ASC
                LIMIT %s::int
                """,
                (
                    tenant["id"],
                    req.invoice_ids,
                    req.invoice_ids or [],
                    req.ptp_due_only,
                    allowed_states,
                    allowed_states,
                    req.limit,
                ),
            ).fetchall()
            return tenant, rows

    tenant, due_rows = await asyncio.to_thread(_load_due)
    if not due_rows:
        return {"ok": True, "candidateCount": 0, "sentCount": 0, "failedCount": 0, "results": []}

    sem = asyncio.Semaphore(10)

    async def _send_one_unpaid(inv: dict[str, Any]) -> dict[str, Any]:
        async with sem:
            msg_text = _render_payment_unpaid_reminder(inv, req.custom_message)
            send_res = await _send_via_gateway(
                phone_or_chat_id=str(inv["whatsapp_no"]),
                text=msg_text,
                is_support_alert=False,
                use_template_if_expired=req.force_template,
                buttons=[
                    {"id": f"PAY_UTR:{inv['id']}", "title": "Already Paid / UTR"},
                    {"id": f"PAY_PTP:{inv['id']}", "title": "Need More Time"},
                ],
            )
            ok_sent = bool(send_res.get("ok"))
            err_msg = None if ok_sent else str((send_res.get("data") or {}).get("error") or send_res.get("error") or f"HTTP {send_res.get('status')}")

            def _log_reminder(row: dict[str, Any] = inv, sent_ok: bool = ok_sent, err: str | None = err_msg, txt: str = msg_text) -> None:
                with db.connection() as conn:
                    if sent_ok:
                        conn.execute(
                            """
                            INSERT INTO cb_message_logs (tenant_id, direction, whatsapp_no, stage, message_body, resolved_by, delivery_status, status_updated_at)
                            VALUES (%s::uuid, 'OUTBOUND', %s, 'PAYMENT_REMINDER', %s, 'PAYMENT_REMINDER', 'SENT', NOW())
                            """,
                            (tenant["id"], str(row.get("whatsapp_no") or ""), txt[:500]),
                        )
                    conn.execute(
                        """
                        UPDATE cb_payment_invoices
                        SET vendor_remark = COALESCE(NULLIF(%s, ''), vendor_remark),
                            updated_at = NOW()
                        WHERE id = %s::uuid
                        """,
                        (f"WA Reminder Sent ({datetime.now(timezone(timedelta(hours=5, minutes=30))).date().isoformat()})" if sent_ok else f"WA Reminder Failed: {(err or '')[:140]}", row["id"]),
                    )
                    conn.commit()

            await asyncio.to_thread(_log_reminder)
            return {
                "invoiceId": str(inv["id"]),
                "invoiceNo": inv.get("invoice_no"),
                "whatsappNo": inv.get("whatsapp_no"),
                "status": "SENT" if ok_sent else "FAILED",
                "error": err_msg,
            }

    results = list(await asyncio.gather(*[_send_one_unpaid(inv) for inv in due_rows]))
    sent_count = sum(1 for r in results if r["status"] == "SENT")
    failed_count = len(results) - sent_count

    return {"ok": True, "candidateCount": len(due_rows), "sentCount": sent_count, "failedCount": failed_count, "results": results}


@app.post("/api/payments/enqueue-calls")
async def enqueue_payment_calls(request: Request, req: PaymentEnqueueCallsRequest) -> dict[str, Any]:
    return await enqueue_calling_batch(
        request,
        CallingEnqueueRequest(
            tenant_slug=req.tenant_slug,
            mode="PAYMENT_UNPAID",
            payment_invoice_ids=req.invoice_ids,
            state_filter=req.state_filter,
            limit=req.limit,
            respect_auto_flag=req.respect_auto_flag,
            respect_calling_hours=req.respect_calling_hours,
            simulate_outcome=req.simulate_outcome,
        ),
    )


@app.patch("/api/payments/invoices/{invoice_id}")
async def patch_payment_invoice(invoice_id: str, req: PaymentInvoicePatchRequest) -> dict[str, Any]:
    def _update_row() -> tuple[dict[str, Any], dict[str, Any]]:
        with db.connection() as conn:
            tenant, _ = _load_dograh_runtime(conn, req.tenant_slug)
            updated = conn.execute(
                """
                UPDATE cb_payment_invoices
                SET current_status = COALESCE(%s, current_status),
                    paid_amount = COALESCE(%s, paid_amount),
                    balance_due = COALESCE(%s, balance_due),
                    collected_utr = COALESCE(NULLIF(TRIM(%s), ''), collected_utr),
                    promise_to_pay_date = COALESCE(NULLIF(TRIM(%s), '')::date, promise_to_pay_date),
                    vendor_remark = COALESCE(%s, vendor_remark),
                    updated_at = NOW()
                WHERE id = %s::uuid AND tenant_id = %s::uuid
                RETURNING *, total_amount AS invoice_amount, balance_due AS pending_amount
                """,
                (
                    req.current_status.strip().upper() if req.current_status else None,
                    req.paid_amount,
                    req.pending_amount,
                    req.collected_utr,
                    req.promise_to_pay_date,
                    req.vendor_remark,
                    invoice_id,
                    tenant["id"],
                ),
            ).fetchone()
            conn.commit()
        if not updated:
            raise HTTPException(status_code=404, detail="Payment invoice not found")
        return tenant, updated

    tenant, updated = await asyncio.to_thread(_update_row)
    paid_receipt_sent = False
    if req.send_paid_receipt and str(updated.get("current_status") or "").upper() == "PAID" and str(updated.get("whatsapp_no") or "").strip():
        template_name = str(tenant.get("payment_paid_template_name") or "cb_payment_paid_v1")
        message_tmpl = str(tenant.get("payment_paid_message_template") or "")
        rendered_text = _render_payment_paid_message(message_tmpl, updated)
        send_res = await _send_via_gateway(
            phone_or_chat_id=str(updated["whatsapp_no"]),
            text=rendered_text,
            is_support_alert=False,
            use_template_if_expired=False,
            template_name=None,
        )
        paid_receipt_sent = bool(send_res.get("ok"))
        notify_status = "SENT" if paid_receipt_sent else "FAILED"

        def _mark() -> dict[str, Any] | None:
            with db.connection() as conn:
                row = conn.execute(
                    """
                    UPDATE cb_payment_invoices
                    SET wa_paid_notify_status = %s,
                        wa_paid_notified_at = CASE WHEN %s = 'SENT' THEN NOW() ELSE wa_paid_notified_at END,
                        updated_at = NOW()
                    WHERE id = %s::uuid
                    RETURNING *, total_amount AS invoice_amount, balance_due AS pending_amount
                    """,
                    (notify_status, notify_status, invoice_id),
                ).fetchone()
                conn.commit()
                return row

        refreshed = await asyncio.to_thread(_mark)
        if refreshed:
            updated = refreshed

    return {"ok": True, "paidReceiptSent": paid_receipt_sent, "invoice": updated}


@app.get("/api/payments/report-summary")
def payment_report_summary(
    request: Request,
    tenant_slug: str = "default-client",
    state: str = "ALL",
    days: int = Query(default=30, ge=1, le=365),
) -> dict[str, Any]:
    allowed_states = _allowed_states_from_request(request)
    state_norm = state.strip()
    with db.connection() as conn:
        tenant, _ = _load_dograh_runtime(conn, tenant_slug)
        summary = conn.execute(
            """
            SELECT
              COUNT(*)::int AS total_invoices,
              COALESCE(SUM(total_amount), 0)::numeric(14,2) AS total_amount,
              COALESCE(SUM(paid_amount), 0)::numeric(14,2) AS collected_amount,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID'), 0)::numeric(14,2) AS outstanding_amount,
              COUNT(*) FILTER (WHERE current_status = 'PAID')::int AS paid_count,
              COUNT(*) FILTER (WHERE wa_paid_notify_status = 'SENT')::int AS wa_sent_count,
              COUNT(*) FILTER (WHERE current_status IN ('UNPAID', 'PARTIAL', 'OVERDUE'))::int AS unpaid_open_count,
              COUNT(*) FILTER (WHERE current_status = 'PTP_PROMISED')::int AS ptp_promised_count,
              COUNT(*) FILTER (WHERE current_status = 'ALREADY_PAID_CLAIMED')::int AS already_paid_claimed_count,
              COUNT(*) FILTER (WHERE current_status = 'DISPUTED')::int AS disputed_count,
              COUNT(*) FILTER (WHERE promise_to_pay_date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date AND current_status <> 'PAID')::int AS ptp_due_today,
              COUNT(*) FILTER (WHERE promise_to_pay_date < (NOW() AT TIME ZONE 'Asia/Kolkata')::date AND current_status <> 'PAID')::int AS ptp_overdue,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 0 AND 7)::int AS aging_0_7_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 0 AND 7), 0)::numeric(14,2) AS aging_0_7_amount,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 8 AND 15)::int AS aging_8_15_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 8 AND 15), 0)::numeric(14,2) AS aging_8_15_amount,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 16 AND 30)::int AS aging_16_30_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) BETWEEN 16 AND 30), 0)::numeric(14,2) AS aging_16_30_amount,
              COUNT(*) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) > 30)::int AS aging_30_plus_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID' AND ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - COALESCE(due_date, billing_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date)) > 30), 0)::numeric(14,2) AS aging_30_plus_amount
            FROM cb_payment_invoices
            WHERE tenant_id = %s::uuid
              AND created_at >= NOW() - (%s * INTERVAL '1 day')
              AND (%s = 'ALL' OR LOWER(COALESCE(state, '')) = LOWER(%s))
              AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY(%s::text[]))
            """,
            (tenant["id"], days, state_norm, state_norm, allowed_states, allowed_states),
        ).fetchone()
        by_state = conn.execute(
            """
            SELECT
              COALESCE(NULLIF(TRIM(state), ''), 'Unspecified') AS state,
              COUNT(*)::int AS total_invoices,
              COUNT(*) FILTER (WHERE current_status = 'PAID')::int AS paid_count,
              COUNT(*) FILTER (WHERE current_status IN ('UNPAID', 'PARTIAL', 'OVERDUE'))::int AS unpaid_count,
              COUNT(*) FILTER (WHERE current_status = 'PTP_PROMISED')::int AS ptp_count,
              COUNT(*) FILTER (WHERE current_status = 'DISPUTED')::int AS disputed_count,
              COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID'), 0)::numeric(14,2) AS pending_amount
            FROM cb_payment_invoices
            WHERE tenant_id = %s::uuid
              AND created_at >= NOW() - (%s * INTERVAL '1 day')
              AND (%s = 'ALL' OR LOWER(COALESCE(state, '')) = LOWER(%s))
              AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY(%s::text[]))
            GROUP BY COALESCE(NULLIF(TRIM(state), ''), 'Unspecified')
            ORDER BY pending_amount DESC, total_invoices DESC
            """,
            (tenant["id"], days, state_norm, state_norm, allowed_states, allowed_states),
        ).fetchall()
        ptp_due = conn.execute(
            """
            SELECT id, invoice_no, rmf_code, enterprise_name, whatsapp_no, state, city,
                   balance_due AS pending_amount, promise_to_pay_date, collected_utr, current_status, call_outcome
            FROM cb_payment_invoices
            WHERE tenant_id = %s::uuid
              AND promise_to_pay_date IS NOT NULL
              AND current_status <> 'PAID'
              AND (%s = 'ALL' OR LOWER(COALESCE(state, '')) = LOWER(%s))
              AND (COALESCE(ARRAY_LENGTH(%s::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY(%s::text[]))
            ORDER BY promise_to_pay_date ASC
            LIMIT 100
            """,
            (tenant["id"], state_norm, state_norm, allowed_states, allowed_states),
        ).fetchall()
    return {
        "ok": True,
        "days": days,
        "state": state_norm,
        "summary": summary or {},
        "byState": by_state,
        "ptpCalendar": ptp_due,
    }
