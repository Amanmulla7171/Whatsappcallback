#!/bin/sh
set -e

MARKER="/home/node/.n8n/.cb_seeded_v1"

if [ ! -f "$MARKER" ]; then
  echo "[cb-n8n-init] First-run setup: seeding PostgreSQL credential & CB-01..CB-05 workflows..."

  node -e '
    const fs = require("fs");
    const creds = [{
      id: "IB6g1iiCDs7UdgL4",
      name: "Postgres account 2",
      type: "postgres",
      data: {
        host: process.env.POSTGRES_HOST || "postgres",
        port: Number(process.env.POSTGRES_PORT || 5432),
        database: process.env.POSTGRES_DB || "dispatch_callback",
        user: process.env.POSTGRES_USER || "postgres",
        password: process.env.POSTGRES_PASSWORD || "cb_postgres_2026",
        ssl: "disable",
        ignoreSSLIssues: false
      }
    }];
    fs.writeFileSync("/tmp/cb-pg-cred.json", JSON.stringify(creds));
  '

  n8n import:credentials --input=/tmp/cb-pg-cred.json
  rm -f /tmp/cb-pg-cred.json

  n8n import:workflow --separate --input=/seed/workflows

  for wf_id in tCnVyCMyQlBWw7Ym Z1vu6mh31C9fdxoA 0NmCqbmJVVXI121x tF3spuxVW6Lb82q6 cb05ClientSettings01; do
    n8n publish:workflow --id="$wf_id" >/dev/null 2>&1 || n8n update:workflow --id="$wf_id" --active=true >/dev/null 2>&1 || true
  done

  touch "$MARKER"
  echo "[cb-n8n-init] Seed completed."
fi

exec /docker-entrypoint.sh "$@"
