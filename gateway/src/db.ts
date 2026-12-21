import pg from 'pg';
import type { GatewayConfig } from './types.ts';
import { logger } from './logger.ts';

const { Pool } = pg;

export interface DueFollowupRow {
  group_id: string;
  tenant_id: string;
  rmf_code: string;
  enterprise_name: string;
  whatsapp_no: string;
  billing_date: string;
  dispatch_nos: string;
  invoice_nos: string;
  courier_names: string;
  product_summary: string;
  item_count: number;
  total_amount: string | number;
  target_stage: 'DAY_3' | 'DAY_5' | string;
  state: string;
  city: string;
  language_code: string;
  template_name: string;
  effective_day3_wait?: number;
  effective_day5_wait?: number;
}

export interface StateRuleRow {
  id: string;
  tenant_id: string;
  state_name: string;
  language_code: string;
  day3_template_name: string;
  day5_template_name: string;
  day3_wait_days: number | null;
  day5_wait_days: number | null;
  send_start_hour: number | null;
  send_end_hour: number | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ExportFilterParams {
  tenantSlug: string;
  daysBack: number;
  statusFilter: string;
  stateFilter: string;
  cityFilter: string;
  courierFilter: string;
  stageFilter: string;
  waStatusFilter: string;
  dateFrom: string | null;
  dateTo: string | null;
  search: string;
  exportLimit: number;
}

export class DatabasePool {
  private pool: pg.Pool | null = null;
  private config: GatewayConfig;

  constructor(config: GatewayConfig) {
    this.config = config;
  }

  public isConfigured(): boolean {
    return Boolean(this.config.DATABASE_URL || this.config.POSTGRES_HOST);
  }

  private getPool(): pg.Pool {
    if (!this.isConfigured()) {
      throw new Error('PostgreSQL is not configured on the gateway (set POSTGRES_HOST or DATABASE_URL).');
    }
    if (!this.pool) {
      this.pool = this.config.DATABASE_URL
        ? new Pool({
            connectionString: this.config.DATABASE_URL,
            max: 15,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 5000,
            ...(this.config.POSTGRES_SSL ? { ssl: { rejectUnauthorized: false } } : {}),
          })
        : new Pool({
            host: this.config.POSTGRES_HOST,
            port: this.config.POSTGRES_PORT,
            database: this.config.POSTGRES_DB,
            user: this.config.POSTGRES_USER,
            password: this.config.POSTGRES_PASSWORD,
            max: 15,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 5000,
            ...(this.config.POSTGRES_SSL ? { ssl: { rejectUnauthorized: false } } : {}),
          });

      this.pool.on('error', err => {
        logger.error('Unexpected PostgreSQL pool error', { error: err.message });
      });
    }
    return this.pool;
  }

