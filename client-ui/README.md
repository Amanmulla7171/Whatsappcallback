# CB Dispatch & Operations Portals

Browser portals served directly by `whatsapp-gateway` behind role-based cookie authentication:

- `/` — Super Admin Portal (`./index.html`)
- `/callback` — Callback Service Department (`./callback.html`)
- `/care` — Customer Care Ticket Inbox (`./care.html`)
- `/payments` — Accounts & Payment Recovery (`./payments.html`)

## Key Capabilities
- **Dispatch Upload (`CB-01`) & Follow-ups (`CB-02`):** Validates `.xlsx` / `.csv` files with SHA-256 duplicate protection and automated T+3 / T+5 WhatsApp follow-ups via Official Meta Cloud API.
- **Customer Care & AI Chatbot (`CB-03` + LangGraph):** 3-tier chatbot with FAQ matching, human handover lock, and SLA tracking.
- **AI Calling Agent (`CB-06` + `CB-08`):** Triggers Dograh calls within IST calling hours and logs recordings/transcripts.
- **Daily Dashboard Digest (`CB-04`):** Saves 7 PM & on-demand summaries directly to Postgres (`cb_daily_reports`) and displays them on the Reports tab (no SMTP setup needed).
