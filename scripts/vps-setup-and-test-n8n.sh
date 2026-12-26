#!/usr/bin/env bash
# ==============================================================================
# CB Dispatch Platform - VPS n8n Credentials, Workflows Import & E2E Smoke Test
# Usage on VPS (inside /opt/cb-whatsapp-gateway):
#   chmod +x scripts/vps-setup-and-test-n8n.sh
#   ./scripts/vps-setup-and-test-n8n.sh                 (safe: keeps all existing data, zero dummy rows)
#   ./scripts/vps-setup-and-test-n8n.sh --with-write-test (optional: also fires synthetic webhook write test)
# ==============================================================================
set -euo pipefail

WITH_WRITE_TEST=0
for arg in "$@"; do
  case "$arg" in
    --with-write-test) WITH_WRITE_TEST=1 ;;
  esac
done

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is not installed or not in PATH." >&2
  exit 1
fi

read_env_var() {
  local key="$1"
  local default_val="$2"
  local line=""
  if [ -f .env ]; then
    line=$(grep -E "^[[:space:]]*${key}=" .env | tail -n 1 | sed -E "s/^[[:space:]]*${key}=//" | tr -d '\r' || true)
    line="${line%\"}"
    line="${line#\"}"
    line="${line%\'}"
    line="${line#\'}"
  fi
  if [ -n "$line" ]; then
    printf '%s' "$line"
  else
    printf '%s' "$default_val"
  fi
}

POSTGRES_USER=$(read_env_var POSTGRES_USER postgres)
POSTGRES_PASSWORD=$(read_env_var POSTGRES_PASSWORD cb_pg_pass_2026)
POSTGRES_DB=$(read_env_var POSTGRES_DB dispatch_callback)
N8N_POSTGRES_DB=$(read_env_var N8N_POSTGRES_DB n8n_engine)
GATEWAY_PORT=$(read_env_var GATEWAY_PORT 13002)
N8N_PORT=$(read_env_var N8N_PORT 15678)
N8N_PUBLIC_URL=$(read_env_var N8N_PUBLIC_URL "")
INTERNAL_SERVICE_SECRET=$(read_env_var INTERNAL_SERVICE_SECRET cb_internal_service_2026)
N8N_WEBHOOK_SECRET=$(read_env_var N8N_WEBHOOK_SECRET "")

N8N_CONTAINER="cb-n8n-engine"
PG_CONTAINER="cb-postgres"
GW_CONTAINER="cb-whatsapp-gateway"

echo "========================================================"
echo "  1. Checking Docker Containers & Schemas"
echo "========================================================"
for cname in "$PG_CONTAINER" "$GW_CONTAINER" "cb-care-engine" "$N8N_CONTAINER"; do
  if ! docker ps --format '{{.Names}}' | grep -qx "$cname"; then
    echo "ERROR: Container $cname is not running. Run ./deploy.sh first." >&2
    exit 1
  fi
done

echo "Applying SQL migrations cleanly (idempotent)..."
docker compose exec -T postgres psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" < ./sql/schema_and_fixes.sql >/dev/null

echo "========================================================"
echo "  2. Building & Importing n8n Postgres Credential"
echo "========================================================"
TMP_CREDS=$(mktemp)
TMP_WFS=$(mktemp)
trap 'rm -f "$TMP_CREDS" "$TMP_WFS"' EXIT

# Generate JSON safely inside Node so passwords with special characters escape properly
docker exec -i \
  -e CB_PG_HOST="postgres" \
  -e CB_PG_DB="$POSTGRES_DB" \
  -e CB_PG_USER="$POSTGRES_USER" \
  -e CB_PG_PASS="$POSTGRES_PASSWORD" \
  "$GW_CONTAINER" node -e '
    const creds = [
      {
        id: "IB6g1iiCDs7UdgL4",
        name: "Postgres account 2",
        type: "postgres",
        data: {
          host: process.env.CB_PG_HOST,
          port: 5432,
          database: process.env.CB_PG_DB,
          user: process.env.CB_PG_USER,
          password: process.env.CB_PG_PASS,
          ssl: "disable",
          ignoreSSLIssues: true
        }
      }
    ];
    process.stdout.write(JSON.stringify(creds, null, 2));
  ' > "$TMP_CREDS"