  public async ping(): Promise<boolean> {
    if (!this.isConfigured()) return false;
    try {
      await this.getPool().query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  public async claimDueFollowups(
    tenantSlug: string,
    forceGroupId: string | null,
    batchLimit: number
  ): Promise<DueFollowupRow[]> {
    const clampedLimit = Math.min(Math.max(Number(batchLimit) || 100, 1), 200);
    const res = await this.getPool().query<DueFollowupRow>(
      'SELECT * FROM cb_claim_due_followups($1, NULLIF($2, \'\')::uuid, $3::int);',
      [tenantSlug, forceGroupId, clampedLimit]
    );
    return res.rows;
  }

  public async markDispatchSent(
    groupId: string,
    targetStage: string,
    messageId: string,
    messageBody: string,
    templateName: string,
    languageCode: string
  ): Promise<void> {
    await this.getPool().query(
      `WITH upd AS (
         UPDATE cb_vendor_groups
         SET
           followup_stage = CASE WHEN $2 = 'DAY_5' THEN 'DAY_5_SENT' ELSE 'DAY_3_SENT' END,
           day3_sent_at = CASE WHEN $2 = 'DAY_3' AND day3_sent_at IS NULL THEN NOW() ELSE day3_sent_at END,
           day5_sent_at = CASE WHEN $2 = 'DAY_5' AND day5_sent_at IS NULL THEN NOW() ELSE day5_sent_at END,
           last_wa_message_id = NULLIF($3, ''),
           wa_delivery_status = 'SENT',
           wa_delivery_error = NULL,
           wa_status_updated_at = NOW(),
           send_lock = 'IDLE',
           send_locked_at = NULL,
           updated_at = NOW()
         WHERE id = $1::uuid
         RETURNING id, tenant_id, whatsapp_no
       )
       INSERT INTO cb_message_logs (
         tenant_id, group_id, direction, wa_message_id, whatsapp_no, stage, message_body, resolved_by,
         template_name, language_code, delivery_status, status_updated_at
       )
       SELECT
         upd.tenant_id, upd.id, 'OUTBOUND', NULLIF($3, ''), upd.whatsapp_no, $2, $4, 'CONCURRENT_DISPATCHER',
         NULLIF($5, ''), NULLIF($6, ''), 'SENT', NOW()
       FROM upd;`,
      [groupId, targetStage, messageId, messageBody, templateName, languageCode]
    );
  }

  public async markDispatchFailed(groupId: string, targetStage: string, errorText: string): Promise<void> {
    await this.getPool().query(
      `WITH unlocked AS (
         UPDATE cb_vendor_groups
         SET send_lock = 'IDLE', send_locked_at = NULL, updated_at = NOW()
         WHERE id = $1::uuid
         RETURNING id, tenant_id, whatsapp_no
       )
       INSERT INTO cb_message_logs (
         tenant_id, group_id, direction, whatsapp_no, stage, message_body, resolved_by
       )
       SELECT
         u.tenant_id, u.id, 'OUTBOUND', u.whatsapp_no, $2, 'SEND_ERROR: ' || LEFT($3, 500), 'SEND_FAILED'
       FROM unlocked u;`,
      [groupId, targetStage, errorText]
    );
  }

  public async listStateRules(tenantSlug: string): Promise<StateRuleRow[]> {
    const res = await this.getPool().query<StateRuleRow>(
      `SELECT sr.*
       FROM cb_state_rules sr
       JOIN cb_tenants t ON t.id = sr.tenant_id
       WHERE t.tenant_slug = $1
       ORDER BY sr.state_name ASC;`,
      [tenantSlug]
    );
    return res.rows;
  }

  public async upsertStateRule(
    tenantSlug: string,
    input: {
      state_name: string;
      language_code: string;
      day3_template_name: string;
      day5_template_name: string;
      day3_wait_days?: number | null;
      day5_wait_days?: number | null;
      send_start_hour?: number | null;
      send_end_hour?: number | null;
      is_active?: boolean;
    }
  ): Promise<StateRuleRow | null> {
    const normalizeOptInt = (v: number | null | undefined, min: number, max: number): number | null => {
      if (v === null || v === undefined || Number.isNaN(Number(v))) return null;
      return Math.min(Math.max(Math.trunc(Number(v)), min), max);
    };
    const res = await this.getPool().query<StateRuleRow>(
      `WITH t AS (
         SELECT id FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1
       )
       INSERT INTO cb_state_rules (
         tenant_id, state_name, language_code, day3_template_name, day5_template_name,
         day3_wait_days, day5_wait_days, send_start_hour, send_end_hour, is_active
       )
       SELECT t.id, TRIM($2), TRIM($3), TRIM($4), TRIM($5), $6::int, $7::int, $8::int, $9::int, COALESCE($10::boolean, TRUE)
       FROM t
       ON CONFLICT (tenant_id, state_name) DO UPDATE SET
         language_code = EXCLUDED.language_code,
         day3_template_name = EXCLUDED.day3_template_name,
         day5_template_name = EXCLUDED.day5_template_name,
         day3_wait_days = EXCLUDED.day3_wait_days,
         day5_wait_days = EXCLUDED.day5_wait_days,
         send_start_hour = EXCLUDED.send_start_hour,
         send_end_hour = EXCLUDED.send_end_hour,
         is_active = EXCLUDED.is_active,
         updated_at = NOW()
       RETURNING *;`,
      [
        tenantSlug,
        input.state_name,
        input.language_code || 'en',
        input.day3_template_name || 'cb_delivery_confirm_v1',
        input.day5_template_name || input.day3_template_name || 'cb_delivery_confirm_v1',
        normalizeOptInt(input.day3_wait_days, 0, 60),
        normalizeOptInt(input.day5_wait_days, 1, 90),
        normalizeOptInt(input.send_start_hour, 0, 23),
        normalizeOptInt(input.send_end_hour, 1, 24),
        input.is_active !== false,
      ]
    );
    return res.rows[0] || null;
  }

  public async deleteStateRule(tenantSlug: string, ruleId: string): Promise<boolean> {
    const res = await this.getPool().query(
      `DELETE FROM cb_state_rules sr
       USING cb_tenants t
       WHERE sr.tenant_id = t.id
         AND t.tenant_slug = $1
         AND sr.id = $2::uuid;`,
      [tenantSlug, ruleId]
    );
    return (res.rowCount || 0) > 0;
  }

  public async fetchFilteredExportRows(params: ExportFilterParams): Promise<{
    summaryVendors: Array<Record<string, unknown>>;
    excelRows: Array<Record<string, unknown>>;
    tickets: Array<Record<string, unknown>>;
    zeroOrders: Array<Record<string, unknown>>;
    callLogs: Array<Record<string, unknown>>;
  }> {
    const limit = Math.min(Math.max(Number(params.exportLimit) || 25000, 1), 50000);
    const pool = this.getPool();
    const tenantRes = await pool.query<{ id: string; zero_order_days: number }>(
      'SELECT id, COALESCE(zero_order_days, 15) AS zero_order_days FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1;',
      [params.tenantSlug]
    );
    const tenantId = tenantRes.rows[0]?.id;
    const zeroOrderDays = Math.min(Math.max(Number(tenantRes.rows[0]?.zero_order_days) || 15, 1), 180);
    if (!tenantId) {
      throw new Error(`Tenant not found: ${params.tenantSlug}`);
    }

    const args = [
      tenantId,
      params.daysBack,
      params.statusFilter,
      params.stateFilter,
      params.cityFilter,
      params.courierFilter,
      params.stageFilter,
      params.waStatusFilter,
      params.search,
      params.dateFrom,
      params.dateTo,
      limit,
    ];

    const [vendorsRes, itemsRes, ticketsRes, zeroOrdersRes, callLogsRes] = await Promise.all([
      pool.query<Record<string, unknown>>(
        `SELECT
           g.id AS group_id,
           g.rmf_code,
           g.enterprise_name,
           g.whatsapp_no,
           COALESCE(NULLIF(TRIM(g.state), ''), '') AS state,
           COALESCE(NULLIF(TRIM(g.city), ''), '') AS city,
           COALESCE(NULLIF(TRIM(g.distributor_name), ''), '') AS distributor_name,
           TO_CHAR(g.billing_date, 'DD-MM-YYYY') AS billing_date,
           g.dispatch_nos,
           g.invoice_nos,
           g.courier_names,
           g.delivery_mode,
           g.item_count,
           g.total_amount,
           g.followup_stage,
           g.status,
           COALESCE(g.wa_delivery_status, 'PENDING') AS wa_delivery_status,
           g.wa_delivery_error,
           g.followup1_text,
           g.followup2_text,
           g.support_reason,
           COALESCE(NULLIF(g.quoted_status_note, ''), g.last_reply_text, '') AS quoted_status_note,
           g.last_call_status,
           g.last_call_disposition,
           g.last_call_summary,
           g.last_call_recording_url,
           g.last_inbound_wa_at
         FROM cb_vendor_groups g
         WHERE g.tenant_id = $1::uuid
           AND (
             ($10::date IS NOT NULL AND g.billing_date >= $10::date)
             OR ($10::date IS NULL AND g.billing_date >= ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - ($2::int)))
           )
           AND ($11::date IS NULL OR g.billing_date <= $11::date)
           AND ($3::text = 'ALL' OR g.status = $3::text)
           AND ($4::text = 'ALL' OR LOWER(COALESCE(g.state, '')) = LOWER($4::text))
           AND ($5::text = 'ALL' OR LOWER(COALESCE(g.city, '')) = LOWER($5::text))
           AND ($6::text = 'ALL' OR LOWER(COALESCE(g.courier_names, '')) LIKE '%' || LOWER($6::text) || '%')
           AND ($7::text = 'ALL' OR g.followup_stage = $7::text)
           AND ($8::text = 'ALL' OR COALESCE(g.wa_delivery_status, 'PENDING') = $8::text)
           AND (
             $9::text = ''
             OR g.enterprise_name ILIKE '%' || $9::text || '%'
             OR g.rmf_code ILIKE '%' || $9::text || '%'
             OR COALESCE(g.whatsapp_no, '') ILIKE '%' || $9::text || '%'
             OR COALESCE(g.dispatch_nos, '') ILIKE '%' || $9::text || '%'
             OR COALESCE(g.invoice_nos, '') ILIKE '%' || $9::text || '%'
           )
         ORDER BY g.billing_date DESC, g.created_at DESC
         LIMIT $12::int;`,
        args
      ),
      pool.query<{
        raw_row_json: Record<string, unknown> | null;
        state: string | null;
        city: string | null;
        followup_stage: string | null;
        status: string | null;
        wa_delivery_status: string | null;
        followup1_text: string | null;
        followup2_text: string | null;
        item_status: string | null;
        issue_qty: string | number | null;
        issue_note: string | null;
      }>(
        `SELECT
           di.raw_row_json,
           g.state,
           g.city,
           g.followup_stage,
           g.status,
           COALESCE(g.wa_delivery_status, 'PENDING') AS wa_delivery_status,
           COALESCE(g.followup1_text, '') AS followup1_text,
           COALESCE(g.followup2_text, '') AS followup2_text,
           COALESCE(di.item_status, 'PENDING') AS item_status,
           COALESCE(di.issue_qty, 0) AS issue_qty,
           COALESCE(di.issue_note, '') AS issue_note
         FROM cb_dispatch_items di
         JOIN cb_vendor_groups g ON g.id = di.group_id
         WHERE di.tenant_id = $1::uuid
           AND (
             ($10::date IS NOT NULL AND g.billing_date >= $10::date)
             OR ($10::date IS NULL AND g.billing_date >= ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - ($2::int)))
           )
           AND ($11::date IS NULL OR g.billing_date <= $11::date)
           AND ($3::text = 'ALL' OR g.status = $3::text)
           AND ($4::text = 'ALL' OR LOWER(COALESCE(g.state, '')) = LOWER($4::text))
           AND ($5::text = 'ALL' OR LOWER(COALESCE(g.city, '')) = LOWER($5::text))
           AND ($6::text = 'ALL' OR LOWER(COALESCE(g.courier_names, '')) LIKE '%' || LOWER($6::text) || '%')
           AND ($7::text = 'ALL' OR g.followup_stage = $7::text)
           AND ($8::text = 'ALL' OR COALESCE(g.wa_delivery_status, 'PENDING') = $8::text)
           AND (
             $9::text = ''
             OR g.enterprise_name ILIKE '%' || $9::text || '%'
             OR g.rmf_code ILIKE '%' || $9::text || '%'
             OR COALESCE(g.whatsapp_no, '') ILIKE '%' || $9::text || '%'
             OR COALESCE(g.dispatch_nos, '') ILIKE '%' || $9::text || '%'
             OR COALESCE(g.invoice_nos, '') ILIKE '%' || $9::text || '%'
           )
         ORDER BY g.billing_date DESC, di.excel_row_no ASC
         LIMIT $12::int;`,
        args
      ),
      pool.query<Record<string, unknown>>(
        `SELECT
           t.ticket_number, t.rmf_code, t.enterprise_name, t.whatsapp_no,
           COALESCE(t.state, '') AS state, COALESCE(t.city, '') AS city,
           t.source_channel, t.issue_category, t.department, t.priority, t.status,
           COALESCE(t.resolution_code, '') AS resolution_code,
           t.language_code, COALESCE(t.ai_summary, '') AS ai_summary,
           COALESCE(t.original_message, '') AS original_message,
           t.sla_breached, t.sla_due_at, t.created_at, t.resolved_at
         FROM cb_support_tickets t
         WHERE t.tenant_id = $1::uuid
           AND ($2::text = 'ALL' OR LOWER(COALESCE(t.state, '')) = LOWER($2::text))
           AND ($3::text = 'ALL' OR LOWER(COALESCE(t.city, '')) = LOWER($3::text))
         ORDER BY t.created_at DESC
         LIMIT 10000;`,
        [tenantId, params.stateFilter, params.cityFilter]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT
           fm.rmf_code, fm.enterprise_name, COALESCE(fm.whatsapp_no, '') AS whatsapp_no,
           COALESCE(fm.state, '') AS state, COALESCE(fm.city, '') AS city,
           COALESCE(fm.distributor_name, '') AS distributor_name,
           TO_CHAR(MAX(g.billing_date), 'DD-MM-YYYY') AS last_order_date,
           COALESCE(((NOW() AT TIME ZONE 'Asia/Kolkata')::date - MAX(g.billing_date)), 999)::int AS days_since_last_order,
           COUNT(g.id)::int AS historical_batches,
           COALESCE(SUM(g.total_amount), 0)::numeric(14,2) AS historical_value
         FROM cb_franchisee_master fm
         LEFT JOIN cb_vendor_groups g ON g.tenant_id = fm.tenant_id AND g.rmf_code = fm.rmf_code
         WHERE fm.tenant_id = $1::uuid
           AND COALESCE(fm.is_opted_out, FALSE) = FALSE
           AND ($3::text = 'ALL' OR LOWER(COALESCE(fm.state, '')) = LOWER($3::text))
           AND ($4::text = 'ALL' OR LOWER(COALESCE(fm.city, '')) = LOWER($4::text))
         GROUP BY fm.id
         HAVING MAX(g.billing_date) IS NULL
             OR MAX(g.billing_date) < ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - ($2::int))
         ORDER BY days_since_last_order DESC, fm.enterprise_name ASC
         LIMIT 5000;`,
        [tenantId, zeroOrderDays, params.stateFilter, params.cityFilter]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT
           cl.id, cl.rmf_code, cl.enterprise_name, cl.whatsapp_no,
           COALESCE(cl.state, '') AS state, COALESCE(cl.city, '') AS city,
           cl.trigger_reason, cl.language_code, cl.language_label,
           cl.provider, cl.endpoint_mode, cl.workflow_run_id, cl.workflow_run_name,
           cl.call_status, COALESCE(cl.call_disposition, '') AS call_disposition,
           cl.duration_sec, COALESCE(cl.department_routed, '') AS department_routed,
           COALESCE(cl.ai_summary, '') AS ai_summary,
           COALESCE(cl.transcript_text, '') AS transcript_text,
           COALESCE(cl.recording_url, '') AS recording_url,
           cl.created_at, cl.completed_at
         FROM cb_call_logs cl
         WHERE cl.tenant_id = $1::uuid
           AND ($2::text = 'ALL' OR LOWER(COALESCE(cl.state, '')) = LOWER($2::text))
           AND ($3::text = 'ALL' OR LOWER(COALESCE(cl.city, '')) = LOWER($3::text))
         ORDER BY cl.created_at DESC
         LIMIT 10000;`,
        [tenantId, params.stateFilter, params.cityFilter]
      ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
    ]);

    const excelRows = itemsRes.rows.map(r => ({
      ...(r.raw_row_json || {}),
      State: r.state || '',
      'Location / City': r.city || '',
      Stage: r.followup_stage || 'UPLOADED',
      'WA Delivery': r.wa_delivery_status || 'PENDING',
      'Item Exception': r.item_status || 'PENDING',
      'Issue Qty': Number(r.issue_qty || 0),
      'Issue Note': r.issue_note || '',
      Followup1: r.followup1_text || '',
      'Followup 2': r.followup2_text || '',
      'Live Status': r.status || 'PENDING',
    }));

    return {
      summaryVendors: vendorsRes.rows,
      excelRows,
      tickets: ticketsRes.rows,
      zeroOrders: zeroOrdersRes.rows,
      callLogs: callLogsRes.rows,
    };
  }

  public async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}
