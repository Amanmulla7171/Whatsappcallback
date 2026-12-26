-- =============================================================================
-- CB Dispatch Confirmation System — Production Schema & Idempotent Migrations
-- Safe to run on an existing database (uses IF NOT EXISTS / ADD COLUMN IF NOT EXISTS)
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Tenants
CREATE TABLE IF NOT EXISTS cb_tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_slug TEXT UNIQUE NOT NULL,
  tenant_name TEXT NOT NULL DEFAULT 'Default Client',
  support_whatsapp_no TEXT,
  report_email_to TEXT,
  send_report_whatsapp BOOLEAN NOT NULL DEFAULT TRUE,
  send_report_email BOOLEAN NOT NULL DEFAULT FALSE,
  custom_followup_template TEXT,
  exclude_by_hand BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE cb_tenants
  ADD COLUMN IF NOT EXISTS tenant_name TEXT NOT NULL DEFAULT 'Default Client',
  ADD COLUMN IF NOT EXISTS exclude_by_hand BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS support_whatsapp_no TEXT,
  ADD COLUMN IF NOT EXISTS report_email_to TEXT,
  ADD COLUMN IF NOT EXISTS send_report_whatsapp BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS send_report_email BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS custom_followup_template TEXT,
  ADD COLUMN IF NOT EXISTS day3_wait_days INT NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS day5_wait_days INT NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS zero_order_days INT NOT NULL DEFAULT 15,
  ADD COLUMN IF NOT EXISTS department_contacts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS dograh_base_url TEXT,
  ADD COLUMN IF NOT EXISTS dograh_trigger_uuid TEXT,
  ADD COLUMN IF NOT EXISTS dograh_workflow_id INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS dograh_endpoint_mode TEXT NOT NULL DEFAULT 'test',
  ADD COLUMN IF NOT EXISTS auto_call_no_reply BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS auto_call_zero_order BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS auto_call_on_dispatch BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS escalation_call_days INT NOT NULL DEFAULT 7,
  ADD COLUMN IF NOT EXISTS call_start_hour INT NOT NULL DEFAULT 10,
  ADD COLUMN IF NOT EXISTS call_end_hour INT NOT NULL DEFAULT 19,
  ADD COLUMN IF NOT EXISTS max_call_retries INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS max_concurrent_calls INT NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

INSERT INTO cb_tenants (tenant_slug, tenant_name, exclude_by_hand)
VALUES ('default-client', 'Default Client', TRUE)
ON CONFLICT (tenant_slug) DO NOTHING;

-- 2. Master Franchisee / Vendor Directory
CREATE TABLE IF NOT EXISTS cb_franchisee_master (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  rmf_code TEXT NOT NULL,
  enterprise_name TEXT NOT NULL,
  whatsapp_no TEXT,
  is_opted_out BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, rmf_code)
);

ALTER TABLE cb_franchisee_master
  ADD COLUMN IF NOT EXISTS state TEXT,
  ADD COLUMN IF NOT EXISTS city TEXT,
  ADD COLUMN IF NOT EXISTS preferred_language TEXT NOT NULL DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS distributor_name TEXT,
  ADD COLUMN IF NOT EXISTS is_opted_out BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS voice_opted_out BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS last_inbound_wa_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 2b. State-Wise, Language-Wise & Custom Time-Period Callback Rules
CREATE TABLE IF NOT EXISTS cb_state_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  state_name TEXT NOT NULL,
  language_code TEXT NOT NULL DEFAULT 'en',
  day3_template_name TEXT NOT NULL DEFAULT 'cb_delivery_confirm_v1',
  day5_template_name TEXT NOT NULL DEFAULT 'cb_delivery_confirm_v1',
  day3_wait_days INT,
  day5_wait_days INT,
  send_start_hour INT,
  send_end_hour INT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, state_name)
);

ALTER TABLE cb_state_rules
  ADD COLUMN IF NOT EXISTS day3_wait_days INT,
  ADD COLUMN IF NOT EXISTS day5_wait_days INT,
  ADD COLUMN IF NOT EXISTS escalation_call_days INT,
  ADD COLUMN IF NOT EXISTS send_start_hour INT,
  ADD COLUMN IF NOT EXISTS send_end_hour INT,
  ADD COLUMN IF NOT EXISTS call_start_hour INT,
  ADD COLUMN IF NOT EXISTS call_end_hour INT;

-- 3. Excel Uploads Audit Table
CREATE TABLE IF NOT EXISTS cb_uploads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  total_rows INT NOT NULL DEFAULT 0,
  grouped_vendors INT NOT NULL DEFAULT 0,
  skipped_rows INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'COMMITTED',
  warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, file_sha256)
);