echo "========================================================"
echo "  3. Preparing CB-00..CB-08 Workflows & Error Linking"
echo "========================================================"
(
  for f in \
    workflows/CB-00-error-handler.json \
    workflows/CB-01-dispatch-upload.json \
    workflows/CB-02-consolidated-followup.json \
    workflows/CB-03-reply-handler.json \
    workflows/CB-04-daily-report.json \
    workflows/CB-05-client-settings.json \
    workflows/CB-06-calling-agent.json \
    workflows/CB-07-payment-upload.json \
    workflows/CB-08-payment-dispatch.json
  do
    cat "$f"
    printf '\n===CB_SPLIT===\n'
  done
) | docker exec -i "$GW_CONTAINER" node -e '
  const fs = require("node:fs");
  const rawList = fs.readFileSync(0, "utf8").split("\n===CB_SPLIT===\n");
  const defaultIds = [
    "cb00GlobalErr001",
    "tCnVyCMyQlBWw7Ym",
    "Z1vu6mh31C9fdxoA",
    "0NmCqbmJVVXI121x",
    "tF3spuxVW6Lb82q6",
    "cb05ClientSettings01",
    "CB06CallingAgent01",
    "cb07PaymentUpload01",
    "cb08PaymentSweep01"
  ];
  const out = rawList.filter(s => s.trim()).map((txt, idx) => {
    const wf = JSON.parse(txt);
    if (!wf.id) wf.id = defaultIds[idx];
    wf.active = true;
    if (wf.id !== "cb00GlobalErr001") {
      wf.settings = wf.settings || {};
      wf.settings.errorWorkflow = "cb00GlobalErr001";
    }
    return wf;
  });
  process.stdout.write(JSON.stringify(out, null, 2));
' > "$TMP_WFS"

echo "========================================================"
echo "  4. Deduplicating, Importing & Publishing in ${N8N_CONTAINER}"
echo "========================================================"
N8N_PG_DB=$(docker exec "$N8N_CONTAINER" printenv DB_POSTGRESDB_DATABASE 2>/dev/null || printf '%s' "$N8N_POSTGRES_DB")
N8N_PG_SCHEMA=$(docker exec "$N8N_CONTAINER" printenv DB_POSTGRESDB_SCHEMA 2>/dev/null || printf 'public')
N8N_PG_USER=$(docker exec "$N8N_CONTAINER" printenv DB_POSTGRESDB_USER 2>/dev/null || printf '%s' "$POSTGRES_USER")
N8N_PG_PASS=$(docker exec "$N8N_CONTAINER" printenv DB_POSTGRESDB_PASSWORD 2>/dev/null || printf '%s' "$POSTGRES_PASSWORD")

EXISTING_WFS=$(docker exec -u node "$N8N_CONTAINER" n8n list:workflow 2>/dev/null || true)

