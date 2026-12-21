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

    PUBLIC_IP=$(curl -s -m 5 https://api.ipify.org || curl -s -m 5 https://ifconfig.me || echo "localhost")
    if [ "$PUBLIC_IP" != "localhost" ]; then
        sed -i "s|N8N_PUBLIC_URL=http://localhost:15678|N8N_PUBLIC_URL=http://${PUBLIC_IP}:15678|g" .env
    fi
fi

# 3. Ensure Postgres & n8n_engine database + schema are initialized cleanly
echo "Starting PostgreSQL and applying schemas..."
docker compose up -d postgres
for i in $(seq 1 20); do
    if docker compose exec -T postgres pg_isready -U postgres >/dev/null 2>&1; then
        break
    fi
    sleep 2
done
set -a
source .env
set +a
docker compose exec -T postgres psql -U "${POSTGRES_USER:-postgres}" -d postgres < ./sql/00-init-n8n-db.sql
docker compose exec -T postgres psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-dispatch_callback}" < ./sql/schema_and_fixes.sql

# 4. Build & start WhatsApp Gateway + Care Engine + n8n (and Caddy TLS if PORTAL_DOMAIN is set)
echo "Building and starting platform containers..."
if [ -n "${PORTAL_DOMAIN:-}" ] && [ "${PORTAL_DOMAIN}" != "localhost" ]; then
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

SERVER_IP=$(curl -s -m 5 https://api.ipify.org || curl -s -m 5 https://ifconfig.me || echo "<YOUR-SERVER-IP>")

echo ""
echo "========================================================"
echo "  VPS DEPLOYMENT COMPLETE"
echo "========================================================"
echo "1. Password-Protected Dashboard : http://${SERVER_IP}:${GATEWAY_PORT:-13002}"
echo "   Login Password               : (set in .env DASHBOARD_PASSWORD)"
echo ""
echo "2. n8n Workflow Engine          : http://${SERVER_IP}:${N8N_PORT:-15678}"
echo "   Workflows in ./workflows/    : CB-00 .. CB-06"
echo ""
echo "3. Customer Care & Dograh Engine: Internal http://care-engine:8000 (proxied via Gateway)"
echo ""
echo "4. Meta WhatsApp Webhook URL    : https://<your-https-domain>/webhook/whatsapp"
echo "   Postgres Host inside n8n     : postgres  | DB: ${POSTGRES_DB:-dispatch_callback}"
echo "========================================================"
