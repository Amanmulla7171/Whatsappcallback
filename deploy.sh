#!/usr/bin/env bash
# =================================================================
# CB Dispatch & WhatsApp Automation Platform - 1-Click VPS Deploy
# Compatible with Ubuntu 20.04/22.04/24.04 & Debian 11/12
# =================================================================

set -e

echo "========================================================"
echo "  Deploying CB Dispatch & WhatsApp Platform on VPS"
echo "========================================================"

# 1. Install Docker if missing
if ! command -v docker &> /dev/null; then
    echo "Installing Docker Engine..."
    curl -fsSL https://get.docker.com -o get-docker.sh
    sh get-docker.sh
    rm -f get-docker.sh
    systemctl enable docker
    systemctl start docker
fi

if ! docker compose version &> /dev/null; then
    apt-get update && apt-get install -y docker-compose-plugin
fi

# 2. Initialize .env if absent
if [ ! -f .env ]; then
    echo "Creating .env from .env.example..."
    cp .env.example .env

    PUBLIC_IP=$(curl -s -m 5 https://api.ipify.org || curl -s -m 5 https://ifconfig.me || echo "127.0.0.1")
    if [ "$PUBLIC_IP" != "127.0.0.1" ]; then
        sed -i -E "s|^N8N_PUBLIC_URL=.*|N8N_PUBLIC_URL=http://${PUBLIC_IP}:15678|g" .env
    fi
fi

# Helper: read KEY=VALUE from .env without executing .env as a shell script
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

set_env_if_blank() {
    local key="$1"
    local val="$2"
    [ -z "$val" ] || [ ! -f .env ] && return 0
    local cur
    cur=$(read_env_var "$key" "")
    if [ -n "$cur" ] && [ "$cur" != "localhost" ]; then
        return 0
    fi
    if grep -qE "^[[:space:]]*${key}=" .env; then
        sed -i -E "s|^[[:space:]]*${key}=.*|${key}=${val}|g" .env
    else
        printf '\n%s=%s\n' "$key" "$val" >> .env
    fi
}

POSTGRES_USER=$(read_env_var POSTGRES_USER postgres)
POSTGRES_DB=$(read_env_var POSTGRES_DB dispatch_callback)
PORTAL_DOMAIN=$(read_env_var PORTAL_DOMAIN "")
N8N_DOMAIN=$(read_env_var N8N_DOMAIN "")
N8N_PUBLIC_URL=$(read_env_var N8N_PUBLIC_URL "")
DOGRAH_BASE_URL=$(read_env_var DOGRAH_BASE_URL "")

HAS_ROOT_TRAEFIK=0
if docker network inspect root_default >/dev/null 2>&1; then
    HAS_ROOT_TRAEFIK=1
fi

if [ "$HAS_ROOT_TRAEFIK" -eq 1 ]; then
    PUBLIC_IPV4=""
    if [ -z "${PORTAL_DOMAIN:-}" ] || [ "${PORTAL_DOMAIN}" = "localhost" ] || [ -z "${DOGRAH_BASE_URL:-}" ]; then
        PUBLIC_IPV4=$(curl -s -m 5 https://api.ipify.org || curl -s -m 5 https://ifconfig.me || true)
        if ! printf '%s' "$PUBLIC_IPV4" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
            PUBLIC_IPV4=""
        fi
    fi
    if { [ -z "${PORTAL_DOMAIN:-}" ] || [ "${PORTAL_DOMAIN}" = "localhost" ]; } && [ -n "$PUBLIC_IPV4" ]; then
        IP_DASHED=$(printf '%s' "$PUBLIC_IPV4" | tr '.' '-')
        PORTAL_DOMAIN="cb-wa.${IP_DASHED}.sslip.io"
        set_env_if_blank "PORTAL_DOMAIN" "$PORTAL_DOMAIN"
    fi
    if [ -z "${DOGRAH_BASE_URL:-}" ] && [ -n "$PUBLIC_IPV4" ] && docker ps --format '{{.Names}}' | grep -q '^dograh-api'; then
        IP_DASHED=$(printf '%s' "$PUBLIC_IPV4" | tr '.' '-')
        DOGRAH_BASE_URL="https://${IP_DASHED}.sslip.io"
        set_env_if_blank "DOGRAH_BASE_URL" "$DOGRAH_BASE_URL"
    fi
fi

if [ -n "${PORTAL_DOMAIN:-}" ] && [ "${PORTAL_DOMAIN}" != "localhost" ] && { [ -z "${N8N_DOMAIN:-}" ] || [ "${N8N_DOMAIN}" = "localhost" ]; }; then
    case "$PORTAL_DOMAIN" in
        cb-wa.*) N8N_DOMAIN="cb-n8n.${PORTAL_DOMAIN#cb-wa.}" ;;
        portal.*) N8N_DOMAIN="n8n.${PORTAL_DOMAIN#portal.}" ;;
        *) N8N_DOMAIN="n8n.${PORTAL_DOMAIN}" ;;
    esac
    set_env_if_blank "N8N_DOMAIN" "$N8N_DOMAIN"