DUP_IDS=$(printf '%s\n' "$EXISTING_WFS" | docker exec -i \
  -e N8N_PG_HOST="postgres" \
  -e N8N_PG_DB="$N8N_PG_DB" \
  -e N8N_PG_SCHEMA="$N8N_PG_SCHEMA" \
  -e N8N_PG_USER="$N8N_PG_USER" \
  -e N8N_PG_PASS="$N8N_PG_PASS" \
  "$GW_CONTAINER" node -e '
  const fs = require("node:fs");
  const { Client } = require("pg");

  const canonical = new Set([
    "cb00GlobalErr001",
    "tCnVyCMyQlBWw7Ym",
    "Z1vu6mh31C9fdxoA",
    "0NmCqbmJVVXI121x",
    "tF3spuxVW6Lb82q6",
    "cb05ClientSettings01",
    "CB06CallingAgent01",
    "cb07PaymentUpload01",
    "cb08PaymentSweep01"
  ]);
  const cbPaths = [
    "cb-dispatch-upload",
    "cb-trigger-followup",
    "cb-whatsapp-reply",
    "cb-whatsapp-status",
    "cb-daily-report",
    "cb-client-settings",
    "cb-calling-trigger",
    "cb-calling-result",
    "cb-payment-upload",
    "cb-payment-dispatch"
  ];
  const isCbPath = (p) => {
    const clean = String(p || "").trim().replace(/^\/+/, "");
    return cbPaths.some(cp => clean === cp || clean.endsWith("/" + cp));
  };

  async function main() {
    const dups = new Set();
    const lines = fs.readFileSync(0, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const idx = line.indexOf("|");
      if (idx <= 0) continue;
      const id = line.slice(0, idx).trim();
      const name = line.slice(idx + 1).trim();
      if (/^CB-0[0-8]:/i.test(name) && !canonical.has(id) && /^[A-Za-z0-9_-]+$/.test(id)) {
        dups.add(id);
      }
    }

    const client = new Client({
      host: process.env.N8N_PG_HOST || "postgres",
      port: 5432,
      database: process.env.N8N_PG_DB || "n8n_engine",
      user: process.env.N8N_PG_USER || "postgres",
      password: process.env.N8N_PG_PASS || ""
    });

    try {
      await client.connect();
      const schema = (process.env.N8N_PG_SCHEMA || "public").replace(/[^a-zA-Z0-9_]/g, "") || "public";
      await client.query(`SET search_path TO "${schema}", public`);

      const wfRows = await client.query(`SELECT id, name, active FROM workflow_entity`);
      for (const r of wfRows.rows) {
        if (/^CB-0[0-8]:/i.test(String(r.name || "")) && !canonical.has(r.id)) {
          dups.add(r.id);
        }
      }

      const whRows = await client.query(`SELECT "workflowId", "webhookPath", method FROM webhook_entity`);
      for (const r of whRows.rows) {
        if (isCbPath(r.webhookPath)) {
          if (r.workflowId && !canonical.has(r.workflowId)) {
            dups.add(r.workflowId);
          }
          console.error(`  Found webhook_entity row: workflowId=${r.workflowId} method=${r.method} path=${r.webhookPath}`);
        }
      }

      // Remove all existing CB webhook registrations (stale canonical + non-canonical duplicates)
      // before re-importing and re-publishing canonical workflows cleanly.
      const toDelete = whRows.rows.filter(r => isCbPath(r.webhookPath));
      for (const r of toDelete) {
        await client.query(
          `DELETE FROM webhook_entity WHERE "webhookPath" = $1 AND method = $2`,
          [r.webhookPath, r.method]
        );
      }
      if (toDelete.length) {
        console.error(`  Cleared ${toDelete.length} existing CB webhook_entity row(s) prior to publish.`);
      }

      const colRes = await client.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
        [schema, "workflow_entity"]
      );
      const cols = new Set(colRes.rows.map(r => r.column_name));
      for (const dupId of dups) {
        await client.query(`UPDATE workflow_entity SET active = false WHERE id = $1`, [dupId]);
        if (cols.has("activeVersionId")) {
          await client.query(`UPDATE workflow_entity SET "activeVersionId" = NULL WHERE id = $1`, [dupId]);
        }
        if (cols.has("isArchived")) {
          await client.query(`UPDATE workflow_entity SET "isArchived" = true WHERE id = $1`, [dupId]);
        }
      }
    } catch (err) {
      console.error("WARNING: Could not inspect/clean n8n Postgres DB directly:", err.message);
    } finally {
      await client.end().catch(() => {});
    }

    process.stdout.write([...dups].join("\n"));
  }
  main();
')

if [ -n "$DUP_IDS" ]; then
  echo "Deactivating non-canonical CB workflow IDs via n8n CLI..."
  while IFS= read -r dup_id; do
    [ -z "$dup_id" ] && continue
    echo "  Unpublishing duplicate workflow ID: $dup_id"
    docker exec -u node "$N8N_CONTAINER" n8n unpublish:workflow --id="$dup_id" >/dev/null 2>&1 || \
      docker exec -u node "$N8N_CONTAINER" n8n update:workflow --id="$dup_id" --active=false >/dev/null 2>&1 || true
  done <<< "$DUP_IDS"
fi

docker cp "$TMP_CREDS" "${N8N_CONTAINER}:/tmp/cb_creds.json"
docker cp "$TMP_WFS" "${N8N_CONTAINER}:/tmp/cb_wfs.json"
docker exec -u root "$N8N_CONTAINER" chown node:node /tmp/cb_creds.json /tmp/cb_wfs.json

docker exec -u node "$N8N_CONTAINER" n8n import:credentials --input=/tmp/cb_creds.json
docker exec -u node "$N8N_CONTAINER" n8n import:workflow --input=/tmp/cb_wfs.json
docker exec -u root "$N8N_CONTAINER" rm -f /tmp/cb_creds.json /tmp/cb_wfs.json

