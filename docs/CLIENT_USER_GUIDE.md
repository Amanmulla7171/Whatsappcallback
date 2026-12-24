# CB Operations Suite — Client Delivery & User Guide

## 1. Department Portals & Locked Role Access
Each team receives its own dedicated URL and credentials so operators only see their workspace:

| Department | Login Username (default `.env`) | Portal URL | Capabilities |
| :--- | :--- | :--- | :--- |
| **Super Admin** | `admin` (blank username) + `DASHBOARD_PASSWORD` | `/` (all tabs & `/control-plane`) | Full access, WhatsApp keys, Team Logins, Branding, Self-Test |
| **Callback Service** | `callback_admin` / `CALLBACK_OPERATOR` | `/callback` | Upload Dispatch Excel (`CB-01`), Day +3/+5 tracking, State rules, Dograh calls, MIS export |
| **Customer Care** | `care_admin` / `CARE_AGENT` | `/care` | Omnichannel Ticket Inbox, SLA timers, WhatsApp media evidence preview, FAQ Bot & Macros |
| **Accounts & Payments** | `payment_admin` / `ACCOUNTS_EXEC` | `/payments` | Upload Payment Excel (`CB-07`), Paid WA confirms, Unpaid Dograh calls, PTP/UTR, 5-sheet MIS `.xlsx` |

---

## 2. 5-Minute Client Go-Live Checklist
1. **Verify HTTPS (`PORTAL_DOMAIN` + `N8N_DOMAIN`):** Set both in `.env` and run `./deploy.sh` so Traefik terminates TLS for Meta Webhooks (`https://<PORTAL_DOMAIN>/webhook/whatsapp`).
2. **Connect Meta WhatsApp Cloud API:** Open `WhatsApp Connect & Simulator` (as Super Admin), save Phone Number ID, Access Token, Verify Token, and App Secret.
3. **Approve Utility Templates:** Ensure templates listed in [META_TEMPLATES.md](./META_TEMPLATES.md) are approved in Meta Business Manager.
4. **Configure Dograh Calling & Exotel KYC:** Verify `DOGRAH_BASE_URL`, `DOGRAH_TRIGGER_UUID`, and `DOGRAH_API_KEY`; complete Exotel KYC before dialing unverified vendor numbers.
5. **Run 1-Click Self-Test:** Open `Rules & Templates` -> **Product Go-Live Readiness & Self-Test** -> click **Run 1-Click Self-Test** (`6/6` suites green).
6. **Schedule Daily Backups:**
   ```bash
   chmod +x /opt/cb-whatsapp-gateway/scripts/backup_db.sh
   (crontab -l 2>/dev/null; echo "30 2 * * * /opt/cb-whatsapp-gateway/scripts/backup_db.sh >> /var/log/cb_pg_backup.log 2>&1") | crontab -
   ```