fi
export PORTAL_DOMAIN N8N_DOMAIN DOGRAH_BASE_URL
if [ -n "${N8N_DOMAIN:-}" ] && [ "${N8N_DOMAIN}" != "localhost" ] && { [ -z "${N8N_PUBLIC_URL:-}" ] || printf '%s' "$N8N_PUBLIC_URL" | grep -q 'localhost'; }; then
    N8N_PUBLIC_URL="https://${N8N_DOMAIN}"
    set_env_if_blank "N8N_PUBLIC_URL" "$N8N_PUBLIC_URL"
    export N8N_PUBLIC_URL
fi
GATEWAY_PORT=$(read_env_var GATEWAY_PORT 13002)
N8N_PORT=$(read_env_var N8N_PORT 15678)

# 3. Ensure Postgres & n8n_engine database + schema are initialized cleanly
echo "Starting PostgreSQL and applying schemas..."
docker compose up -d postgres
for i in $(seq 1 20); do
    if docker compose exec -T postgres pg_isready -U "${POSTGRES_USER}" >/dev/null 2>&1; then
        break
    fi
    sleep 2
done
docker compose exec -T postgres psql -U "${POSTGRES_USER}" -d postgres < ./sql/00-init-n8n-db.sql
docker compose exec -T postgres psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" < ./sql/schema_and_fixes.sql

# 4. Build & start WhatsApp Gateway + Care Engine + n8n
#    - If Hostinger Traefik network (root_default) exists and domain(s) are configured, attach Traefik HTTPS overlay.
#    - Otherwise, enable standalone Caddy TLS if PORTAL_DOMAIN is set (and not localhost).
echo "Building and starting platform containers..."
HAS_TLS_HOST=0
if [ -n "${PORTAL_DOMAIN:-}" ] && [ "${PORTAL_DOMAIN}" != "localhost" ]; then
    HAS_TLS_HOST=1
fi
if [ -n "${N8N_DOMAIN:-}" ] && [ "${N8N_DOMAIN}" != "localhost" ]; then
    HAS_TLS_HOST=1
fi

if [ "$HAS_TLS_HOST" -eq 1 ] && docker network inspect root_default >/dev/null 2>&1; then
    echo "Detected Traefik network (root_default); attaching docker-compose.traefik.yml..."
    docker compose -f docker-compose.yml -f docker-compose.traefik.yml up -d --build
elif [ -n "${PORTAL_DOMAIN:-}" ] && [ "${PORTAL_DOMAIN}" != "localhost" ]; then
    docker compose --profile tls up -d --build
else
    docker compose up -d --build
fi

echo "Verifying local gateway health..."
GATEWAY_OK=0
for i in $(seq 1 25); do
    if curl -fsS "http://127.0.0.1:${GATEWAY_PORT:-13002}/health/live" >/dev/null 2>&1; then
        echo "Gateway health check passed."
        GATEWAY_OK=1
        break
    fi
    sleep 2
done
if [ "$GATEWAY_OK" -ne 1 ]; then
    echo "ERROR: Gateway failed health check on port ${GATEWAY_PORT:-13002}." >&2
    exit 1
fi

# 5. Ensure helper scripts are executable & install daily DB backup cron if available
[ -f scripts/backup_db.sh ] && chmod +x scripts/backup_db.sh || true
[ -f scripts/vps-setup-and-test-n8n.sh ] && chmod +x scripts/vps-setup-and-test-n8n.sh || true
BACKUP_CRON_STATUS="Skipped (crontab not found)"
if command -v crontab >/dev/null 2>&1 && [ -f scripts/backup_db.sh ]; then
    APP_DIR="$(pwd)"
    EXISTING_CRON=$(crontab -l 2>/dev/null || true)
    if echo "$EXISTING_CRON" | grep -q "scripts/backup_db.sh"; then
        BACKUP_CRON_STATUS="Already scheduled"
    else
        (printf '%s\n' "$EXISTING_CRON"; echo "30 2 * * * ${APP_DIR}/scripts/backup_db.sh >> /var/log/cb_pg_backup.log 2>&1") | grep -v '^$' | crontab - || true
        BACKUP_CRON_STATUS="Installed (02:30 daily -> /opt/cb-backups)"
    fi
fi

SERVER_IP=$(curl -s -m 5 https://api.ipify.org || curl -s -m 5 https://ifconfig.me || echo "<YOUR-SERVER-IP>")

echo ""
echo "========================================================"
echo "  VPS DEPLOYMENT COMPLETE"
echo "========================================================"
echo "1. Password-Protected Dashboard : http://${SERVER_IP}:${GATEWAY_PORT:-13002}"
echo "   Login Password               : (set in .env DASHBOARD_PASSWORD)"
echo ""
echo "2. n8n Workflow Engine          : http://${SERVER_IP}:${N8N_PORT:-15678}"
echo "   Workflows in ./workflows/    : CB-00 .. CB-08"
echo "   Daily Postgres Backup Cron   : ${BACKUP_CRON_STATUS}"
echo ""
echo "3. Customer Care & Dograh Engine: Internal http://care-engine:8000 (proxied via Gateway)"
echo ""
echo "4. Meta WhatsApp Webhook URL    : https://${PORTAL_DOMAIN:-<your-https-domain>}/webhook/whatsapp"
if [ -n "${N8N_DOMAIN:-}" ]; then
echo "   n8n HTTPS / MCP Server URL   : https://${N8N_DOMAIN}/mcp-server/http"
fi
echo "   Postgres Host inside n8n     : postgres  | DB: ${POSTGRES_DB:-dispatch_callback}"
echo "========================================================"