-- 4. Consolidated Vendor Follow-Up Batches (1 message per vendor per billing date)
CREATE TABLE IF NOT EXISTS cb_vendor_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  upload_id UUID REFERENCES cb_uploads(id) ON DELETE SET NULL,
  group_key TEXT NOT NULL,
  rmf_code TEXT NOT NULL,
  enterprise_name TEXT NOT NULL,
  whatsapp_no TEXT,
  billing_date DATE NOT NULL,
  dispatch_nos TEXT NOT NULL DEFAULT '',
  invoice_nos TEXT NOT NULL DEFAULT '',
  courier_names TEXT NOT NULL DEFAULT '',
  delivery_mode TEXT NOT NULL DEFAULT 'By Courier',
  product_summary TEXT NOT NULL DEFAULT '',
  item_count INT NOT NULL DEFAULT 0,
  total_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  followup_stage TEXT NOT NULL DEFAULT 'UPLOADED',
  status TEXT NOT NULL DEFAULT 'PENDING',
  send_lock TEXT NOT NULL DEFAULT 'IDLE',
  send_locked_at TIMESTAMPTZ,
  day3_sent_at TIMESTAMPTZ,
  day5_sent_at TIMESTAMPTZ,
  last_wa_message_id TEXT,
  last_reply_text TEXT,
  last_replied_at TIMESTAMPTZ,
  followup1_text TEXT,
  followup2_text TEXT,
  support_notified_at TIMESTAMPTZ,
  support_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, group_key)
);

ALTER TABLE cb_vendor_groups
  ADD COLUMN IF NOT EXISTS state TEXT,
  ADD COLUMN IF NOT EXISTS city TEXT,
  ADD COLUMN IF NOT EXISTS preferred_language TEXT NOT NULL DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS distributor_name TEXT,
  ADD COLUMN IF NOT EXISTS wa_delivery_status TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS wa_delivery_error TEXT,
  ADD COLUMN IF NOT EXISTS wa_status_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS send_lock TEXT NOT NULL DEFAULT 'IDLE',
  ADD COLUMN IF NOT EXISTS send_locked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS day3_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS day5_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_wa_message_id TEXT,
  ADD COLUMN IF NOT EXISTS last_reply_text TEXT,
  ADD COLUMN IF NOT EXISTS last_replied_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_inbound_wa_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS quoted_status_note TEXT,
  ADD COLUMN IF NOT EXISTS followup1_text TEXT,
  ADD COLUMN IF NOT EXISTS followup2_text TEXT,
  ADD COLUMN IF NOT EXISTS support_notified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS support_reason TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_cb_vendor_groups_due
  ON cb_vendor_groups (tenant_id, status, followup_stage, billing_date);

