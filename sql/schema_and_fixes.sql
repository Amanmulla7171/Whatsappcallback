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
  ADD COLUMN IF NOT EXISTS is_opted_out BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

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
  ADD COLUMN IF NOT EXISTS send_lock TEXT NOT NULL DEFAULT 'IDLE',
  ADD COLUMN IF NOT EXISTS send_locked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS day3_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS day5_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_wa_message_id TEXT,
  ADD COLUMN IF NOT EXISTS last_reply_text TEXT,
  ADD COLUMN IF NOT EXISTS last_replied_at TIMESTAMPTZ,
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
  ADD COLUMN IF NOT EXISTS parsed_intent TEXT,
  ADD COLUMN IF NOT EXISTS resolved_by TEXT;

CREATE INDEX IF NOT EXISTS idx_cb_message_logs_group
  ON cb_message_logs (group_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cb_message_logs_tenant_created
  ON cb_message_logs (tenant_id, created_at DESC);

-- 7. Atomic Claim Function for CB-02 (prevents double-sending & recovers stale locks > 30 min)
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
  target_stage TEXT
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant_id UUID;
  v_today DATE := (NOW() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  SELECT t.id INTO v_tenant_id
  FROM cb_tenants t
  WHERE t.tenant_slug = p_tenant_slug
  LIMIT 1;

  IF v_tenant_id IS NULL THEN
    RETURN;
  END IF;

  -- Recover locks stuck for > 30 minutes (safe for large 100+ vendor batches with 4-9s jitter)
  UPDATE cb_vendor_groups g
  SET send_lock = 'IDLE', send_locked_at = NULL, updated_at = NOW()
  WHERE g.tenant_id = v_tenant_id
    AND g.send_lock = 'SENDING'
    AND (g.send_locked_at IS NULL OR g.send_locked_at < NOW() - INTERVAL '30 minutes');

  RETURN QUERY
  WITH candidates AS (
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
    WHERE g.tenant_id = v_tenant_id
      AND g.send_lock = 'IDLE'
      AND COALESCE(fm.is_opted_out, FALSE) = FALSE
      AND COALESCE(NULLIF(TRIM(g.whatsapp_no), ''), '') <> ''
      AND (
        (
          p_force_group_id IS NOT NULL
          AND g.id = p_force_group_id
          AND g.status IN ('PENDING', 'NO')
        )
        OR (
          p_force_group_id IS NULL
          AND (
            -- Day +3: 3+ days after billing_date, still UPLOADED & PENDING
            (
              g.followup_stage = 'UPLOADED'
              AND g.status = 'PENDING'
              AND g.billing_date <= v_today - 3
            )
            OR
            -- Day +5: 5+ days after billing_date AND at least 36h after Day+3 send, still PENDING or NO
            (
              g.followup_stage = 'DAY_3_SENT'
              AND g.status IN ('PENDING', 'NO')
              AND g.billing_date <= v_today - 5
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
      c.computed_stage
  )
  SELECT * FROM claimed;
END;
$$;
