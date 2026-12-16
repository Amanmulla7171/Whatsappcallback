# CB Dispatch Client Portal (Pure HTML / CSS / JS)

Standalone client-facing operations dashboard built with **pure HTML, CSS, and vanilla JavaScript** — **no external Node.js server or build step required**.

## Features
- **Live Operations Dashboard:** KPI cards (`Messaged Today`, `Confirmed Today`, `YES`, `NO`, `No Reply`, `Pending`), searchable/filterable vendor tracking table, per-row **Send Follow-Up** trigger, and **Download Excel CSV**.
- **Excel Upload (`CB-01`):** Drag-and-drop `.xlsx`/`.xls`/`.csv` upload with SHA-256 duplicate protection and warning breakdown.
- **Multi-Channel Reports (`CB-04`):** Preview daily digest (`dry_run: true`) or send on-demand via **WhatsApp**, **Email**, or both.
- **Client Customizations (`CB-05` + `CB-02`):** Customize default Support WhatsApp number, Report Email(s), `By Hand` exclusion, 7 PM channel defaults, and custom WhatsApp follow-up message template with live preview.
- **Reply Simulator (`CB-03`):** Simulate `1`, `2`, or custom vendor replies.

## How to Run
1. **Open directly in browser:** Double-click `index.html` (or serve with any static server / Nginx container).
2. Click **Connection Settings** (top-right):
   - **Direct to n8n Container (default):** Points directly to `http://localhost:5678` (no extra Node.js backend needed for CB-01..CB-05).
   - **Via Gateway Proxy:** Optionally routes through `http://localhost:3002/api/system/*` with `X-API-Key`.
3. **Optional for DB-persisted customizations & Email reports:**
   - Run `../sql/schema_and_fixes.sql` on PostgreSQL.
   - Import `../workflows/CB-04-daily-report.json` (connect your SMTP credential in the `Email: Send Daily Report` node if using Email) and `../workflows/CB-05-client-settings.json` into n8n.