CREATE INDEX IF NOT EXISTS idx_cb_vendor_groups_tenant_date
  ON cb_vendor_groups (tenant_id, billing_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cb_vendor_groups_status_date
  ON cb_vendor_groups (tenant_id, status, billing_date DESC);

CREATE INDEX IF NOT EXISTS idx_cb_vendor_groups_state_city
  ON cb_vendor_groups (tenant_id, state, city, billing_date DESC);

CREATE INDEX IF NOT EXISTS idx_cb_vendor_groups_phone
  ON cb_vendor_groups (tenant_id, (REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\D', '', 'g')));

-- 5. Individual Excel Dispatch Line Items
CREATE TABLE IF NOT EXISTS cb_dispatch_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  group_id UUID NOT NULL REFERENCES cb_vendor_groups(id) ON DELETE CASCADE,
  upload_id UUID REFERENCES cb_uploads(id) ON DELETE SET NULL,
  row_hash TEXT NOT NULL,
  excel_row_no INT,
  sr_no TEXT,
  billing_date DATE NOT NULL,
  invoice_no TEXT,
  product_name TEXT,
  qty NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  dispatch_doc_no TEXT,
  franchisee_location TEXT,
  delivery_mode TEXT,
  courier_name TEXT,
  admin_remark TEXT,
  raw_row_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, row_hash)
);

CREATE INDEX IF NOT EXISTS idx_cb_dispatch_items_group
  ON cb_dispatch_items (group_id);

CREATE INDEX IF NOT EXISTS idx_cb_dispatch_items_tenant_group
  ON cb_dispatch_items (tenant_id, group_id, excel_row_no ASC);

ALTER TABLE cb_dispatch_items
  ADD COLUMN IF NOT EXISTS item_status TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS issue_qty NUMERIC(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS issue_note TEXT;

-- 6. Inbound & Outbound Message Audit Log
CREATE TABLE IF NOT EXISTS cb_message_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  group_id UUID REFERENCES cb_vendor_groups(id) ON DELETE SET NULL,
  direction TEXT NOT NULL,
  wa_message_id TEXT,
  whatsapp_no TEXT,
  stage TEXT,
  message_body TEXT,
  parsed_intent TEXT,
  resolved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE cb_message_logs
  ADD COLUMN IF NOT EXISTS template_name TEXT,
  ADD COLUMN IF NOT EXISTS language_code TEXT,
  ADD COLUMN IF NOT EXISTS delivery_status TEXT,
  ADD COLUMN IF NOT EXISTS delivery_error TEXT,
  ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS parsed_intent TEXT,
  ADD COLUMN IF NOT EXISTS resolved_by TEXT;

CREATE INDEX IF NOT EXISTS idx_cb_message_logs_group
  ON cb_message_logs (group_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cb_message_logs_wamid
  ON cb_message_logs (wa_message_id)
  WHERE wa_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cb_message_logs_tenant_created
  ON cb_message_logs (tenant_id, created_at DESC);

-- 6b. Workflow-Level Error Audit Log (CB-00 Global Error Handler)
CREATE TABLE IF NOT EXISTS cb_workflow_errors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id TEXT,
  workflow_name TEXT,
  execution_id TEXT,
  execution_url TEXT,
  last_node TEXT,
  error_name TEXT,
  error_message TEXT,
  execution_mode TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cb_workflow_errors_created
  ON cb_workflow_errors (created_at DESC);

-- 6c. Module 2: Customer Care Support Tickets & Audit Timeline
-- Clean nullable call_log_id slot stays open for Module 1B Dograh voice integration
CREATE TABLE IF NOT EXISTS cb_support_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  ticket_number TEXT UNIQUE NOT NULL,
  group_id UUID REFERENCES cb_vendor_groups(id) ON DELETE SET NULL,
  call_log_id UUID,
  rmf_code TEXT,
  enterprise_name TEXT NOT NULL DEFAULT 'Unknown Vendor',
  whatsapp_no TEXT,
  state TEXT,
  city TEXT,
  distributor_name TEXT,
  source_channel TEXT NOT NULL DEFAULT 'WHATSAPP_CUSTOM',
  issue_category TEXT NOT NULL DEFAULT 'GENERAL_INQUIRY',
  department TEXT NOT NULL DEFAULT 'SUPPORT',
  priority TEXT NOT NULL DEFAULT 'MEDIUM',
  status TEXT NOT NULL DEFAULT 'OPEN',
  resolution_code TEXT,
  language_code TEXT NOT NULL DEFAULT 'en',
  original_message TEXT,
  ai_summary TEXT,
  suggested_reply TEXT,
  triage_mode TEXT NOT NULL DEFAULT 'RULE_FALLBACK',
  assigned_agent TEXT,
  sla_due_at TIMESTAMPTZ,
  first_response_at TIMESTAMPTZ,
  sla_breached BOOLEAN NOT NULL DEFAULT FALSE,
  department_notified_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cb_support_tickets_tenant_status
  ON cb_support_tickets (tenant_id, status, department, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cb_support_tickets_group
  ON cb_support_tickets (group_id, created_at DESC)
  WHERE group_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cb_support_tickets_sla
  ON cb_support_tickets (tenant_id, sla_breached, sla_due_at)
  WHERE status IN ('OPEN', 'IN_PROGRESS', 'WAITING_VENDOR');

CREATE TABLE IF NOT EXISTS cb_ticket_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES cb_support_tickets(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'SYSTEM',
  body TEXT NOT NULL DEFAULT '',
  llm_model TEXT,
  tokens_used INT NOT NULL DEFAULT 0,
  latency_ms INT NOT NULL DEFAULT 0,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cb_ticket_events_ticket
  ON cb_ticket_events (ticket_id, created_at ASC);

CREATE TABLE IF NOT EXISTS cb_schema_migrations (
  version TEXT PRIMARY KEY,
  description TEXT NOT NULL DEFAULT '',
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6d. Module 1B: Dograh Voice Calling Logs & Last-Call Summary
ALTER TABLE cb_vendor_groups
  ADD COLUMN IF NOT EXISTS last_call_status TEXT,
  ADD COLUMN IF NOT EXISTS last_call_disposition TEXT,
  ADD COLUMN IF NOT EXISTS last_call_summary TEXT,
  ADD COLUMN IF NOT EXISTS last_call_recording_url TEXT,
  ADD COLUMN IF NOT EXISTS last_called_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dispatch_call_status TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS dispatch_called_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dispatch_call_summary TEXT,
  ADD COLUMN IF NOT EXISTS escalation_call_status TEXT NOT NULL DEFAULT 'NONE',
  ADD COLUMN IF NOT EXISTS escalation_called_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escalation_call_retries INT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS cb_call_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  group_id UUID REFERENCES cb_vendor_groups(id) ON DELETE SET NULL,
  rmf_code TEXT,
  enterprise_name TEXT NOT NULL DEFAULT 'Unknown Vendor',
  whatsapp_no TEXT,
  state TEXT,
  city TEXT,
  trigger_reason TEXT NOT NULL DEFAULT 'MANUAL',
  language_code TEXT NOT NULL DEFAULT 'en',
  language_label TEXT NOT NULL DEFAULT 'English',
  provider TEXT NOT NULL DEFAULT 'DOGRAH',
  endpoint_mode TEXT NOT NULL DEFAULT 'test',
  workflow_id INT NOT NULL DEFAULT 1,
  workflow_run_id INT,
  workflow_run_name TEXT,
  session_id TEXT,
  call_topic TEXT,
  call_status TEXT NOT NULL DEFAULT 'QUEUED',
  call_disposition TEXT,
  duration_sec INT NOT NULL DEFAULT 0,
  recording_url TEXT,
  transcript_url TEXT,
  transcript_text TEXT,
  ai_summary TEXT,
  department_routed TEXT,
  cost_info_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw_payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cb_call_logs_tenant_run
  ON cb_call_logs (tenant_id, workflow_run_id)
  WHERE workflow_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cb_call_logs_tenant_created
  ON cb_call_logs (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cb_call_logs_group
  ON cb_call_logs (group_id, created_at DESC)
  WHERE group_id IS NOT NULL;

INSERT INTO cb_schema_migrations (version, description)
VALUES ('v2_chatbot_care_state_timing', 'Per-state wait days/send hours, 24h care window, item exceptions, Customer Care tickets & SLA tracking')
ON CONFLICT (version) DO NOTHING;

INSERT INTO cb_schema_migrations (version, description)
VALUES ('v3_module1b_dograh_calling', 'Dograh voice calling logs, last-call dispatch columns, and Zero-Order calling config')
ON CONFLICT (version) DO NOTHING;

-- 6e. Callback Department RBAC Users & FAQ Knowledge Base
CREATE TABLE IF NOT EXISTS cb_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  username TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL DEFAULT 'Team Member',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'CALLBACK_OPERATOR',
  allowed_states TEXT[] NOT NULL DEFAULT '{}',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cb_users_tenant_role
  ON cb_users (tenant_id, role, is_active);

CREATE TABLE IF NOT EXISTS cb_faqs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'GENERAL',
  language_code TEXT NOT NULL DEFAULT 'en',
  question TEXT NOT NULL,
  keywords TEXT[] NOT NULL DEFAULT '{}',
  answer_text TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  hit_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cb_faqs_tenant_active
  ON cb_faqs (tenant_id, is_active, language_code);

INSERT INTO cb_schema_migrations (version, description)
VALUES ('v4_callback_users_and_lifecycle', 'Department RBAC users, Day 0 dispatch call tracking, Day 7/9 escalation config, and WhatsApp FAQ chatbot')
ON CONFLICT (version) DO NOTHING;

-- 6g. Concurrency Hardening: Inbound WAMID Idempotency, Bot Memory Index & Calling Slot Queue
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_cb_message_logs_inbound_wamid'
  ) THEN
    DELETE FROM cb_message_logs a
    USING cb_message_logs b
    WHERE a.id > b.id
      AND a.direction = 'INBOUND'
      AND b.direction = 'INBOUND'
      AND a.tenant_id = b.tenant_id
      AND a.wa_message_id IS NOT NULL
      AND a.wa_message_id = b.wa_message_id;

    CREATE UNIQUE INDEX idx_cb_message_logs_inbound_wamid
      ON cb_message_logs (tenant_id, wa_message_id)
      WHERE direction = 'INBOUND' AND wa_message_id IS NOT NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_cb_message_logs_phone_history
  ON cb_message_logs (tenant_id, whatsapp_no, created_at DESC)
  WHERE COALESCE(whatsapp_no, '') <> '';

CREATE INDEX IF NOT EXISTS idx_cb_call_logs_slot_queue
  ON cb_call_logs (tenant_id, call_status, created_at ASC)
  WHERE call_status IN ('QUEUED', 'INITIATED');

INSERT INTO cb_schema_migrations (version, description)
VALUES ('v5_concurrency_bot_and_call_queue', 'Inbound WAMID unique dedup index, bot phone history index, and slot-paced calling queue')
ON CONFLICT (version) DO NOTHING;

-- 6f. Dedicated State-Aware NO_REPLY Escalation Transition (decoupled from CB-04 reporting)
DROP FUNCTION IF EXISTS cb_process_no_reply_escalations(TEXT);

CREATE OR REPLACE FUNCTION cb_process_no_reply_escalations(p_tenant_slug TEXT DEFAULT 'default-client')
RETURNS TABLE (
  escalated_count INT,
  escalated_group_ids UUID[]
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant_id UUID;
  v_default_esc_days INT := 7;
  v_today DATE := (NOW() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  SELECT t.id, GREATEST(1, COALESCE(t.escalation_call_days, 7))
  INTO v_tenant_id, v_default_esc_days
  FROM cb_tenants t
  WHERE t.tenant_slug = p_tenant_slug
  LIMIT 1;

  IF v_tenant_id IS NULL THEN
    RETURN QUERY SELECT 0, ARRAY[]::UUID[];
    RETURN;
  END IF;

  RETURN QUERY
  WITH fallback_rule AS (
    SELECT sr.escalation_call_days
    FROM cb_state_rules sr
    WHERE sr.tenant_id = v_tenant_id
      AND sr.is_active = TRUE
      AND LOWER(TRIM(sr.state_name)) IN ('other', 'other states', 'default', '*')
    ORDER BY CASE LOWER(TRIM(sr.state_name)) WHEN 'other' THEN 1 WHEN 'other states' THEN 2 WHEN 'default' THEN 3 ELSE 4 END
    LIMIT 1
  ),
  due_ids AS (
    SELECT g.id,
           GREATEST(1, COALESCE(sr.escalation_call_days, fr.escalation_call_days, v_default_esc_days)) AS esc_days
    FROM cb_vendor_groups g
    LEFT JOIN cb_state_rules sr
      ON sr.tenant_id = g.tenant_id
      AND sr.is_active = TRUE
      AND LOWER(TRIM(sr.state_name)) = LOWER(TRIM(COALESCE(g.state, '')))
    LEFT JOIN fallback_rule fr ON TRUE
    WHERE g.tenant_id = v_tenant_id
      AND g.status = 'PENDING'
      AND g.followup_stage = 'DAY_5_SENT'
      AND (g.day5_sent_at IS NULL OR g.day5_sent_at < NOW() - INTERVAL '24 hours')
      AND g.billing_date <= v_today - GREATEST(1, COALESCE(sr.escalation_call_days, fr.escalation_call_days, v_default_esc_days))
  ),
  upd AS (
    UPDATE cb_vendor_groups g
    SET
      status = 'NO_REPLY',
      support_notified_at = COALESCE(g.support_notified_at, NOW()),
      support_reason = COALESCE(NULLIF(g.support_reason, ''), 'NO_REPLY_AFTER_DAY_' || d.esc_days::text),
      followup2_text = COALESCE(g.followup2_text, 'No Reply After Day +' || d.esc_days::text || ' (Escalated)'),
      updated_at = NOW()
    FROM due_ids d
    WHERE g.id = d.id
    RETURNING g.id
  )
  SELECT COUNT(*)::int, COALESCE(ARRAY_AGG(id), ARRAY[]::UUID[]) FROM upd;
END;
$$;

-- 7. Atomic Claim Function for CB-02 (honors per-state wait days, send hours & 'other' fallback)
DROP FUNCTION IF EXISTS cb_claim_due_followups(TEXT, UUID, INT);

CREATE OR REPLACE FUNCTION cb_claim_due_followups(
  p_tenant_slug TEXT,
  p_force_group_id UUID DEFAULT NULL,
  p_batch_limit INT DEFAULT 50
)
RETURNS TABLE (
  group_id UUID,
  tenant_id UUID,
  rmf_code TEXT,
  enterprise_name TEXT,
  whatsapp_no TEXT,
  billing_date TEXT,
  dispatch_nos TEXT,
  invoice_nos TEXT,
  courier_names TEXT,
  product_summary TEXT,
  item_count INT,
  total_amount NUMERIC,
  target_stage TEXT,
  state TEXT,
  city TEXT,
  language_code TEXT,
  template_name TEXT,
  effective_day3_wait INT,
  effective_day5_wait INT
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant_id UUID;
  v_default_day3 INT := 3;
  v_default_day5 INT := 5;
  v_now_ist TIMESTAMP := (NOW() AT TIME ZONE 'Asia/Kolkata');
  v_today DATE := (NOW() AT TIME ZONE 'Asia/Kolkata')::date;
  v_ist_hour INT := EXTRACT(HOUR FROM (NOW() AT TIME ZONE 'Asia/Kolkata'))::int;
BEGIN
  SELECT t.id, COALESCE(t.day3_wait_days, 3), COALESCE(t.day5_wait_days, 5)
  INTO v_tenant_id, v_default_day3, v_default_day5
  FROM cb_tenants t
  WHERE t.tenant_slug = p_tenant_slug
  LIMIT 1;

  IF v_tenant_id IS NULL THEN
    RETURN;
  END IF;

  -- Recover locks stuck for > 30 minutes
  UPDATE cb_vendor_groups g
  SET send_lock = 'IDLE', send_locked_at = NULL, updated_at = NOW()
  WHERE g.tenant_id = v_tenant_id
    AND g.send_lock = 'SENDING'
    AND (g.send_locked_at IS NULL OR g.send_locked_at < NOW() - INTERVAL '30 minutes');

  RETURN QUERY
  WITH fallback_rule AS (
    SELECT sr.language_code, sr.day3_template_name, sr.day5_template_name,
           sr.day3_wait_days, sr.day5_wait_days, sr.send_start_hour, sr.send_end_hour
    FROM cb_state_rules sr
    WHERE sr.tenant_id = v_tenant_id
      AND sr.is_active = TRUE
      AND LOWER(TRIM(sr.state_name)) IN ('other', 'other states', 'default', '*')
    ORDER BY CASE LOWER(TRIM(sr.state_name)) WHEN 'other' THEN 1 WHEN 'other states' THEN 2 WHEN 'default' THEN 3 ELSE 4 END
    LIMIT 1
  ),
  candidates AS (
    SELECT
      g.id,
      CASE
        WHEN g.followup_stage = 'DAY_3_SENT' THEN 'DAY_5'
        WHEN p_force_group_id IS NOT NULL AND g.followup_stage = 'DAY_5_SENT' THEN 'DAY_5'
        ELSE 'DAY_3'
      END AS computed_stage
    FROM cb_vendor_groups g
    LEFT JOIN cb_franchisee_master fm
      ON fm.tenant_id = g.tenant_id AND fm.rmf_code = g.rmf_code
    LEFT JOIN cb_state_rules sr
      ON sr.tenant_id = g.tenant_id
      AND sr.is_active = TRUE
      AND LOWER(TRIM(sr.state_name)) = LOWER(TRIM(COALESCE(g.state, '')))
    LEFT JOIN fallback_rule fr ON TRUE
    WHERE g.tenant_id = v_tenant_id
      AND g.send_lock = 'IDLE'
      AND COALESCE(fm.is_opted_out, FALSE) = FALSE
      AND LENGTH(REGEXP_REPLACE(COALESCE(g.whatsapp_no, ''), '\D', '', 'g')) >= 10
      AND (
        (
          p_force_group_id IS NOT NULL
          AND g.id = p_force_group_id
          AND g.status IN ('PENDING', 'NO', 'PARTIAL_ISSUE')
        )
        OR (
          p_force_group_id IS NULL
          AND v_ist_hour >= COALESCE(sr.send_start_hour, fr.send_start_hour, 0)
          AND v_ist_hour < COALESCE(sr.send_end_hour, fr.send_end_hour, 24)
          AND (
            (
              g.followup_stage = 'UPLOADED'
              AND g.status = 'PENDING'
              AND g.billing_date <= v_today - GREATEST(0, COALESCE(sr.day3_wait_days, fr.day3_wait_days, v_default_day3))
            )
            OR
            (
              g.followup_stage = 'DAY_3_SENT'
              AND g.status IN ('PENDING', 'NO')
              AND g.billing_date <= v_today - GREATEST(1, COALESCE(sr.day5_wait_days, fr.day5_wait_days, v_default_day5))
              AND (g.day3_sent_at IS NULL OR g.day3_sent_at < NOW() - INTERVAL '36 hours')
            )
          )
        )
      )
    ORDER BY g.billing_date ASC, g.created_at ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_batch_limit, 50), 200))
    FOR UPDATE OF g SKIP LOCKED
  ),
  claimed AS (
    UPDATE cb_vendor_groups g
    SET
      send_lock = 'SENDING',
      send_locked_at = NOW(),
      updated_at = NOW()
    FROM candidates c
    WHERE g.id = c.id
    RETURNING
      g.id,
      g.tenant_id,
      g.rmf_code,
      g.enterprise_name,
      g.whatsapp_no,
      TO_CHAR(g.billing_date, 'DD-MM-YYYY') AS billing_date,
      g.dispatch_nos,
      g.invoice_nos,
      g.courier_names,
      g.product_summary,
      g.item_count,
      g.total_amount,
      c.computed_stage,
      g.state,
      g.city,
      g.preferred_language
  )
  SELECT
    cl.id,
    cl.tenant_id,
    cl.rmf_code,
    cl.enterprise_name,
    cl.whatsapp_no,
    cl.billing_date,
    cl.dispatch_nos,
    cl.invoice_nos,
    cl.courier_names,
    cl.product_summary,
    cl.item_count,
    cl.total_amount,
    cl.computed_stage,
    COALESCE(NULLIF(TRIM(cl.state), ''), '') AS state,
    COALESCE(NULLIF(TRIM(cl.city), ''), '') AS city,
    COALESCE(NULLIF(TRIM(sr.language_code), ''), NULLIF(TRIM(fr.language_code), ''), NULLIF(TRIM(cl.preferred_language), ''), 'en') AS language_code,
    CASE
      WHEN cl.computed_stage = 'DAY_5' THEN COALESCE(NULLIF(TRIM(sr.day5_template_name), ''), NULLIF(TRIM(fr.day5_template_name), ''), 'cb_delivery_confirm_v1')
      ELSE COALESCE(NULLIF(TRIM(sr.day3_template_name), ''), NULLIF(TRIM(fr.day3_template_name), ''), 'cb_delivery_confirm_v1')
    END AS template_name,
    GREATEST(0, COALESCE(sr.day3_wait_days, fr.day3_wait_days, v_default_day3)) AS effective_day3_wait,
    GREATEST(1, COALESCE(sr.day5_wait_days, fr.day5_wait_days, v_default_day5)) AS effective_day5_wait
  FROM claimed cl
  LEFT JOIN cb_state_rules sr
    ON sr.tenant_id = cl.tenant_id
    AND sr.is_active = TRUE
    AND LOWER(TRIM(sr.state_name)) = LOWER(TRIM(COALESCE(cl.state, '')))
  LEFT JOIN fallback_rule fr ON TRUE;
END;
$$;

-- 6h. LangGraph Resilience, Dedicated Customer Care Department (/care) & Industry Reporting
ALTER TABLE cb_users
  ADD COLUMN IF NOT EXISTS assigned_department TEXT NOT NULL DEFAULT 'ALL';

ALTER TABLE cb_support_tickets
  ADD COLUMN IF NOT EXISTS csat_score INT,
  ADD COLUMN IF NOT EXISTS csat_feedback TEXT,
  ADD COLUMN IF NOT EXISTS csat_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS csat_responded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reopened_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS human_takeover_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS viewing_by TEXT,
  ADD COLUMN IF NOT EXISTS viewing_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS clarification_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_bot_state_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_cb_support_tickets_phone_open
  ON cb_support_tickets (tenant_id, (REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\D', '', 'g')), created_at DESC)
  WHERE status IN ('OPEN', 'IN_PROGRESS', 'WAITING_VENDOR');

ALTER TABLE cb_message_logs
  ADD COLUMN IF NOT EXISTS bot_intent TEXT,
  ADD COLUMN IF NOT EXISTS bot_confidence NUMERIC(4, 3),
  ADD COLUMN IF NOT EXISTS faq_id UUID,
  ADD COLUMN IF NOT EXISTS helpful_vote TEXT;

CREATE INDEX IF NOT EXISTS idx_cb_message_logs_bot_analytics
  ON cb_message_logs (tenant_id, resolved_by, created_at DESC)
  WHERE resolved_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS cb_care_macros (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  department TEXT NOT NULL DEFAULT 'ALL',
  language_code TEXT NOT NULL DEFAULT 'en',
  body_text TEXT NOT NULL,
  resolution_code TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  usage_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, title)
);

CREATE INDEX IF NOT EXISTS idx_cb_care_macros_tenant_active
  ON cb_care_macros (tenant_id, is_active, department);

INSERT INTO cb_care_macros (tenant_id, title, department, language_code, body_text, resolution_code)
SELECT t.id, m.title, m.department, m.language_code, m.body_text, m.resolution_code
FROM cb_tenants t
CROSS JOIN (
  VALUES
    ('Courier Tracking Shared', 'LOGISTICS', 'en', 'We have escalated your shipment with our courier partner and shared live tracking priority. Delivery is expected within 24-48 hours.', 'COURIER_FOLLOWUP'),
    ('Shortage / Replacement Initiated', 'WAREHOUSE', 'en', 'Your shortage/damage claim has been verified by our Warehouse team. Replacement stock will ship in the next dispatch cycle.', 'REPLACEMENT_SENT'),
    ('Credit Note Under Accounts Review', 'ACCOUNTS', 'en', 'Your billing/rate adjustment request has been forwarded to Accounts. Credit Note confirmation will be updated shortly.', 'CREDIT_NOTE_ISSUED'),
    ('Confirmed Material Delivered', 'SUPPORT', 'en', 'Thank you for confirming delivery! We have marked this dispatch as Arrived and closed your support ticket.', 'DELIVERED_CONFIRMED')
) AS m(title, department, language_code, body_text, resolution_code)
ON CONFLICT (tenant_id, title) DO NOTHING;

INSERT INTO cb_schema_migrations (version, description)
VALUES ('v6_langgraph_care_dept_and_reports', 'Resilient LangGraph triage, Care Manager/macros/CSAT/human-takeover fields, and FAQ/report analytics columns')
ON CONFLICT (version) DO NOTHING;

-- 6i. Module 3: Payment Section (Excel Payment Status -> PAID WhatsApp Inform / UNPAID Dograh Calling -> Report)
ALTER TABLE cb_tenants
  ADD COLUMN IF NOT EXISTS auto_wa_on_paid BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS auto_call_on_unpaid BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS payment_paid_template_name TEXT NOT NULL DEFAULT 'cb_payment_paid_v1',
  ADD COLUMN IF NOT EXISTS payment_paid_message_template TEXT;

CREATE TABLE IF NOT EXISTS cb_payment_uploads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  total_rows INT NOT NULL DEFAULT 0,
  paid_count INT NOT NULL DEFAULT 0,
  unpaid_count INT NOT NULL DEFAULT 0,
  skipped_rows INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, file_sha256)
);

CREATE TABLE IF NOT EXISTS cb_payment_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES cb_tenants(id) ON DELETE CASCADE,
  upload_id UUID REFERENCES cb_payment_uploads(id) ON DELETE SET NULL,
  row_hash TEXT NOT NULL,
  rmf_code TEXT,
  enterprise_name TEXT NOT NULL,
  whatsapp_no TEXT,
  state TEXT,
  city TEXT,
  invoice_no TEXT NOT NULL,
  billing_date DATE,
  due_date DATE,
  total_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  paid_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  balance_due NUMERIC(14, 2) NOT NULL DEFAULT 0,
  excel_payment_status TEXT NOT NULL DEFAULT 'UNPAID',
  current_status TEXT NOT NULL DEFAULT 'UNPAID',
  wa_paid_notify_status TEXT NOT NULL DEFAULT 'NONE',
  wa_paid_message_id TEXT,
  wa_paid_notified_at TIMESTAMPTZ,
  call_status TEXT NOT NULL DEFAULT 'NONE',
  call_log_id UUID,
  call_outcome TEXT,
  call_retries INT NOT NULL DEFAULT 0,
  last_called_at TIMESTAMPTZ,
  collected_utr TEXT,
  promise_to_pay_date DATE,
  vendor_remark TEXT,
  care_ticket_id UUID,
  raw_row_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, row_hash)
);

CREATE INDEX IF NOT EXISTS idx_cb_payment_invoices_status
  ON cb_payment_invoices (tenant_id, current_status, billing_date DESC);

CREATE INDEX IF NOT EXISTS idx_cb_payment_invoices_state_city
  ON cb_payment_invoices (tenant_id, state, city);

CREATE INDEX IF NOT EXISTS idx_cb_payment_invoices_phone
  ON cb_payment_invoices (tenant_id, (REGEXP_REPLACE(COALESCE(whatsapp_no, ''), '\D', '', 'g')));

ALTER TABLE cb_call_logs
  ADD COLUMN IF NOT EXISTS payment_invoice_id UUID REFERENCES cb_payment_invoices(id) ON DELETE SET NULL;

INSERT INTO cb_schema_migrations (version, description)
VALUES ('v7_module3_payments', 'Excel-driven Payment Status routing: PAID WhatsApp confirmation, UNPAID Dograh Calling Agent & Payment MIS report')
ON CONFLICT (version) DO NOTHING;

-- 6j. Default Starter FAQs for out-of-the-box WhatsApp FAQ Chatbot
INSERT INTO cb_faqs (tenant_id, category, language_code, question, keywords, answer_text, is_active)
SELECT t.id, f.category, f.language_code, f.question, f.keywords, f.answer_text, TRUE
FROM cb_tenants t
CROSS JOIN (
  VALUES
    (
      'RETURNS',
      'en',
      'What is your damaged or shortage goods policy?',
      ARRAY['policy', 'damaged', 'damage', 'broken', 'short', 'shortage', 'missing', 'replacement', 'claim'],
      'Please share clear photos of the damaged box/seal + invoice copy within 48 hours of delivery. Our Warehouse team verifies and dispatches free replacement stock in the next cycle.'
    ),
    (
      'BILLING',
      'en',
      'How do I get my GST invoice or credit note copy?',
      ARRAY['gst', 'invoice', 'bill', 'credit note', 'billing', 'ledger', 'copy', 'pdf'],
      'Reply with your Invoice Number or RMF Code and our Accounts team will share your GST invoice PDF or credit note update.'
    ),
    (
      'DELIVERY',
      'en',
      'When will my dispatched order arrive?',
      ARRAY['delivery', 'timeline', 'arrive', 'transit', 'days', 'late', 'tracking', 'courier'],
      'Standard courier transit takes 2-5 working days depending on your state. Send "status" anytime to view your live dispatch docket and courier.'
    ),
    (
      'GENERAL',
      'hi',
      'माझा माल खराब किंवा कमी आला आहे / GST बिल कसे मिळेल?',
      ARRAY['kaise', 'kaha', 'milega', 'bill', 'maal', 'kharaab', 'kam', 'tutla', 'utr'],
      'कृपया फोटो आणि Invoice No शेअर करा. डॅमेज/शॉर्टेज तक्रार २४ तासांत वेअरहाऊस टीमकडे वर्ग केली जाते किंवा "status" लिहून लाईव्ह स्थिती पहा.'
    )
) AS f(category, language_code, question, keywords, answer_text)
WHERE NOT EXISTS (
  SELECT 1 FROM cb_faqs existing WHERE existing.tenant_id = t.id AND existing.question = f.question
);

-- 6k. Product Readiness, White-Label Branding, Media Viewer, & Persistent Background Jobs
ALTER TABLE cb_tenants
  ADD COLUMN IF NOT EXISTS brand_name TEXT NOT NULL DEFAULT 'CB Ops Suite',
  ADD COLUMN IF NOT EXISTS brand_short_code TEXT NOT NULL DEFAULT 'CB',
  ADD COLUMN IF NOT EXISTS support_email TEXT,
  ADD COLUMN IF NOT EXISTS onboarding_completed BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cb_message_logs
  ADD COLUMN IF NOT EXISTS media_id TEXT,
  ADD COLUMN IF NOT EXISTS media_type TEXT,
  ADD COLUMN IF NOT EXISTS media_filename TEXT;

ALTER TABLE cb_support_tickets
  ADD COLUMN IF NOT EXISTS media_urls_json JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS cb_background_jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  progress JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_cb_background_jobs_created
  ON cb_background_jobs (created_at DESC);

INSERT INTO cb_schema_migrations (version, description)
VALUES ('v8_product_readiness_scale', 'White-label tenant branding, WhatsApp media metadata, and Postgres-persisted background jobs')
ON CONFLICT (version) DO NOTHING;

-- 6l. Riyansh UI State-Rule Options (calendar/working day mode, skip holidays, stop on YES)
ALTER TABLE cb_state_rules
  ADD COLUMN IF NOT EXISTS day_type TEXT NOT NULL DEFAULT 'calendar',
  ADD COLUMN IF NOT EXISTS skip_holidays BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS stop_on_yes BOOLEAN NOT NULL DEFAULT TRUE;

INSERT INTO cb_schema_migrations (version, description)
VALUES ('v9_riyansh_ui_adapter', 'State rule calendar/working day mode, skip_holidays, and stop_on_yes options for Riyansh UI')
ON CONFLICT (version) DO NOTHING;

-- 6m. Dashboard Daily Report Digest Feed (Replaces SMTP Email dependency in CB-04)
CREATE TABLE IF NOT EXISTS cb_daily_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES cb_tenants(id) ON DELETE CASCADE,
  tenant_slug TEXT NOT NULL DEFAULT 'default-client',
  report_date DATE NOT NULL DEFAULT (NOW() AT TIME ZONE 'Asia/Kolkata')::date,
  subject TEXT NOT NULL DEFAULT '',
  digest_text TEXT NOT NULL DEFAULT '',
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  wa_sent BOOLEAN NOT NULL DEFAULT FALSE,
  source TEXT NOT NULL DEFAULT 'CB-04',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cb_daily_reports_tenant_created
  ON cb_daily_reports (tenant_slug, created_at DESC);

INSERT INTO cb_schema_migrations (version, description)
VALUES ('v10_daily_report_inbox', 'Persist CB-04 7PM & on-demand daily digests in Postgres for dashboard alert feed (no SMTP needed)')
ON CONFLICT (version) DO NOTHING;
