#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! docker info >/dev/null 2>&1; then
  echo "[ERROR] Docker daemon is not running. Please start Docker first."
  exit 1
fi

if [ ! -f ".env" ]; then
  cp ".env.example" ".env"
fi

if docker compose version >/dev/null 2>&1; then
  docker compose up -d --build
else
  docker-compose up -d --build
fi

echo ""
echo "[SUCCESS] CB WhatsApp Automation stack started!"
echo "  Client Portal & QR Signup : http://localhost:${CLIENT_UI_PORT:-8080}"
echo "  WhatsApp Gateway Admin    : http://localhost:${GATEWAY_PORT:-3000}"
echo "  n8n Workflow Engine       : http://localhost:${N8N_PORT:-5678}"
