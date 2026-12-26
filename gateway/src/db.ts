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
  escalation_call_days: number | null;
  send_start_hour: number | null;
  send_end_hour: number | null;
  call_start_hour: number | null;
  call_end_hour: number | null;
  day_type?: string;
  skip_holidays?: boolean;
  stop_on_yes?: boolean;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface CbUserRow {
  id: string;
  tenant_id: string;
  tenant_slug: string;
  username: string;
  full_name: string;
  password_hash: string;
  role: 'SUPER_ADMIN' | 'CALLBACK_MANAGER' | 'CALLBACK_OPERATOR' | 'CARE_MANAGER' | 'CARE_AGENT' | 'ACCOUNTS_MANAGER' | 'ACCOUNTS_EXEC';
  allowed_states: string[];
  assigned_department: string;
  is_active: boolean;
  last_login_at: string | null;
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
  dispatchCallFilter?: string;
  escalationCallFilter?: string;
  allowedStates?: string[];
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
      escalation_call_days?: number | null;
      send_start_hour?: number | null;
      send_end_hour?: number | null;
      call_start_hour?: number | null;
      call_end_hour?: number | null;
      day_type?: string;
      skip_holidays?: boolean;
      stop_on_yes?: boolean;
      is_active?: boolean;
    }
  ): Promise<StateRuleRow | null> {
    const normalizeOptInt = (v: number | null | undefined, min: number, max: number): number | null => {
      if (v === null || v === undefined || Number.isNaN(Number(v))) return null;
      return Math.min(Math.max(Math.trunc(Number(v)), min), max);
    };
    const dayType = String(input.day_type || 'calendar').toLowerCase() === 'working' ? 'working' : 'calendar';
    const skipHolidays = input.skip_holidays !== false;
    const stopOnYes = input.stop_on_yes !== false;
    const res = await this.getPool().query<StateRuleRow>(
      `WITH t AS (
         SELECT id FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1
       )
       INSERT INTO cb_state_rules (
         tenant_id, state_name, language_code, day3_template_name, day5_template_name,
         day3_wait_days, day5_wait_days, escalation_call_days,
         send_start_hour, send_end_hour, call_start_hour, call_end_hour,
         day_type, skip_holidays, stop_on_yes, is_active
       )
       SELECT t.id, TRIM($2), TRIM($3), TRIM($4), TRIM($5), $6::int, $7::int, $8::int, $9::int, $10::int, $11::int, $12::int, $13, $14::boolean, $15::boolean, COALESCE($16::boolean, TRUE)
       FROM t
       ON CONFLICT (tenant_id, state_name) DO UPDATE SET
         language_code = EXCLUDED.language_code,
         day3_template_name = EXCLUDED.day3_template_name,
         day5_template_name = EXCLUDED.day5_template_name,
         day3_wait_days = EXCLUDED.day3_wait_days,
         day5_wait_days = EXCLUDED.day5_wait_days,
         escalation_call_days = EXCLUDED.escalation_call_days,
         send_start_hour = EXCLUDED.send_start_hour,
         send_end_hour = EXCLUDED.send_end_hour,
         call_start_hour = EXCLUDED.call_start_hour,
         call_end_hour = EXCLUDED.call_end_hour,
         day_type = EXCLUDED.day_type,
         skip_holidays = EXCLUDED.skip_holidays,
         stop_on_yes = EXCLUDED.stop_on_yes,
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
        normalizeOptInt(input.escalation_call_days, 1, 120),
        normalizeOptInt(input.send_start_hour, 0, 23),
        normalizeOptInt(input.send_end_hour, 1, 24),
        normalizeOptInt(input.call_start_hour, 0, 23),
        normalizeOptInt(input.call_end_hour, 1, 24),
        dayType,
        skipHolidays,
        stopOnYes,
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
    conversationLogs: Array<Record<string, unknown>>;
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

    const allowedStatesArr = Array.isArray(params.allowedStates)
      ? params.allowedStates.map(s => String(s).trim().toLowerCase()).filter(Boolean)
      : [];
    const dispatchCallFilter = (params.dispatchCallFilter || 'ALL').trim().toUpperCase();
    const escalationCallFilter = (params.escalationCallFilter || 'ALL').trim().toUpperCase();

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
      dispatchCallFilter,
      escalationCallFilter,
      allowedStatesArr,
    ];

    const [vendorsRes, itemsRes, ticketsRes, zeroOrdersRes, callLogsRes, convRes] = await Promise.all([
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
           COALESCE(g.dispatch_call_status, 'PENDING') AS dispatch_call_status,
           g.dispatch_called_at,
           g.dispatch_call_summary,
           COALESCE(g.escalation_call_status, 'NONE') AS escalation_call_status,
           g.escalation_called_at,
           COALESCE(g.escalation_call_retries, 0) AS escalation_call_retries,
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
           AND ($13::text = 'ALL' OR COALESCE(g.dispatch_call_status, 'PENDING') = $13::text)
           AND ($14::text = 'ALL' OR COALESCE(g.escalation_call_status, 'NONE') = $14::text)
           AND (COALESCE(ARRAY_LENGTH($15::text[], 1), 0) = 0 OR LOWER(COALESCE(g.state, '')) = ANY($15::text[]))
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
        dispatch_call_status: string | null;
        escalation_call_status: string | null;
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
           COALESCE(g.dispatch_call_status, 'PENDING') AS dispatch_call_status,
           COALESCE(g.escalation_call_status, 'NONE') AS escalation_call_status,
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
           AND ($13::text = 'ALL' OR COALESCE(g.dispatch_call_status, 'PENDING') = $13::text)
           AND ($14::text = 'ALL' OR COALESCE(g.escalation_call_status, 'NONE') = $14::text)
           AND (COALESCE(ARRAY_LENGTH($15::text[], 1), 0) = 0 OR LOWER(COALESCE(g.state, '')) = ANY($15::text[]))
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
      pool.query<Record<string, unknown>>(
        `SELECT
           ml.id,
           ml.created_at,
           ml.direction,
           ml.whatsapp_no,
           COALESCE(g.rmf_code, fm.rmf_code, '') AS rmf_code,
           COALESCE(g.enterprise_name, fm.enterprise_name, '') AS enterprise_name,
           COALESCE(g.state, fm.state, '') AS state,
           COALESCE(g.city, fm.city, '') AS city,
           COALESCE(g.dispatch_nos, '') AS dispatch_nos,
           ml.stage,
           ml.parsed_intent,
           COALESCE(ml.resolved_by, '') AS resolved_by,
           COALESCE(ml.bot_intent, '') AS bot_intent,
           COALESCE(ml.delivery_status, '') AS delivery_status,
           COALESCE(ml.message_body, '') AS message_body
         FROM cb_message_logs ml
         LEFT JOIN cb_vendor_groups g ON g.id = ml.group_id
         LEFT JOIN cb_franchisee_master fm
           ON fm.tenant_id = ml.tenant_id
          AND REGEXP_REPLACE(COALESCE(fm.whatsapp_no, ''), '\\D', '', 'g') = REGEXP_REPLACE(COALESCE(ml.whatsapp_no, ''), '\\D', '', 'g')
         WHERE ml.tenant_id = $1::uuid
           AND ($2::text = 'ALL' OR LOWER(COALESCE(g.state, fm.state, '')) = LOWER($2::text))
           AND ($3::text = 'ALL' OR LOWER(COALESCE(g.city, fm.city, '')) = LOWER($3::text))
           AND (COALESCE(ARRAY_LENGTH($4::text[], 1), 0) = 0 OR LOWER(COALESCE(g.state, fm.state, '')) = ANY($4::text[]))
           AND (
             $5::text = ''
             OR COALESCE(g.enterprise_name, fm.enterprise_name, '') ILIKE '%' || $5::text || '%'
             OR COALESCE(g.rmf_code, fm.rmf_code, '') ILIKE '%' || $5::text || '%'
             OR COALESCE(ml.whatsapp_no, '') ILIKE '%' || $5::text || '%'
             OR COALESCE(ml.message_body, '') ILIKE '%' || $5::text || '%'
           )
         ORDER BY ml.created_at DESC
         LIMIT 10000;`,
        [tenantId, params.stateFilter, params.cityFilter, allowedStatesArr, params.search]
      ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
    ]);

    const excelRows = itemsRes.rows.map(r => ({
      ...(r.raw_row_json || {}),
      State: r.state || '',
      'Location / City': r.city || '',
      Stage: r.followup_stage || 'UPLOADED',
      'WA Delivery': r.wa_delivery_status || 'PENDING',
      'Dispatch Call': r.dispatch_call_status || 'PENDING',
      'Escalation Call': r.escalation_call_status || 'NONE',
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
      conversationLogs: convRes.rows,
    };
  }

  public async fetchIndustryReportAnalytics(params: ExportFilterParams): Promise<Record<string, unknown>> {
    const pool = this.getPool();
    const tenantRes = await pool.query<{ id: string }>(
      'SELECT id FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1;',
      [params.tenantSlug]
    );
    const tenantId = tenantRes.rows[0]?.id;
    if (!tenantId) {
      throw new Error(`Tenant not found: ${params.tenantSlug}`);
    }
    const allowedStatesArr = Array.isArray(params.allowedStates)
      ? params.allowedStates.map(s => String(s).trim().toLowerCase()).filter(Boolean)
      : [];

    const winArgs = [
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
      (params.dispatchCallFilter || 'ALL').trim().toUpperCase(),
      (params.escalationCallFilter || 'ALL').trim().toUpperCase(),
      allowedStatesArr,
    ];

    const windowCte = `
      WITH scoped_groups AS (
        SELECT g.*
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
          AND ($12::text = 'ALL' OR COALESCE(g.dispatch_call_status, 'PENDING') = $12::text)
          AND ($13::text = 'ALL' OR COALESCE(g.escalation_call_status, 'NONE') = $13::text)
          AND (COALESCE(ARRAY_LENGTH($14::text[], 1), 0) = 0 OR LOWER(COALESCE(g.state, '')) = ANY($14::text[]))
          AND (
            $9::text = ''
            OR g.enterprise_name ILIKE '%' || $9::text || '%'
            OR g.rmf_code ILIKE '%' || $9::text || '%'
            OR COALESCE(g.whatsapp_no, '') ILIKE '%' || $9::text || '%'
            OR COALESCE(g.dispatch_nos, '') ILIKE '%' || $9::text || '%'
            OR COALESCE(g.invoice_nos, '') ILIKE '%' || $9::text || '%'
          )
      )
    `;

    const [execRes, courierRes, stateRes, careRes, botRes, topFaqRes, unmatchedRes, callingRes] = await Promise.all([
      pool.query<Record<string, unknown>>(
        `${windowCte}
         SELECT
           COUNT(*)::int AS total_batches,
           COALESCE(SUM(item_count), 0)::int AS total_orders,
           COALESCE(SUM(total_amount), 0)::numeric(14,2) AS total_value,
           COALESCE(SUM(total_amount) FILTER (WHERE status IN ('NO', 'NO_REPLY', 'PARTIAL_ISSUE')), 0)::numeric(14,2) AS value_at_risk,
           COUNT(*) FILTER (WHERE status = 'YES')::int AS yes_count,
           COUNT(*) FILTER (WHERE status = 'NO')::int AS no_count,
           COUNT(*) FILTER (WHERE status = 'NO_REPLY')::int AS no_reply_count,
           COUNT(*) FILTER (WHERE status = 'PARTIAL_ISSUE')::int AS partial_count,
           COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_count,
           COUNT(*) FILTER (WHERE followup_stage IN ('DAY_3_SENT', 'DAY_5_SENT'))::int AS day3_plus_sent,
           COUNT(*) FILTER (WHERE followup_stage = 'DAY_5_SENT')::int AS day5_sent,
           COUNT(*) FILTER (WHERE dispatch_call_status IN ('INITIATED', 'COMPLETED'))::int AS dispatch_call_attempted,
           COUNT(*) FILTER (WHERE escalation_call_status IN ('INITIATED', 'COMPLETED'))::int AS escalation_call_attempted,
           ROUND(AVG((last_replied_at::date - billing_date)) FILTER (WHERE status = 'YES' AND last_replied_at IS NOT NULL), 2) AS avg_confirm_days
         FROM scoped_groups;`,
        winArgs
      ),
      pool.query<Record<string, unknown>>(
        `${windowCte}
         SELECT
           COALESCE(NULLIF(TRIM(courier_names), ''), 'Unassigned Courier') AS courier_name,
           COUNT(*)::int AS total_batches,
           COALESCE(SUM(item_count), 0)::int AS total_orders,
           COALESCE(SUM(total_amount), 0)::numeric(14,2) AS total_value,
           COUNT(*) FILTER (WHERE status = 'YES')::int AS yes_count,
           COUNT(*) FILTER (WHERE followup_stage = 'DAY_5_SENT')::int AS delayed_day5_count,
           COUNT(*) FILTER (WHERE status = 'NO_REPLY')::int AS no_reply_count,
           COUNT(*) FILTER (WHERE status IN ('NO', 'PARTIAL_ISSUE'))::int AS issue_count,
           ROUND(AVG((last_replied_at::date - billing_date)) FILTER (WHERE status = 'YES' AND last_replied_at IS NOT NULL), 2) AS avg_confirm_days
         FROM scoped_groups
         GROUP BY 1
         ORDER BY total_batches DESC
         LIMIT 50;`,
        winArgs
      ),
      pool.query<Record<string, unknown>>(
        `${windowCte}
         SELECT
           COALESCE(NULLIF(TRIM(state), ''), 'Unknown State') AS state_name,
           COUNT(*)::int AS total_batches,
           COALESCE(SUM(total_amount), 0)::numeric(14,2) AS total_value,
           COALESCE(SUM(total_amount) FILTER (WHERE status IN ('NO', 'NO_REPLY', 'PARTIAL_ISSUE')), 0)::numeric(14,2) AS value_at_risk,
           COUNT(*) FILTER (WHERE status = 'YES')::int AS yes_count,
           COUNT(*) FILTER (WHERE status = 'NO')::int AS no_count,
           COUNT(*) FILTER (WHERE status = 'NO_REPLY')::int AS no_reply_count,
           COUNT(*) FILTER (WHERE status = 'PARTIAL_ISSUE')::int AS partial_count
         FROM scoped_groups
         GROUP BY 1
         ORDER BY total_batches DESC
         LIMIT 50;`,
        winArgs
      ),
      pool.query<Record<string, unknown>>(
        `SELECT
           t.department,
           COUNT(*)::int AS total_tickets,
           COUNT(*) FILTER (WHERE t.status IN ('OPEN', 'IN_PROGRESS', 'WAITING_VENDOR'))::int AS open_tickets,
           COUNT(*) FILTER (WHERE t.status IN ('RESOLVED', 'CLOSED'))::int AS resolved_tickets,
           COUNT(*) FILTER (WHERE t.sla_breached = TRUE)::int AS sla_breached_count,
           ROUND((AVG(EXTRACT(EPOCH FROM (t.first_response_at - t.created_at)) / 60.0) FILTER (WHERE t.first_response_at IS NOT NULL))::numeric, 1) AS avg_frt_min,
           ROUND((AVG(EXTRACT(EPOCH FROM (t.resolved_at - t.created_at)) / 3600.0) FILTER (WHERE t.resolved_at IS NOT NULL))::numeric, 1) AS avg_mttr_hours,
           ROUND((AVG(t.csat_score) FILTER (WHERE t.csat_score IS NOT NULL))::numeric, 2) AS csat_avg,
           COUNT(*) FILTER (WHERE t.csat_score IS NOT NULL)::int AS csat_count,
           COALESCE(SUM(t.reopened_count), 0)::int AS reopened_total
         FROM cb_support_tickets t
         WHERE t.tenant_id = $1::uuid
           AND ($2::text = 'ALL' OR LOWER(COALESCE(t.state, '')) = LOWER($2::text))
           AND ($3::text = 'ALL' OR LOWER(COALESCE(t.city, '')) = LOWER($3::text))
           AND (COALESCE(ARRAY_LENGTH($4::text[], 1), 0) = 0 OR LOWER(COALESCE(t.state, '')) = ANY($4::text[]))
         GROUP BY t.department
         ORDER BY total_tickets DESC;`,
        [tenantId, params.stateFilter, params.cityFilter, allowedStatesArr]
      ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
      pool.query<Record<string, unknown>>(
        `SELECT
           COUNT(*) FILTER (WHERE direction = 'INBOUND')::int AS total_inbound,
           COUNT(*) FILTER (WHERE resolved_by = 'RESOLVED_BY_BOT')::int AS resolved_by_bot,
           COUNT(*) FILTER (WHERE stage = 'FAQ_BOT')::int AS faq_hits,
           COUNT(*) FILTER (WHERE stage = 'CHATBOT_LOOKUP')::int AS order_lookups,
           COUNT(*) FILTER (WHERE resolved_by = 'ESCALATED_TO_SUPPORT')::int AS escalated_to_care,
           COUNT(*) FILTER (WHERE helpful_vote = 'HELPFUL')::int AS helpful_votes,
           COUNT(*) FILTER (WHERE direction = 'OUTBOUND' AND delivery_status = 'SENT')::int AS wa_sent,
           COUNT(*) FILTER (WHERE direction = 'OUTBOUND' AND delivery_status = 'DELIVERED')::int AS wa_delivered,
           COUNT(*) FILTER (WHERE direction = 'OUTBOUND' AND delivery_status = 'READ')::int AS wa_read,
           COUNT(*) FILTER (WHERE direction = 'OUTBOUND' AND delivery_status = 'FAILED')::int AS wa_failed
         FROM cb_message_logs
         WHERE tenant_id = $1::uuid
           AND created_at >= NOW() - ($2::int * INTERVAL '1 day');`,
        [tenantId, Math.max(1, params.daysBack || 60)]
      ).catch(() => ({ rows: [{}] })),
      pool.query<Record<string, unknown>>(
        `SELECT category, language_code, question, hit_count, updated_at
         FROM cb_faqs
         WHERE tenant_id = $1::uuid AND is_active = TRUE
         ORDER BY hit_count DESC, updated_at DESC
         LIMIT 15;`,
        [tenantId]
      ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
      pool.query<Record<string, unknown>>(
        `SELECT whatsapp_no, message_body, parsed_intent, bot_intent, created_at
         FROM cb_message_logs
         WHERE tenant_id = $1::uuid
           AND direction = 'INBOUND'
           AND COALESCE(resolved_by, '') IN ('UNMATCHED_INBOUND', 'ESCALATED_TO_SUPPORT')
           AND COALESCE(message_body, '') <> ''
         ORDER BY created_at DESC
         LIMIT 25;`,
        [tenantId]
      ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
      pool.query<Record<string, unknown>>(
        `SELECT
           trigger_reason,
           language_label,
           COUNT(*)::int AS total_calls,
           COUNT(*) FILTER (WHERE call_status = 'COMPLETED')::int AS completed_calls,
           COUNT(*) FILTER (WHERE call_status = 'NO_ANSWER')::int AS no_answer_calls,
           COUNT(*) FILTER (WHERE call_status = 'FAILED')::int AS failed_calls,
           ROUND(AVG(duration_sec) FILTER (WHERE duration_sec > 0), 1) AS avg_duration_sec
         FROM cb_call_logs
         WHERE tenant_id = $1::uuid
           AND ($2::text = 'ALL' OR LOWER(COALESCE(state, '')) = LOWER($2::text))
           AND ($3::text = 'ALL' OR LOWER(COALESCE(city, '')) = LOWER($3::text))
           AND (COALESCE(ARRAY_LENGTH($4::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY($4::text[]))
         GROUP BY trigger_reason, language_label
         ORDER BY total_calls DESC;`,
        [tenantId, params.stateFilter, params.cityFilter, allowedStatesArr]
      ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
    ]);

    return {
      ok: true,
      executive: execRes.rows[0] || {},
      courierScorecard: courierRes.rows,
      stateScorecard: stateRes.rows,
      careSla: careRes.rows,
      botAnalytics: {
        ...(botRes.rows[0] || {}),
        topFaqs: topFaqRes.rows,
        unmatchedQueries: unmatchedRes.rows,
      },
      callingSummary: callingRes.rows,
    };
  }

  public async hasActiveDbUsers(): Promise<boolean> {
    if (!this.isConfigured()) return false;
    try {
      const res = await this.getPool().query<{ exists: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM cb_users WHERE is_active = TRUE) AS exists;'
      );
      return Boolean(res.rows[0]?.exists);
    } catch {
      return false;
    }
  }

  public async findUserByUsername(username: string): Promise<CbUserRow | null> {
    const res = await this.getPool().query<CbUserRow>(
      `SELECT u.*, t.tenant_slug
       FROM cb_users u
       JOIN cb_tenants t ON t.id = u.tenant_id
       WHERE LOWER(u.username) = LOWER($1)
         AND u.is_active = TRUE
       LIMIT 1;`,
      [username.trim()]
    );
    return res.rows[0] || null;
  }

  public async touchUserLogin(userId: string): Promise<void> {
    await this.getPool().query('UPDATE cb_users SET last_login_at = NOW() WHERE id = $1::uuid;', [userId]);
  }

  public async ensureSeedUser(
    tenantSlug: string,
    username: string,
    fullName: string,
    passwordHash: string,
    role: CbUserRow['role'] = 'CALLBACK_MANAGER'
  ): Promise<void> {
    await this.getPool().query(
      `WITH t AS (SELECT id FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1)
       INSERT INTO cb_users (tenant_id, username, full_name, password_hash, role, allowed_states, is_active)
       SELECT t.id, LOWER(TRIM($2)), $3, $4, $5, '{}', TRUE
       FROM t
       ON CONFLICT (username) DO NOTHING;`,
      [tenantSlug, username, fullName, passwordHash, role]
    );
  }

  public async listUsers(tenantSlug: string): Promise<Array<Omit<CbUserRow, 'password_hash'>>> {
    const res = await this.getPool().query<Omit<CbUserRow, 'password_hash'>>(
      `SELECT u.id, u.tenant_id, t.tenant_slug, u.username, u.full_name, u.role, u.allowed_states,
              COALESCE(u.assigned_department, 'ALL') AS assigned_department,
              u.is_active, u.last_login_at, u.created_at, u.updated_at
       FROM cb_users u
       JOIN cb_tenants t ON t.id = u.tenant_id
       WHERE t.tenant_slug = $1
       ORDER BY u.created_at DESC;`,
      [tenantSlug]
    );
    return res.rows;
  }

  public async upsertUser(
    tenantSlug: string,
    input: {
      username: string;
      full_name: string;
      password_hash?: string;
      role: CbUserRow['role'];
      allowed_states?: string[];
      assigned_department?: string;
      is_active?: boolean;
    }
  ): Promise<Omit<CbUserRow, 'password_hash'> | null> {
    const cleanStates = Array.isArray(input.allowed_states)
      ? input.allowed_states.map(s => String(s).trim()).filter(Boolean)
      : [];
    const cleanDept = String(input.assigned_department || 'ALL').trim().toUpperCase() || 'ALL';
    const res = await this.getPool().query<Omit<CbUserRow, 'password_hash'>>(
      `WITH t AS (SELECT id FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1)
       INSERT INTO cb_users (tenant_id, username, full_name, password_hash, role, allowed_states, assigned_department, is_active)
       SELECT t.id, LOWER(TRIM($2)), TRIM($3), COALESCE($4, ''), $5, $6::text[], $7, COALESCE($8::boolean, TRUE)
       FROM t
       ON CONFLICT (username) DO UPDATE SET
         full_name = COALESCE(NULLIF(TRIM(EXCLUDED.full_name), ''), cb_users.full_name),
         password_hash = CASE WHEN COALESCE($4, '') <> '' THEN $4 ELSE cb_users.password_hash END,
         role = EXCLUDED.role,
         allowed_states = EXCLUDED.allowed_states,
         assigned_department = EXCLUDED.assigned_department,
         is_active = EXCLUDED.is_active,
         updated_at = NOW()
       RETURNING id, tenant_id, $1 AS tenant_slug, username, full_name, role, allowed_states, assigned_department, is_active, last_login_at, created_at, updated_at;`,
      [
        tenantSlug,
        input.username,
        input.full_name || input.username,
        input.password_hash || '',
        input.role,
        cleanStates,
        cleanDept,
        input.is_active !== false,
      ]
    );
    return res.rows[0] || null;
  }

  public async deleteUser(tenantSlug: string, userId: string): Promise<boolean> {
    const res = await this.getPool().query(
      `DELETE FROM cb_users u
       USING cb_tenants t
       WHERE u.tenant_id = t.id
         AND t.tenant_slug = $1
         AND u.id = $2::uuid;`,
      [tenantSlug, userId]
    );
    return (res.rowCount || 0) > 0;
  }

  public async updateVendorGroupPhone(
    tenantSlug: string,
    groupId: string,
    whatsappNo: string,
    allowedStates: string[] = []
  ): Promise<Record<string, unknown> | null> {
    const statesLower = allowedStates.map(s => s.toLowerCase()).filter(Boolean);
    const res = await this.getPool().query<Record<string, unknown>>(
      `WITH t AS (SELECT id FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1),
       upd_grp AS (
         UPDATE cb_vendor_groups g
         SET whatsapp_no = $3,
             wa_delivery_error = NULL,
             wa_delivery_status = CASE WHEN wa_delivery_status = 'FAILED' THEN 'PENDING' ELSE wa_delivery_status END,
             updated_at = NOW()
         FROM t
         WHERE g.id = $2::uuid
           AND g.tenant_id = t.id
           AND (COALESCE(ARRAY_LENGTH($4::text[], 1), 0) = 0 OR LOWER(COALESCE(g.state, '')) = ANY($4::text[]))
         RETURNING g.*
       ),
       sync_master AS (
         UPDATE cb_franchisee_master fm
         SET whatsapp_no = $3, updated_at = NOW()
         FROM upd_grp ug
         WHERE fm.tenant_id = ug.tenant_id AND fm.rmf_code = ug.rmf_code
       )
       SELECT * FROM upd_grp;`,
      [tenantSlug, groupId, whatsappNo, statesLower]
    );
    return res.rows[0] || null;
  }

  public async updateVendorGroupStatus(
    tenantSlug: string,
    groupId: string,
    status: string,
    note: string,
    actor: string,
    allowedStates: string[] = []
  ): Promise<Record<string, unknown> | null> {
    const statesLower = allowedStates.map(s => s.toLowerCase()).filter(Boolean);
    const res = await this.getPool().query<Record<string, unknown>>(
      `WITH t AS (SELECT id FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1),
       upd_grp AS (
         UPDATE cb_vendor_groups g
         SET status = $3,
             quoted_status_note = COALESCE(NULLIF($4, ''), g.quoted_status_note),
             last_replied_at = NOW(),
             updated_at = NOW()
         FROM t
         WHERE g.id = $2::uuid
           AND g.tenant_id = t.id
           AND (COALESCE(ARRAY_LENGTH($6::text[], 1), 0) = 0 OR LOWER(COALESCE(g.state, '')) = ANY($6::text[]))
         RETURNING g.*
       ),
       ins_log AS (
         INSERT INTO cb_message_logs (
           tenant_id, group_id, direction, whatsapp_no, stage, message_body, parsed_intent, resolved_by
         )
         SELECT ug.tenant_id, ug.id, 'MANUAL', ug.whatsapp_no, ug.followup_stage, COALESCE(NULLIF($4, ''), 'Manual status: ' || $3), $3, $5
         FROM upd_grp ug
       )
       SELECT * FROM upd_grp;`,
      [tenantSlug, groupId, status, note, actor, statesLower]
    );
    return res.rows[0] || null;
  }

  public async getVendorGroupDetail(
    tenantSlug: string,
    groupId: string,
    allowedStates: string[] = []
  ): Promise<{
    group: Record<string, unknown>;
    items: Array<Record<string, unknown>>;
    messages: Array<Record<string, unknown>>;
    calls: Array<Record<string, unknown>>;
    tickets: Array<Record<string, unknown>>;
  } | null> {
    const pool = this.getPool();
    const statesLower = allowedStates.map(s => s.toLowerCase()).filter(Boolean);
    const grpRes = await pool.query<Record<string, unknown>>(
      `SELECT g.*, TO_CHAR(g.billing_date, 'DD-MM-YYYY') AS billing_date_fmt
       FROM cb_vendor_groups g
       JOIN cb_tenants t ON t.id = g.tenant_id
       WHERE t.tenant_slug = $1
         AND g.id = $2::uuid
         AND (COALESCE(ARRAY_LENGTH($3::text[], 1), 0) = 0 OR LOWER(COALESCE(g.state, '')) = ANY($3::text[]))
       LIMIT 1;`,
      [tenantSlug, groupId, statesLower]
    );
    const group = grpRes.rows[0];
    if (!group) return null;

    const [itemsRes, msgsRes, callsRes, tktRes] = await Promise.all([
      pool.query<Record<string, unknown>>(
        `SELECT id, excel_row_no, sr_no, invoice_no, product_name, qty, total_amount, dispatch_doc_no,
                courier_name, item_status, issue_qty, issue_note, admin_remark
         FROM cb_dispatch_items
         WHERE group_id = $1::uuid
         ORDER BY excel_row_no ASC;`,
        [groupId]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT id, direction, wa_message_id, whatsapp_no, stage, message_body, parsed_intent, resolved_by,
                delivery_status, delivery_error, created_at
         FROM cb_message_logs
         WHERE group_id = $1::uuid
         ORDER BY created_at DESC
         LIMIT 50;`,
        [groupId]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT id, trigger_reason, language_code, language_label, provider, workflow_run_id, workflow_run_name,
                call_status, call_disposition, duration_sec, recording_url, transcript_text, ai_summary,
                department_routed, error_message, created_at, completed_at
         FROM cb_call_logs
         WHERE group_id = $1::uuid
         ORDER BY created_at DESC
         LIMIT 30;`,
        [groupId]
      ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
      pool.query<Record<string, unknown>>(
        `SELECT id, ticket_number, issue_category, department, priority, status, resolution_code,
                ai_summary, suggested_reply, created_at, resolved_at
         FROM cb_support_tickets
         WHERE group_id = $1::uuid
         ORDER BY created_at DESC
         LIMIT 20;`,
        [groupId]
      ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
    ]);

    return {
      group,
      items: itemsRes.rows,
      messages: msgsRes.rows,
      calls: callsRes.rows,
      tickets: tktRes.rows,
    };
  }

  public async processNoReplyEscalations(tenantSlug: string): Promise<{ escalated_count: number; escalated_group_ids: string[] }> {
    const res = await this.getPool().query<{ escalated_count: number; escalated_group_ids: string[] }>(
      'SELECT * FROM cb_process_no_reply_escalations($1);',
      [tenantSlug]
    );
    return res.rows[0] || { escalated_count: 0, escalated_group_ids: [] };
  }

  public async upsertBackgroundJob(job: {
    id: string;
    type: string;
    status: string;
    progress: Record<string, unknown>;
    result?: unknown;
    error?: string;
    createdAt: string;
    updatedAt: string;
    finishedAt?: string;
  }): Promise<void> {
    await this.getPool().query(
      `INSERT INTO cb_background_jobs (id, type, status, progress, result, error, created_at, updated_at, finished_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7::timestamptz, $8::timestamptz, $9::timestamptz)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         progress = EXCLUDED.progress,
         result = EXCLUDED.result,
         error = EXCLUDED.error,
         updated_at = EXCLUDED.updated_at,
         finished_at = EXCLUDED.finished_at;`,
      [
        job.id,
        job.type,
        job.status,
        JSON.stringify(job.progress || {}),
        job.result !== undefined ? JSON.stringify(job.result) : null,
        job.error || null,
        job.createdAt,
        job.updatedAt,
        job.finishedAt || null,
      ]
    );
  }

  public async getBackgroundJob(id: string): Promise<{
    id: string;
    type: 'dispatch' | 'export' | 'upload';
    status: 'queued' | 'running' | 'completed' | 'failed';
    progress: Record<string, unknown>;
    result?: unknown;
    error?: string;
    createdAt: string;
    updatedAt: string;
    finishedAt?: string;
  } | null> {
    const res = await this.getPool().query<Record<string, unknown>>(
      'SELECT * FROM cb_background_jobs WHERE id = $1 LIMIT 1;',
      [id]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: String(r.id),
      type: String(r.type) as 'dispatch' | 'export' | 'upload',
      status: String(r.status) as 'queued' | 'running' | 'completed' | 'failed',
      progress: (r.progress as Record<string, unknown>) || {},
      ...(r.result !== null && r.result !== undefined ? { result: r.result } : {}),
      ...(r.error ? { error: String(r.error) } : {}),
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString(),
      ...(r.finished_at ? { finishedAt: new Date(String(r.finished_at)).toISOString() } : {}),
    };
  }

  public async listBackgroundJobs(): Promise<Array<{
    id: string;
    type: 'dispatch' | 'export' | 'upload';
    status: 'queued' | 'running' | 'completed' | 'failed';
    progress: Record<string, unknown>;
    result?: unknown;
    error?: string;
    createdAt: string;
    updatedAt: string;
    finishedAt?: string;
  }>> {
    const res = await this.getPool().query<Record<string, unknown>>(
      'SELECT * FROM cb_background_jobs ORDER BY created_at DESC LIMIT 30;'
    );
    return res.rows.map(r => ({
      id: String(r.id),
      type: String(r.type) as 'dispatch' | 'export' | 'upload',
      status: String(r.status) as 'queued' | 'running' | 'completed' | 'failed',
      progress: (r.progress as Record<string, unknown>) || {},
      ...(r.result !== null && r.result !== undefined ? { result: r.result } : {}),
      ...(r.error ? { error: String(r.error) } : {}),
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString(),
      ...(r.finished_at ? { finishedAt: new Date(String(r.finished_at)).toISOString() } : {}),
    }));
  }

  public async getTenantBranding(tenantSlug: string): Promise<Record<string, unknown> | null> {
    const res = await this.getPool().query<Record<string, unknown>>(
      `SELECT tenant_slug,
              COALESCE(NULLIF(TRIM(brand_name), ''), 'CB Ops Suite') AS brand_name,
              COALESCE(NULLIF(TRIM(brand_short_code), ''), 'CB') AS brand_short_code,
              COALESCE(support_email, '') AS support_email,
              COALESCE(onboarding_completed, FALSE) AS onboarding_completed,
              COALESCE(support_whatsapp_no, '') AS support_whatsapp_no
       FROM cb_tenants
       WHERE tenant_slug = $1
       LIMIT 1;`,
      [tenantSlug]
    );
    return res.rows[0] || null;
  }

  public async upsertTenantBranding(
    tenantSlug: string,
    input: {
      brand_name?: string;
      brand_short_code?: string;
      support_email?: string;
      onboarding_completed?: boolean;
    }
  ): Promise<Record<string, unknown> | null> {
    const res = await this.getPool().query<Record<string, unknown>>(
      `UPDATE cb_tenants
       SET brand_name = COALESCE(NULLIF(TRIM($2), ''), brand_name),
           brand_short_code = COALESCE(NULLIF(TRIM($3), ''), brand_short_code),
           support_email = COALESCE($4, support_email),
           onboarding_completed = COALESCE($5, onboarding_completed),
           updated_at = NOW()
       WHERE tenant_slug = $1
       RETURNING tenant_slug, brand_name, brand_short_code, support_email, onboarding_completed;`,
      [
        tenantSlug,
        input.brand_name ?? null,
        input.brand_short_code ? input.brand_short_code.slice(0, 4).toUpperCase() : null,
        input.support_email ?? null,
        input.onboarding_completed ?? null,
      ]
    );
    return res.rows[0] || null;
  }

  public async getReadinessSummary(tenantSlug: string): Promise<Record<string, unknown>> {
    const pool = this.getPool();
    const tenantRes = await pool.query<Record<string, unknown>>(
      `SELECT id, tenant_slug, brand_name, brand_short_code, support_whatsapp_no, onboarding_completed
       FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1;`,
      [tenantSlug]
    );
    const tenant = tenantRes.rows[0];
    if (!tenant) return { tenantExists: false };
    const [migs, rules, users, faqs] = await Promise.all([
      pool.query<{ version: string }>('SELECT version FROM cb_schema_migrations ORDER BY version DESC LIMIT 12;').catch(() => ({ rows: [] })),
      pool.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM cb_state_rules WHERE tenant_id = $1::uuid AND is_active = TRUE;', [tenant.id]).catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM cb_users WHERE tenant_id = $1::uuid AND is_active = TRUE;', [tenant.id]).catch(() => ({ rows: [{ cnt: 0 }] })),
      pool.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM cb_faqs WHERE tenant_id = $1::uuid AND is_active = TRUE;', [tenant.id]).catch(() => ({ rows: [{ cnt: 0 }] })),
    ]);
    return {
      tenantExists: true,
      brandName: tenant.brand_name,
      supportWhatsappNo: tenant.support_whatsapp_no || '',
      onboardingCompleted: Boolean(tenant.onboarding_completed),
      migrations: migs.rows.map(r => r.version),
      activeStateRules: rules.rows[0]?.cnt ?? 0,
      activeUsersCount: users.rows[0]?.cnt ?? 0,
      activeFaqsCount: faqs.rows[0]?.cnt ?? 0,
    };
  }

  public async applyFastPathReply(event: {
    messageId: string;
    phone: string;
    text: string;
    buttonPayload?: string | null;
    replyToMessageId?: string | null;
    mediaId?: string | null;
    mediaType?: string | null;
    mediaFilename?: string | null;
    tenantSlug?: string;
  }): Promise<{
    handled: boolean;
    intent: 'YES' | 'NO' | 'STOP' | 'CUSTOM_MESSAGE';
    matchedBatches: number;
    groupId?: string;
    enterpriseName?: string;
    dispatchNos?: string;
    courierNames?: string;
    anyDay5Sent?: boolean;
    replyText?: string;
    duplicate?: boolean;
  }> {
    const clean = String(event.text || '').trim().toLowerCase();
    const btn = String(event.buttonPayload || '').trim();
    const yesMatch = btn.match(/^CB_YES:([0-9a-fA-F-]{36})$/);
    const noMatch = btn.match(/^CB_NO:([0-9a-fA-F-]{36})$/);
    let intent: 'YES' | 'NO' | 'STOP' | 'CUSTOM_MESSAGE' = 'CUSTOM_MESSAGE';
    let targetGroupId: string | null = null;
    if (yesMatch?.[1]) {
      intent = 'YES';
      targetGroupId = yesMatch[1];
    } else if (noMatch?.[1]) {
      intent = 'NO';
      targetGroupId = noMatch[1];
    } else if (/^CB_YES$/i.test(btn) || /^(1|yes|y|yes[,\s]*arrived|yes[,\s]*received|arrived|received|ok|haan|ha|ho|ho[,\s]*milala|mil\s*gaya)$/i.test(clean)) {
      intent = 'YES';
    } else if (/^CB_NO$/i.test(btn) || /^(2|no|n|no[,\s]*not\s*arrived|not\s*arrived|not\s*received|no[,\s]*issue|nahi|nhi)$/i.test(clean)) {
      intent = 'NO';
    } else if (/^(stop|unsubscribe)$/i.test(clean)) {
      intent = 'STOP';
    }

    const res = await this.getPool().query<Record<string, unknown>>(
      `WITH tenant_cfg AS (
        SELECT id AS tenant_id FROM cb_tenants WHERE tenant_slug = $5 LIMIT 1
      ),
      quoted_target AS (
        SELECT ml.group_id FROM cb_message_logs ml
        JOIN tenant_cfg tc ON tc.tenant_id = ml.tenant_id
        WHERE NULLIF($7, '') IS NOT NULL AND ml.wa_message_id = $7 AND ml.group_id IS NOT NULL
        LIMIT 1
      ),
      resolved_target AS (
        SELECT g.id, g.followup_stage, g.enterprise_name, g.dispatch_nos, g.courier_names
        FROM cb_vendor_groups g
        JOIN tenant_cfg tc ON tc.tenant_id = g.tenant_id
        LEFT JOIN quoted_target qt ON TRUE
        WHERE (
          ($6::uuid IS NOT NULL AND g.id = $6::uuid)
          OR ($6::uuid IS NULL AND qt.group_id IS NOT NULL AND g.id = qt.group_id)
          OR (
            $6::uuid IS NULL AND qt.group_id IS NULL
            AND REGEXP_REPLACE(COALESCE(g.whatsapp_no, ''), '\\D', '', 'g') = $1
            AND g.followup_stage IN ('DAY_3_SENT', 'DAY_5_SENT')
            AND g.status IN ('PENDING', 'NO', 'NO_REPLY', 'PARTIAL_ISSUE')
          )
        )
        ORDER BY CASE WHEN g.id = $6::uuid THEN 0 WHEN g.id = qt.group_id THEN 1 ELSE 2 END, g.billing_date DESC, g.created_at DESC
        LIMIT 1
      ),
      existing_wamid AS (
        SELECT 1 AS hit FROM cb_message_logs ml
        JOIN tenant_cfg tc ON tc.tenant_id = ml.tenant_id
        WHERE NULLIF($4, '') IS NOT NULL AND ml.direction = 'INBOUND' AND ml.wa_message_id = $4
        LIMIT 1
      ),
      should_handle AS (
        SELECT EXISTS(
          SELECT 1 FROM resolved_target rt
          WHERE $2 IN ('YES', 'STOP') OR ($2 = 'NO' AND rt.followup_stage <> 'DAY_5_SENT')
        ) AS can_handle
      ),
      claim_wamid AS (
        INSERT INTO cb_message_logs (
          tenant_id, group_id, direction, wa_message_id, whatsapp_no, stage, message_body, parsed_intent, resolved_by, media_id, media_type, media_filename
        )
        SELECT tc.tenant_id, rt.id, 'INBOUND', NULLIF($4, ''), $1, COALESCE(rt.followup_stage, 'UNMATCHED'), $3, $2,
               CASE WHEN $6::uuid IS NOT NULL THEN 'FAST_PATH_BTN' ELSE 'FAST_PATH_2OPT' END,
               NULLIF($8, ''), NULLIF($9, ''), NULLIF($10, '')
        FROM tenant_cfg tc
        JOIN resolved_target rt ON TRUE
        CROSS JOIN should_handle sh
        WHERE sh.can_handle = TRUE
        ON CONFLICT (tenant_id, wa_message_id) WHERE direction = 'INBOUND' AND wa_message_id IS NOT NULL
        DO NOTHING
        RETURNING id
      ),
      is_new_event AS (
        SELECT CASE
          WHEN EXISTS(SELECT 1 FROM should_handle WHERE can_handle = TRUE)
            THEN (EXISTS(SELECT 1 FROM claim_wamid) OR NULLIF($4, '') IS NULL)
          ELSE NOT EXISTS(SELECT 1 FROM existing_wamid)
        END AS fresh
      ),
      upd AS (
        UPDATE cb_vendor_groups g
        SET status = CASE WHEN $2 = 'YES' THEN 'YES' WHEN $2 = 'NO' THEN 'NO' ELSE g.status END,
            last_reply_text = $3, last_replied_at = NOW(), last_inbound_wa_at = NOW(),
            quoted_status_note = '"' || LEFT(COALESCE(NULLIF($3, ''), $2), 140) || '"',
            updated_at = NOW()
        FROM resolved_target rt
        CROSS JOIN is_new_event ine
        CROSS JOIN should_handle sh
        WHERE g.id = rt.id AND ine.fresh = TRUE AND sh.can_handle = TRUE
        RETURNING g.id, g.enterprise_name, g.dispatch_nos, g.courier_names, g.followup_stage
      )
      SELECT (SELECT fresh FROM is_new_event) AS is_fresh,
             COUNT(u.id)::int AS matched_batches,
             MIN(u.id::text) AS group_id,
             MAX(u.enterprise_name) AS enterprise_name,
             MAX(u.dispatch_nos) AS dispatch_nos,
             MAX(u.courier_names) AS courier_names,
             BOOL_OR(u.followup_stage = 'DAY_5_SENT') AS any_day5_sent
      FROM upd u;`,
      [
        event.phone,
        intent,
        event.text,
        event.messageId,
        event.tenantSlug || 'default-client',
        targetGroupId,
        event.replyToMessageId || null,
        event.mediaId || null,
        event.mediaType || null,
        event.mediaFilename || null,
      ]
    );
    const row = res.rows[0] || {};
    if (row.is_fresh === false) {
      return { handled: true, duplicate: true, intent, matchedBatches: 0 };
    }
    const matched = Number(row.matched_batches || 0);
    let replyText: string | undefined;
    if (matched > 0) {
      if (intent === 'YES') {
        replyText = `✅ *Thank you!* We have marked your dispatch (${row.dispatch_nos || ''}) as *Arrived*.`;
      } else if (intent === 'NO' && !row.any_day5_sent) {
        replyText = `⏳ *Noted.* Dispatch (${row.dispatch_nos || ''}) is marked as *Not Arrived* yet. We will check again on Day +5—or reply *1* anytime once received.`;
      } else if (intent === 'STOP') {
        replyText = '🔕 You have been opted out of automated dispatch follow-up messages.';
      }
    }
    return {
      handled: matched > 0 && (intent === 'YES' || (intent === 'NO' && !row.any_day5_sent) || intent === 'STOP'),
      intent,
      matchedBatches: matched,
      groupId: row.group_id ? String(row.group_id) : undefined,
      enterpriseName: row.enterprise_name ? String(row.enterprise_name) : undefined,
      dispatchNos: row.dispatch_nos ? String(row.dispatch_nos) : undefined,
      courierNames: row.courier_names ? String(row.courier_names) : undefined,
      anyDay5Sent: Boolean(row.any_day5_sent),
      replyText,
    };
  }

  public async resolveRiyanshTenantSlug(requestedSlug?: string): Promise<string> {
    const cleaned = String(requestedSlug || '').trim() || 'default-client';
    if (!this.isConfigured()) return cleaned === 'riyansh' ? 'default-client' : cleaned;
    try {
      const pool = this.getPool();
      if (cleaned !== 'riyansh') {
        const check = await pool.query<{ tenant_slug: string }>(
          'SELECT tenant_slug FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1;',
          [cleaned]
        );
        return check.rows[0]?.tenant_slug || 'default-client';
      }
      const res = await pool.query<{ tenant_slug: string; cnt: number }>(
        `SELECT t.tenant_slug,
                (SELECT COUNT(*)::int FROM cb_vendor_groups g WHERE g.tenant_id = t.id) AS cnt
         FROM cb_tenants t
         WHERE t.tenant_slug IN ('riyansh', 'default-client')
         ORDER BY CASE WHEN t.tenant_slug = 'riyansh' AND (SELECT COUNT(*) FROM cb_vendor_groups g WHERE g.tenant_id = t.id) > 0 THEN 0
                       WHEN t.tenant_slug = 'default-client' THEN 1
                       ELSE 2 END
         LIMIT 1;`
      );
      return res.rows[0]?.tenant_slug || 'default-client';
    } catch {
      return 'default-client';
    }
  }

  public async fetchRiyanshDashboardData(opts: {
    tenantSlug: string;
    dateIso: string;
    allowedStates?: string[];
    rowLimit?: number;
  }): Promise<{
    tenant: Record<string, unknown> | null;
    groups: Array<Record<string, unknown>>;
    calls: Array<Record<string, unknown>>;
    tickets: Array<Record<string, unknown>>;
    faqs: Array<Record<string, unknown>>;
    stateRules: StateRuleRow[];
    uploads: Array<Record<string, unknown>>;
    paymentsSummary: Record<string, unknown>;
    botStats: Record<string, unknown>;
    dailyDigests: Array<Record<string, unknown>>;
  }> {
    const pool = this.getPool();
    const tenantRes = await pool.query<Record<string, unknown>>(
      `SELECT id, tenant_slug, tenant_name, brand_name, brand_short_code, day3_wait_days, day5_wait_days,
              zero_order_days, escalation_call_days, call_start_hour, call_end_hour,
              auto_call_on_dispatch, auto_call_no_reply, auto_call_zero_order
       FROM cb_tenants
       WHERE tenant_slug = $1
       LIMIT 1;`,
      [opts.tenantSlug]
    );
    const tenant = tenantRes.rows[0] || null;
    if (!tenant) {
      return {
        tenant: null,
        groups: [],
        calls: [],
        tickets: [],
        faqs: [],
        stateRules: [],
        uploads: [],
        paymentsSummary: {},
        botStats: {},
        dailyDigests: [],
      };
    }

    const tenantId = String(tenant.id);
    const allowedArr = Array.isArray(opts.allowedStates)
      ? opts.allowedStates.map(s => String(s).trim().toLowerCase()).filter(Boolean)
      : [];
    const limit = Math.min(Math.max(Number(opts.rowLimit) || 500, 50), 2000);

    const [groupsRes, callsRes, ticketsRes, faqsRes, rulesRes, uploadsRes, payRes, botRes, digestRes] = await Promise.all([
      pool.query<Record<string, unknown>>(
        `SELECT id, rmf_code, enterprise_name, whatsapp_no, state, city, distributor_name,
                TO_CHAR(billing_date, 'YYYY-MM-DD') AS billing_date,
                TO_CHAR((COALESCE(day5_sent_at, day3_sent_at, created_at) AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS activity_date,
                dispatch_nos, invoice_nos, courier_names, total_amount,
                followup_stage, status, wa_delivery_status,
                day3_sent_at, day5_sent_at, last_reply_text, last_replied_at,
                last_call_status, last_call_disposition, dispatch_call_status, escalation_call_status,
                created_at, updated_at
         FROM cb_vendor_groups
         WHERE tenant_id = $1::uuid
           AND (COALESCE(ARRAY_LENGTH($2::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY($2::text[]))
           AND (
             billing_date >= ($3::date - INTERVAL '45 days')::date
             OR (day3_sent_at AT TIME ZONE 'Asia/Kolkata')::date = $3::date
             OR (day5_sent_at AT TIME ZONE 'Asia/Kolkata')::date = $3::date
             OR (created_at AT TIME ZONE 'Asia/Kolkata')::date = $3::date
           )
         ORDER BY billing_date DESC, created_at DESC
         LIMIT $4::int;`,
        [tenantId, allowedArr, opts.dateIso, limit]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT id, group_id, rmf_code, enterprise_name, whatsapp_no, state, city,
                trigger_reason, language_code, call_topic, call_status, call_disposition,
                duration_sec, recording_url, transcript_url, transcript_text, ai_summary,
                department_routed, workflow_run_id, workflow_run_name,
                TO_CHAR((created_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS call_date,
                TO_CHAR(created_at AT TIME ZONE 'Asia/Kolkata', 'HH12:MI AM') AS call_time,
                created_at
         FROM cb_call_logs
         WHERE tenant_id = $1::uuid
           AND (COALESCE(ARRAY_LENGTH($2::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY($2::text[]))
           AND created_at >= ($3::date - INTERVAL '30 days')
         ORDER BY created_at DESC
         LIMIT $4::int;`,
        [tenantId, allowedArr, opts.dateIso, limit]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT id, ticket_number, group_id, call_log_id, rmf_code, enterprise_name,
                whatsapp_no, state, city, distributor_name, source_channel, issue_category,
                department, priority, status, language_code, original_message, ai_summary,
                suggested_reply, media_urls_json, assigned_agent,
                TO_CHAR((created_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS ticket_date,
                TO_CHAR((created_at AT TIME ZONE 'Asia/Kolkata')::date, 'DD-MM-YYYY') AS ticket_date_dmy,
                TO_CHAR(created_at AT TIME ZONE 'Asia/Kolkata', 'HH12:MI AM') AS ticket_time,
                created_at, updated_at
         FROM cb_support_tickets
         WHERE tenant_id = $1::uuid
           AND (COALESCE(ARRAY_LENGTH($2::text[], 1), 0) = 0 OR LOWER(COALESCE(state, '')) = ANY($2::text[]))
         ORDER BY created_at DESC
         LIMIT $3::int;`,
        [tenantId, allowedArr, Math.min(limit, 300)]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT id, category, language_code, question, keywords, answer_text, hit_count, is_active, updated_at
         FROM cb_faqs
         WHERE tenant_id = $1::uuid AND is_active = TRUE
         ORDER BY hit_count DESC, updated_at DESC
         LIMIT 200;`,
        [tenantId]
      ),
      pool.query<StateRuleRow>(
        `SELECT * FROM cb_state_rules WHERE tenant_id = $1::uuid ORDER BY state_name ASC;`,
        [tenantId]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT id, file_name, total_rows, grouped_vendors, skipped_rows, status,
                TO_CHAR(created_at AT TIME ZONE 'Asia/Kolkata', 'DD-MM-YYYY HH24:MI') AS created_fmt,
                created_at
         FROM cb_uploads
         WHERE tenant_id = $1::uuid
         ORDER BY created_at DESC
         LIMIT 25;`,
        [tenantId]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT
           COUNT(*)::int AS total_invoices,
           COUNT(*) FILTER (WHERE current_status = 'PAID')::int AS paid_count,
           COUNT(*) FILTER (WHERE current_status <> 'PAID')::int AS unpaid_count,
           COALESCE(SUM(balance_due) FILTER (WHERE current_status <> 'PAID'), 0)::text AS pending_amount
         FROM cb_payment_invoices
         WHERE tenant_id = $1::uuid;`,
        [tenantId]
      ).catch(() => ({ rows: [{}] })),
      pool.query<Record<string, unknown>>(
        `SELECT
           COUNT(*) FILTER (WHERE direction = 'INBOUND' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date)::int AS inbound_today,
           COUNT(*) FILTER (WHERE direction = 'OUTBOUND' AND resolved_by LIKE '%BOT%' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date)::int AS bot_replies_today
         FROM cb_message_logs
         WHERE tenant_id = $1::uuid;`,
        [tenantId, opts.dateIso]
      ).catch(() => ({ rows: [{}] })),
      pool.query<Record<string, unknown>>(
        `SELECT id,
                TO_CHAR(report_date, 'YYYY-MM-DD') AS report_date,
                TO_CHAR(created_at AT TIME ZONE 'Asia/Kolkata', 'DD-MM-YYYY HH12:MI AM') AS created_fmt,
                subject,
                digest_text,
                metrics_json,
                wa_sent
         FROM cb_daily_reports
         WHERE tenant_slug = $1
         ORDER BY created_at DESC
         LIMIT 12;`,
        [opts.tenantSlug]
      ).catch(() => ({ rows: [] })),
    ]);

    return {
      tenant,
      groups: groupsRes.rows,
      calls: callsRes.rows,
      tickets: ticketsRes.rows,
      faqs: faqsRes.rows,
      stateRules: rulesRes.rows,
      uploads: uploadsRes.rows,
      paymentsSummary: payRes.rows[0] || {},
      botStats: botRes.rows[0] || {},
      dailyDigests: digestRes.rows || [],
    };
  }

  public async listDailyReports(tenantSlug: string, limit = 15): Promise<Array<Record<string, unknown>>> {
    try {
      const res = await this.getPool().query<Record<string, unknown>>(
        `SELECT id,
                TO_CHAR(report_date, 'YYYY-MM-DD') AS report_date,
                TO_CHAR(created_at AT TIME ZONE 'Asia/Kolkata', 'DD-MM-YYYY HH12:MI AM') AS created_fmt,
                subject,
                digest_text,
                metrics_json,
                wa_sent,
                created_at
         FROM cb_daily_reports
         WHERE tenant_slug = $1
         ORDER BY created_at DESC
         LIMIT $2::int;`,
        [tenantSlug, Math.min(Math.max(limit, 1), 50)]
      );
      return res.rows;
    } catch {
      return [];
    }
  }

  public async searchRiyanshReportRows(opts: {
    tenantSlug: string;
    dateFrom: string;
    dateTo: string;
    state?: string;
    franchisee?: string;
    response?: string;
    waStatus?: string;
    orderDate?: string;
    search?: string;
    allowedStates?: string[];
    limit?: number;
  }): Promise<Array<Record<string, unknown>>> {
    const pool = this.getPool();
    const tenantRes = await pool.query<{ id: string }>(
      'SELECT id FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1;',
      [opts.tenantSlug]
    );
    const tenantId = tenantRes.rows[0]?.id;
    if (!tenantId) return [];

    const allowedArr = Array.isArray(opts.allowedStates)
      ? opts.allowedStates.map(s => String(s).trim().toLowerCase()).filter(Boolean)
      : [];
    const limit = Math.min(Math.max(Number(opts.limit) || 1000, 1), 10000);

    const res = await pool.query<Record<string, unknown>>(
      `SELECT g.id, g.rmf_code, g.enterprise_name, g.whatsapp_no, g.state, g.city, g.distributor_name,
              TO_CHAR(g.billing_date, 'YYYY-MM-DD') AS billing_date,
              TO_CHAR(COALESCE((COALESCE(g.day5_sent_at, g.day3_sent_at, g.created_at) AT TIME ZONE 'Asia/Kolkata')::date, g.billing_date), 'YYYY-MM-DD') AS row_date,
              g.dispatch_nos, g.invoice_nos, g.courier_names, g.total_amount,
              g.followup_stage, g.status, g.wa_delivery_status,
              g.day3_sent_at, g.day5_sent_at, g.last_call_status, g.dispatch_call_status, g.escalation_call_status
       FROM cb_vendor_groups g
       WHERE g.tenant_id = $1::uuid
         AND (COALESCE(ARRAY_LENGTH($2::text[], 1), 0) = 0 OR LOWER(COALESCE(g.state, '')) = ANY($2::text[]))
         AND COALESCE((COALESCE(g.day5_sent_at, g.day3_sent_at, g.created_at) AT TIME ZONE 'Asia/Kolkata')::date, g.billing_date) BETWEEN $3::date AND $4::date
         AND ($5 = '' OR LOWER(COALESCE(g.state, '')) = LOWER($5))
         AND ($6 = '' OR LOWER(g.enterprise_name) = LOWER($6))
         AND ($7 = '' OR g.billing_date = $7::date)
         AND (
           $8 = ''
           OR g.enterprise_name ILIKE '%' || $8 || '%'
           OR g.rmf_code ILIKE '%' || $8 || '%'
           OR COALESCE(g.whatsapp_no, '') ILIKE '%' || $8 || '%'
           OR g.invoice_nos ILIKE '%' || $8 || '%'
           OR g.dispatch_nos ILIKE '%' || $8 || '%'
         )
       ORDER BY g.billing_date DESC, g.created_at DESC
       LIMIT $9::int;`,
      [
        tenantId,
        allowedArr,
        opts.dateFrom,
        opts.dateTo,
        String(opts.state || '').trim(),
        String(opts.franchisee || '').trim(),
        /^\d{4}-\d{2}-\d{2}$/.test(String(opts.orderDate || '').trim()) ? String(opts.orderDate).trim() : '',
        String(opts.search || '').trim(),
        limit,
      ]
    );
    return res.rows;
  }

  public async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}
