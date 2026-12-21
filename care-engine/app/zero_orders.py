from __future__ import annotations

from typing import Any
from psycopg import Connection


def fetch_zero_order_franchisees(
    conn: Connection,
    tenant_slug: str,
    days_back: int | None = None,
    state_filter: str = "ALL",
    city_filter: str = "ALL",
    distributor_filter: str = "ALL",
    search: str = "",
    limit: int = 500,
) -> dict[str, Any]:
    """Finds active non-opted-out franchisees with zero dispatches in the last N days."""
    tenant = conn.execute(
        "SELECT id, COALESCE(zero_order_days, 15) AS zero_order_days FROM cb_tenants WHERE tenant_slug = %s LIMIT 1",
        (tenant_slug,),
    ).fetchone()
    if not tenant:
        return {"ok": False, "error": f"Tenant not found: {tenant_slug}"}

    window_days = max(1, min(int(days_back if days_back is not None else tenant["zero_order_days"]), 180))
    clamped_limit = max(1, min(int(limit), 5000))

    rows = conn.execute(
        """
        SELECT
          fm.id AS master_id,
          fm.rmf_code,
          fm.enterprise_name,
          COALESCE(fm.whatsapp_no, '') AS whatsapp_no,
          COALESCE(fm.state, '') AS state,
          COALESCE(fm.city, '') AS city,
          COALESCE(fm.distributor_name, '') AS distributor_name,
          COALESCE(fm.preferred_language, 'en') AS preferred_language,
          TO_CHAR(MAX(g.billing_date), 'DD-MM-YYYY') AS last_order_date,
          COALESCE(((NOW() AT TIME ZONE 'Asia/Kolkata')::date - MAX(g.billing_date)), 999)::int AS days_since_last_order,
          COUNT(g.id)::int AS historical_batches,
          COALESCE(SUM(g.total_amount), 0)::float AS historical_value
        FROM cb_franchisee_master fm
        LEFT JOIN cb_vendor_groups g
          ON g.tenant_id = fm.tenant_id
         AND g.rmf_code = fm.rmf_code
        WHERE fm.tenant_id = %s::uuid
          AND COALESCE(fm.is_opted_out, FALSE) = FALSE
          AND (%s = 'ALL' OR LOWER(COALESCE(fm.state, '')) = LOWER(%s))
          AND (%s = 'ALL' OR LOWER(COALESCE(fm.city, '')) = LOWER(%s))
          AND (%s = 'ALL' OR LOWER(COALESCE(fm.distributor_name, '')) = LOWER(%s))
          AND (
            %s = ''
            OR fm.enterprise_name ILIKE '%%' || %s || '%%'
            OR fm.rmf_code ILIKE '%%' || %s || '%%'
            OR COALESCE(fm.whatsapp_no, '') ILIKE '%%' || %s || '%%'
          )
        GROUP BY fm.id
        HAVING MAX(g.billing_date) IS NULL
            OR MAX(g.billing_date) < ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - (%s::int))
        ORDER BY days_since_last_order DESC, fm.enterprise_name ASC
        LIMIT %s::int;
        """,
        (
            tenant["id"],
            state_filter,
            state_filter,
            city_filter,
            city_filter,
            distributor_filter,
            distributor_filter,
            search,
            search,
            search,
            search,
            window_days,
            clamped_limit,
        ),
    ).fetchall()

    return {
        "ok": True,
        "tenant_slug": tenant_slug,
        "days_back": window_days,
        "count": len(rows),
        "vendors": rows,
    }
