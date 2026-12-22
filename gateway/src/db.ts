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
  role: 'SUPER_ADMIN' | 'CALLBACK_MANAGER' | 'CALLBACK_OPERATOR' | 'CARE_AGENT';
  allowed_states: string[];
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
         day3_wait_days, day5_wait_days, escalation_call_days,
         send_start_hour, send_end_hour, call_start_hour, call_end_hour, is_active
       )
       SELECT t.id, TRIM($2), TRIM($3), TRIM($4), TRIM($5), $6::int, $7::int, $8::int, $9::int, $10::int, $11::int, $12::int, COALESCE($13::boolean, TRUE)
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
      is_active?: boolean;
    }
  ): Promise<Omit<CbUserRow, 'password_hash'> | null> {
    const cleanStates = Array.isArray(input.allowed_states)
      ? input.allowed_states.map(s => String(s).trim()).filter(Boolean)
      : [];
    const res = await this.getPool().query<Omit<CbUserRow, 'password_hash'>>(
      `WITH t AS (SELECT id FROM cb_tenants WHERE tenant_slug = $1 LIMIT 1)
       INSERT INTO cb_users (tenant_id, username, full_name, password_hash, role, allowed_states, is_active)
       SELECT t.id, LOWER(TRIM($2)), TRIM($3), COALESCE($4, ''), $5, $6::text[], COALESCE($7::boolean, TRUE)
       FROM t
       ON CONFLICT (username) DO UPDATE SET
         full_name = COALESCE(NULLIF(TRIM(EXCLUDED.full_name), ''), cb_users.full_name),
         password_hash = CASE WHEN COALESCE($4, '') <> '' THEN $4 ELSE cb_users.password_hash END,
         role = EXCLUDED.role,
         allowed_states = EXCLUDED.allowed_states,
         is_active = EXCLUDED.is_active,
         updated_at = NOW()
       RETURNING id, tenant_id, $1 AS tenant_slug, username, full_name, role, allowed_states, is_active, last_login_at, created_at, updated_at;`,
      [
        tenantSlug,
        input.username,
        input.full_name || input.username,
        input.password_hash || '',
        input.role,
        cleanStates,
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

  public async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}