# Clear any CB webhook_entity rows once more right before publishing (in case unpublish/import left any)
docker exec -i \
  -e N8N_PG_HOST="postgres" \
  -e N8N_PG_DB="$N8N_PG_DB" \
  -e N8N_PG_SCHEMA="$N8N_PG_SCHEMA" \
  -e N8N_PG_USER="$N8N_PG_USER" \
  -e N8N_PG_PASS="$N8N_PG_PASS" \
  "$GW_CONTAINER" node -e '
  const { Client } = require("pg");
  const cbPaths = [
    "cb-dispatch-upload","cb-trigger-followup","cb-whatsapp-reply","cb-whatsapp-status",
    "cb-daily-report","cb-client-settings","cb-calling-trigger","cb-calling-result",
    "cb-payment-upload","cb-payment-dispatch"
  ];
  const isCbPath = (p) => {
    const clean = String(p || "").trim().replace(/^\/+/, "");
    return cbPaths.some(cp => clean === cp || clean.endsWith("/" + cp));
  };
  (async () => {
    const client = new Client({
      host: process.env.N8N_PG_HOST || "postgres",
      port: 5432,
      database: process.env.N8N_PG_DB || "n8n_engine",
      user: process.env.N8N_PG_USER || "postgres",
      password: process.env.N8N_PG_PASS || ""
    });
    try {
      await client.connect();
      const schema = (process.env.N8N_PG_SCHEMA || "public").replace(/[^a-zA-Z0-9_]/g, "") || "public";
      await client.query(`SET search_path TO "${schema}", public`);
      const whRows = await client.query(`SELECT "webhookPath", method FROM webhook_entity`);
      for (const r of whRows.rows) {
        if (isCbPath(r.webhookPath)) {
          await client.query(`DELETE FROM webhook_entity WHERE "webhookPath" = $1 AND method = $2`, [r.webhookPath, r.method]);
        }
      }
    } catch (e) {
      console.error("WARNING: Pre-publish webhook cleanup skipped:", e.message);
    } finally {
      await client.end().catch(() => {});
    }
  })();
'

WF_IDS=(
  "cb00GlobalErr001"
  "tCnVyCMyQlBWw7Ym"
  "Z1vu6mh31C9fdxoA"
  "0NmCqbmJVVXI121x"
  "tF3spuxVW6Lb82q6"
  "cb05ClientSettings01"
  "CB06CallingAgent01"
  "cb07PaymentUpload01"
  "cb08PaymentSweep01"
)
for wfid in "${WF_IDS[@]}"; do
  echo "Publishing workflow $wfid..."
  if ! docker exec -u node "$N8N_CONTAINER" n8n publish:workflow --id="$wfid"; then
    echo "Fallback activating workflow $wfid..."
    if ! docker exec -u node "$N8N_CONTAINER" n8n update:workflow --id="$wfid" --active=true; then
      echo "ERROR: Could not activate $wfid. Current webhook_entity rows in ${N8N_PG_DB}:"
      docker exec -i \
        -e N8N_PG_HOST="postgres" \
        -e N8N_PG_DB="$N8N_PG_DB" \
        -e N8N_PG_SCHEMA="$N8N_PG_SCHEMA" \
        -e N8N_PG_USER="$N8N_PG_USER" \
        -e N8N_PG_PASS="$N8N_PG_PASS" \
        "$GW_CONTAINER" node -e '
        const { Client } = require("pg");
        (async () => {
          const client = new Client({
            host: process.env.N8N_PG_HOST || "postgres",
            port: 5432,
            database: process.env.N8N_PG_DB || "n8n_engine",
            user: process.env.N8N_PG_USER || "postgres",
            password: process.env.N8N_PG_PASS || ""
          });
          await client.connect();
          const schema = (process.env.N8N_PG_SCHEMA || "public").replace(/[^a-zA-Z0-9_]/g, "") || "public";
          await client.query(`SET search_path TO "${schema}", public`);
          const res = await client.query(`SELECT "workflowId", "webhookPath", method FROM webhook_entity`);
          console.log(res.rows);
          await client.end();
        })().catch(e => console.error(e.message));
      '
      exit 1
    fi
  fi
done

echo "Restarting ${N8N_CONTAINER} so production webhooks register cleanly..."
docker compose restart n8n >/dev/null

READY=0
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${N8N_PORT}/healthz" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 2
done
if [ "$READY" -ne 1 ]; then
  echo "ERROR: n8n failed /healthz check on port ${N8N_PORT}." >&2
  exit 1
