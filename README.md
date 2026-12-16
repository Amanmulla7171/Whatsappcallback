# CB WhatsApp Automation — Ready-to-Deploy Package

Complete, self-contained Docker Compose deployment on a single Docker network (`cb_automation_net`) with **zero external Node.js or database setup required**.

## What Is Inside

| Service | Container | Default URL | Purpose |
| :--- | :--- | :--- | :--- |
| `client-ui` | `nginx:alpine` | http://localhost:8080 | Pure HTML/CSS/JS Operations Dashboard, QR Signup, Excel/CSV Upload (`CB-01`), Multi-Channel Reports (`CB-04`), & Settings (`CB-05`). Proxies `/gw/` and `/n8n/` same-origin (no CORS issues). |
| `whatsapp-gateway` | Node 22 + Baileys | http://localhost:3000 | WhatsApp QR session gateway, `/api/messages/send`, `/api/system/*` unified control plane, `/control-plane`, and `/api-keys`. |
| `n8n` | `docker.n8n.io/n8nio/n8n:latest` | http://localhost:5678 | Runs workflows `CB-01` through `CB-05`. **Auto-imports & activates** PostgreSQL credentials and all 5 workflows on first boot. |
| `postgres` | `postgres:16-alpine` | Internal (`postgres:5432`) | Auto-initializes `dispatch_callback` schema, indexes, `cb_claim_due_followups`, and `default-client` tenant from `sql/schema_and_fixes.sql`. |

---

## Quick Setup on Any Device (Windows / Mac / Linux)

### Prerequisites
- Only **Docker Desktop** (or Docker Engine + Docker Compose v2) is required. No Node.js, npm, or PostgreSQL installation needed on the host.

### 1. Extract & Start
- **Windows:** Extract the `.zip` and double-click `start.bat` (or run `docker compose up -d --build` in this folder).
- **macOS / Linux:**
  ```bash
  chmod +x start.sh stop.sh
  ./start.sh
  ```
- First startup takes ~20–40 seconds while images build/pull, PostgreSQL runs `sql/schema_and_fixes.sql`, and `n8n` imports & activates `CB-01`–`CB-05`.

### 2. Link WhatsApp via QR Code
1. Open **http://localhost:8080** in your browser.
2. Go to the **WhatsApp Signup** tab.
3. On your phone, open **WhatsApp → Settings → Linked Devices → Link a Device** and scan the QR code.
4. Once connected, enter your Support/Admin WhatsApp number in the **Customizations** tab and click **Save Settings**.

### 3. Optional Settings (`.env`)
- **Busy ports?** Edit `.env` (`CLIENT_UI_PORT`, `GATEWAY_PORT`, `N8N_PORT`) before starting.
- **Email reports (`CB-04`):** Open n8n (`http://localhost:5678`), complete the one-time n8n owner account screen, and attach your SMTP credential to `Email: Send Daily Report` inside **CB-04**.
- **Public server / VPS:** Set `DASHBOARD_PASSWORD` and `GATEWAY_API_KEY` in `.env` and restart with `docker compose up -d`.

### Stop Containers
- **Windows:** `stop.bat`
- **macOS / Linux:** `./stop.sh` (data persists in Docker volumes `cb_postgres_data`, `cb_n8n_data`, `cb_whatsapp_session_data`).
