#!/usr/bin/env bash
# Daily automated PostgreSQL backup with 14-day retention for CB Automation Platform.
# Example cron (run daily at 02:30 IST):
#   30 2 * * * /opt/cb-whatsapp-gateway/scripts/backup_db.sh >> /var/log/cb_pg_backup.log 2>&1

set -euo pipefail

cd "$(dirname "$0")/.."
BACKUP_DIR="${BACKUP_DIR:-/opt/cb-backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
STAMP=$(date +%Y%m%d_%H%M%S)
mkdir -p "$BACKUP_DIR"

POSTGRES_USER=$(grep -E '^POSTGRES_USER=' .env 2>/dev/null | cut -d= -f2- | tr -d '\r"' || true)
POSTGRES_DB=$(grep -E '^POSTGRES_DB=' .env 2>/dev/null | cut -d= -f2- | tr -d '\r"' || true)
POSTGRES_USER="${POSTGRES_USER:-postgres}"
POSTGRES_DB="${POSTGRES_DB:-dispatch_callback}"

OUT_FILE="$BACKUP_DIR/cb_backup_${STAMP}.dump"
docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$OUT_FILE"
gzip -f "$OUT_FILE"
find "$BACKUP_DIR" -name "cb_backup_*.dump.gz" -type f -mtime +"$RETENTION_DAYS" -delete

# Prune old n8n filesystem binary upload artifacts (>7 days) to prevent disk bloat
if docker ps --format '{{.Names}}' | grep -qx "cb-n8n-engine"; then
  docker exec -u node cb-n8n-engine sh -c 'if [ -d /home/node/.n8n/binaryData ]; then find /home/node/.n8n/binaryData -type f -mtime +7 -delete 2>/dev/null || true; fi' || true
fi

echo "[$(date -Iseconds)] Backup saved: ${OUT_FILE}.gz"