fi

WH_READY=0
echo "Waiting for n8n production webhooks to finish mounting..."
for i in $(seq 1 30); do
  PROBE=$(curl -sS "http://127.0.0.1:${N8N_PORT}/webhook/cb-daily-report" || true)
  if echo "$PROBE" | grep -qi "not registered for GET"; then
    WH_READY=1
    break
  fi
  sleep 2
done
if [ "$WH_READY" -ne 1 ]; then
  echo "WARNING: n8n production webhooks still warming up after 60s (last probe: $PROBE)" >&2
fi

echo "========================================================"
echo "  5. Running Non-Destructive Verification Checks"
echo "========================================================"
PASS=0
FAIL=0

assert_ok() {
  local name="$1"
  local cond="$2"
  if [ "$cond" -eq 1 ]; then
    echo "[PASS] $name"
    PASS=$((PASS + 1))
  else
    echo "[FAIL] $name"
    FAIL=$((FAIL + 1))
  fi
}

# Test 1: Gateway & Care Engine Health (read-only)
GW_STATUS=$(curl -sS "http://127.0.0.1:${GATEWAY_PORT}/api/status" || true)
if echo "$GW_STATUS" | grep -q '"ok":true'; then assert_ok "Gateway /api/status ready (read-only)" 1; else assert_ok "Gateway /api/status ready ($GW_STATUS)" 0; fi

