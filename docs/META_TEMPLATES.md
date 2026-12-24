# Meta WhatsApp Cloud API — Approved Utility Templates Pack

Submit these **4 Utility Templates** in Meta Business Manager before switching `.env` to `PROVIDER_MODE=cloud_api` for live client dispatches:

## 1. `cb_delivery_confirm_v1` (Day +3 / Day +5 Callback Follow-Up)
- **Category:** Utility
- **Languages:** `en`, `hi`, `mr`, `gu` (or bilingual as needed per state rule)
- **Body:**
  > 📦 Delivery Confirmation — *{{1}}*
  > Enterprise: *{{2}}*
  > Billing Date: {{3}} | Dispatch Doc: {{4}}
  > Courier: {{5}} | Value: ₹{{6}}
  > Items: {{7}}
  >
  > Has your material arrived? Please select below:
- **Quick Reply Buttons (2):**
  1. `1 - Yes, Arrived` (Payload handled as `CB_YES`)
  2. `2 - No, Not Arrived` (Payload handled as `CB_NO`)

## 2. `cb_support_alert_v1` (Escalation / Care 24h-Fallback Notice)
- **Category:** Utility
- **Languages:** `en`
- **Body:**
  > 🔔 Support / Dispatch Update: {{1}}
- *(Used automatically by Gateway & Care Engine when replying outside the 24-hour WhatsApp service window.)*

## 3. `cb_payment_paid_v1` (Module 3 — Payment Paid Receipt)
- **Category:** Utility
- **Languages:** `en`, `hi`
- **Body:**
  > Namaste {{1}} ji! Aapka payment ₹{{2}} (Invoice {{3}}) PAID mark ho gaya hai. Dhanyavaad!

## 4. `cb_csat_feedback_v1` (Post-Ticket Resolution Confirmation)
- **Category:** Utility
- **Languages:** `en`
- **Body:**
  > Your support ticket {{1}} has been marked resolved. Was your issue resolved satisfactorily?
- **Quick Reply Buttons (2):**
  1. `Yes, Resolved` (`CSAT_YES:<ticket_id>`)
  2. `Reopen Issue` (`CSAT_REOPEN:<ticket_id>`)
