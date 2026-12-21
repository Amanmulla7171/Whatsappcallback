# CB WhatsApp Gateway (Baileys QR Session + n8n)

Lightweight WhatsApp Gateway built with **Baileys** (`Option B: Scan QR & Use Directly`) and connected directly to your **n8n** container for **CB-02**, **CB-03**, and **CB-04** workflows.

It also includes optional **Meta WhatsApp Cloud API** support (`WA_CLOUD_ENABLED=true`) if you migrate to an official WABA later without changing any n8n workflow URLs.

---

## Endpoints

| Direction | Endpoint | Method | Purpose |
| :--- | :--- | :--- | :--- |
| Outbound | `/api/messages/send` | `POST` | Used by CB-02 (Day +3 / Day +5 follow-ups) and CB-04 (7:00 PM daily digest). Accepts `{"chatId":"9198XXXXXXXX@c.us","phone":"9198XXXXXXXX","text":"..."}` and returns `{"sent":true,"messageId":"..."}`. |
| Outbound | `/api/messages/send-template` | `POST` | Sends Meta Cloud API templates when `WA_CLOUD_ENABLED=true`, or sends readable `fallbackText` / `params` in Baileys QR mode. |
| Inbound (Gateway -> n8n) | `N8N_REPLY_WEBHOOK_URL` | `POST` | Pushes 1:1 WhatsApp replies to n8n (`http://n8n:5678/webhook/cb-whatsapp-reply`) with `{"fromMe":false,"messageId":"...","from":"9198XXXXXXXX@c.us","phone":"9198XXXXXXXX","text":"1"}`. |
| Health / Status | `/api/status` or `/health` | `GET` | Returns `{"ok":true,"connected":true,"provider":"baileys",...}`. |
| Cloud Webhook | `/webhook/whatsapp` | `GET` / `POST` | Meta Cloud API verification and inbound webhook receiver (for optional Cloud API mode). |
| Test Simulator | `/api/simulate-reply` | `POST` | Simulates an inbound reply directly to CB-03 without needing a real phone message. |
| QR Control Panel | `/` or `/qr` | `GET` | Browser UI to scan WhatsApp QR code, send test messages, simulate CB-03 replies, and view live activity. |
| System Control Plane | `/control-plane` | `GET` | Unified browser UI for CB-01..CB-04 health checks, Excel upload, follow-up trigger, reply simulation, and daily report. |
| API Keys &amp; n8n Setup | `/api-keys` | `GET` | Browser page to generate/revoke API keys, configure &amp; test the n8n webhook URL, and copy ready-to-use n8n HTTP Request node settings. |
| Unified Health | `/api/system/health` | `GET` | Checks WhatsApp session status, n8n `/healthz`, and CB-01..CB-04 webhook registration. |
| Unified CB-01 Upload | `/api/system/upload` | `POST` | Proxies multipart Excel upload to n8n `POST /webhook/cb-dispatch-upload`. |
| Unified CB-02 Trigger | `/api/system/followup/trigger` | `POST` | Proxies JSON trigger to n8n `POST /webhook/cb-trigger-followup`. |
| Unified CB-04 Report | `/api/system/report/daily` | `POST` | Proxies JSON trigger to n8n `POST /webhook/cb-daily-report`. |

---

## Quick Start (Scan QR & Use Directly)

1. Start the Docker stack (Windows: double-click `start.bat`, or run in terminal):
   ```bash
   cd cb-whatsapp-gateway
   docker compose up -d --build
   ```
2. Open **http://localhost:3000** in your browser.
3. On your dedicated WhatsApp phone, go to **Settings -> Linked Devices -> Link a Device** and scan the QR code shown on the screen.
4. Open n8n at **http://localhost:5678** and make sure your workflows use:
   - **CB-02 & CB-04 outbound HTTP node URL:**
     - Inside Docker Compose: `http://whatsapp-gateway:3000/api/messages/send`
     - Or via host gateway: `http://host.docker.internal:3000/api/messages/send`
   - **CB-03 Webhook path:** `POST /webhook/cb-whatsapp-reply` (gateway automatically pushes to `http://n8n:5678/webhook/cb-whatsapp-reply`).

---

## Connecting to an Existing n8n Container

If you already have an `n8n` container running in another Docker Compose stack:
1. Edit `.env` and set:
   ```env
   N8N_REPLY_WEBHOOK_URL=http://host.docker.internal:5678/webhook/cb-whatsapp-reply
   ```
   *(If your existing n8n is on port `5679` or another port, update `5678` accordingly.)*
2. Start **only** the gateway container:
   ```bash
   docker compose up -d --build whatsapp-gateway
   ```
3. In your existing n8n CB-02 / CB-04 HTTP Request nodes, call:
   `http://host.docker.internal:3000/api/messages/send`