CARE_HEALTH=$(docker exec -e SEC="$INTERNAL_SERVICE_SECRET" "$GW_CONTAINER" node -e '
  fetch("http://care-engine:8000/health", { headers: { "X-Internal-Token": process.env.SEC || "" } })
    .then(r => r.text()).then(t => console.log(t)).catch(e => { console.error(e); process.exit(1); });
' || true)
if echo "$CARE_HEALTH" | grep -q '"databaseConnected":true'; then assert_ok "Care Engine + Postgres health check (read-only)" 1; else assert_ok "Care Engine + Postgres health check ($CARE_HEALTH)" 0; fi

# Test 2: CB-05 Webhook GET + Postgres account 2 Credential Test (pure SELECT, adds zero rows)
CB05_RES=$(curl -sS -X POST "http://127.0.0.1:${N8N_PORT}/webhook/cb-client-settings" \
  -H "Content-Type: application/json" \
  -d '{"action":"get","tenant_slug":"default-client"}' || true)
if echo "$CB05_RES" | grep -q '"ok":true' && echo "$CB05_RES" | grep -q '"tenant_slug":"default-client"'; then
  assert_ok "CB-05 webhook + n8n Postgres credential ('Postgres account 2', read-only)" 1
else
  assert_ok "CB-05 webhook + n8n Postgres credential ($CB05_RES)" 0
fi

# Test 3: CB-04, CB-07 & CB-08 Webhook Registration (non-destructive GET probe)
CB04_PROBE=$(curl -sS "http://127.0.0.1:${N8N_PORT}/webhook/cb-daily-report" || true)
CB07_PROBE=$(curl -sS "http://127.0.0.1:${N8N_PORT}/webhook/cb-payment-upload" || true)
CB08_PROBE=$(curl -sS "http://127.0.0.1:${N8N_PORT}/webhook/cb-payment-dispatch" || true)
if echo "$CB04_PROBE" | grep -qi "not registered for GET" && echo "$CB07_PROBE" | grep -qi "not registered for GET" && echo "$CB08_PROBE" | grep -qi "not registered for GET"; then
  assert_ok "CB-04, CB-07 & CB-08 webhooks active & registered (read-only)" 1
else
  assert_ok "CB-04/CB-07/CB-08 webhook registration (cb04=${CB04_PROBE}, cb07=${CB07_PROBE}, cb08=${CB08_PROBE})" 0
fi

# Test 4: Read-only DB & v5 Concurrency Schema Verification (no dummy rows written)
SCHEMA_RES=$(docker compose exec -T postgres psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -tAc \
  "SELECT (SELECT COUNT(*) FROM pg_indexes WHERE indexname = 'idx_cb_message_logs_inbound_wamid')
        + (SELECT COUNT(*) FROM information_schema.columns WHERE table_name = 'cb_tenants' AND column_name = 'max_concurrent_calls');" | tr -d '[:space:]' || echo "0")
if [ "$SCHEMA_RES" = "2" ]; then
  assert_ok "Postgres v5 concurrency indexes & columns verified (existing data untouched)" 1
else
  assert_ok "Postgres v5 schema check (found=${SCHEMA_RES}/2)" 0
fi

if [ "$WITH_WRITE_TEST" -eq 1 ]; then
  echo "Running opt-in write smoke tests (--with-write-test)..."
  TEST_WAMID="wamid.vps.e2e.$(date +%s)"
  TEST_PHONE="919999990001"
  SEC_HEADER=()
  if [ -n "$N8N_WEBHOOK_SECRET" ]; then
    SEC_HEADER=(-H "X-CB-Secret: ${N8N_WEBHOOK_SECRET}")
  fi

  CB03_1=$(curl -sS -X POST "http://127.0.0.1:${N8N_PORT}/webhook/cb-whatsapp-reply" \
    -H "Content-Type: application/json" ${SEC_HEADER[@]+"${SEC_HEADER[@]}"} \
    -d "{\"fromMe\":false,\"messageId\":\"${TEST_WAMID}\",\"from\":\"${TEST_PHONE}@c.us\",\"text\":\"Hi\",\"tenant_slug\":\"default-client\"}" || true)

  CB03_2=$(curl -sS -X POST "http://127.0.0.1:${N8N_PORT}/webhook/cb-whatsapp-reply" \
    -H "Content-Type: application/json" ${SEC_HEADER[@]+"${SEC_HEADER[@]}"} \
    -d "{\"fromMe\":false,\"messageId\":\"${TEST_WAMID}\",\"from\":\"${TEST_PHONE}@c.us\",\"text\":\"Hi\",\"tenant_slug\":\"default-client\"}" || true)

  LOG_COUNT=$(docker compose exec -T postgres psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -tAc \
    "SELECT COUNT(*) FROM cb_message_logs WHERE wa_message_id = '${TEST_WAMID}' AND direction = 'INBOUND';" | tr -d '[:space:]' || echo "0")

  docker compose exec -T postgres psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -c \
    "DELETE FROM cb_message_logs WHERE whatsapp_no = '${TEST_PHONE}' AND (wa_message_id = '${TEST_WAMID}' OR stage = 'GREETING_BOT');" >/dev/null || true

  if echo "$CB03_1" | grep -q '"ok":true' && echo "$CB03_2" | grep -q '"ok":true' && [ "$LOG_COUNT" = "1" ]; then
    assert_ok "CB-03 reply handler + atomic WAMID dedup (2 identical hooks -> 1 DB row)" 1
  else
    assert_ok "CB-03 reply handler + WAMID dedup (cnt=${LOG_COUNT}, res1=${CB03_1}, res2=${CB03_2})" 0
  fi

  BOT_RES=$(docker exec -e SEC="$INTERNAL_SERVICE_SECRET" "$GW_CONTAINER" node -e '
    fetch("http://care-engine:8000/api/care/chatbot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Internal-Token": process.env.SEC || "" },
      body: JSON.stringify({ tenant_slug: "default-client", whatsapp_no: "919999990001", message_text: "Namaste team", notify_department: false })
    }).then(r => r.text()).then(t => console.log(t)).catch(e => { console.error(e); process.exit(1); });
  ' || true)
  docker compose exec -T postgres psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -c \
    "DELETE FROM cb_message_logs WHERE whatsapp_no = '919999990001' AND stage = 'GREETING_BOT';" >/dev/null || true
  if echo "$BOT_RES" | grep -q '"mode":"GREETING_BOT"' && echo "$BOT_RES" | grep -q '"escalated":false'; then
    assert_ok "Care Engine 3-tier chatbot greeting guard (GREETING_BOT, zero ticket)" 1
  else
    assert_ok "Care Engine greeting guard ($BOT_RES)" 0
  fi
fi

echo ""
echo "========================================================"
echo "  Summary: PASS=${PASS}  FAIL=${FAIL}"
echo "========================================================"
DISPLAY_N8N_URL="${N8N_PUBLIC_URL:-http://<your-vps-ip>:${N8N_PORT}}"
echo "Next:"
echo "  1) Open ${DISPLAY_N8N_URL} -> refresh workflows"
echo "  2) CB-04 Daily Digest snapshots automatically appear on the portal dashboard & via WhatsApp (no SMTP setup needed)."
if [ "$FAIL" -gt 0 ]; then
  exit 1
fi
