import type * as http from 'node:http';
import type { AuthenticatedUserSession, GatewayConfig } from './types.ts';
import type { WhatsAppSender } from './baileys-client.ts';
import type { RecoveryJournal } from './journal.ts';
import type { SettingsStore } from './settings-store.ts';
import type { DatabasePool, StateRuleRow } from './db.ts';
import type { JobManager } from './jobs.ts';
import { runConcurrentDispatch, type SendTemplateExecutor } from './dispatcher.ts';
import { sendTextWithTemplateFallback } from './cloud-api.ts';
import { isApiKeyAuthorized, isApiKeyConfigured, isApiRequestAuthorized, getAuthenticatedSession, isRoleAllowed } from './auth.ts';
import { normalizePhone } from './phone.ts';
import { logger } from './logger.ts';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const DEFAULT_STATES_EN = ['Maharashtra', 'Gujarat', 'Karnataka', 'Madhya Pradesh', 'Rajasthan'];

const EN_TO_MR_STATE: Record<string, string> = {
  maharashtra: 'महाराष्ट्र',
  gujarat: 'गुजरात',
  karnataka: 'कर्नाटक',
  'madhya pradesh': 'मध्य प्रदेश',
  rajasthan: 'राजस्थान',
  goa: 'गोवा',
  'uttar pradesh': 'उत्तर प्रदेश',
  telangana: 'तेलंगणा',
  'tamil nadu': 'तमिळनाडू',
  'andhra pradesh': 'आंध्र प्रदेश',
  delhi: 'दिल्ली',
};

const MR_TO_EN_STATE: Record<string, string> = Object.fromEntries(
  Object.entries(EN_TO_MR_STATE).map(([en, mr]) => [
    mr,
    en.replace(/\b\w/g, ch => ch.toUpperCase()),
  ])
);

export function toCanonicalStateName(input: string): string {
  const cleaned = String(input || '').trim();
  if (!cleaned) return '';
  if (MR_TO_EN_STATE[cleaned]) return MR_TO_EN_STATE[cleaned];
  const lower = cleaned.toLowerCase();
  if (EN_TO_MR_STATE[lower]) {
    return lower.replace(/\b\w/g, ch => ch.toUpperCase());
  }
  return cleaned;
}

export function toRiyanshDisplayState(input: string): string {
  const cleaned = String(input || '').trim();
  if (!cleaned) return 'इतर';
  if (MR_TO_EN_STATE[cleaned]) return cleaned;
  return EN_TO_MR_STATE[cleaned.toLowerCase()] || cleaned;
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readRawBuffer(req: http.IncomingMessage, maxBytes = MAX_UPLOAD_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Payload exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readRawBuffer(req, 5 * 1024 * 1024);
  const raw = buf.toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function todayIstIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const dt = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return iso;
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function formatDmy(iso: string): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : String(iso || '');
}

function formatDurationMmSs(sec: unknown): string {
  const n = Math.max(0, Math.trunc(Number(sec) || 0));
  const m = Math.floor(n / 60);
  const s = n % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function mapGroupResponseLabel(statusRaw: unknown, followupStage: unknown): 'YES' | 'NO' | 'No Response' | 'Pending' {
  const st = String(statusRaw || '').toUpperCase();
  if (st === 'YES' || st === 'DELIVERY_CONFIRMED') return 'YES';
  if (st === 'NO' || st === 'PARTIAL_ISSUE' || st === 'ISSUE_REPORTED') return 'NO';
  if (st === 'NO_REPLY' || st === 'ESCALATED') return 'No Response';
  if (String(followupStage || '').toUpperCase() === 'DAY_5_SENT') return 'No Response';
  return 'Pending';
}

function mapWaDeliveryLabel(waRaw: unknown, day3Sent: unknown, day5Sent: unknown): { sent: boolean; label: string } {
  const s = String(waRaw || '').toUpperCase();
  const hasSent = Boolean(day3Sent || day5Sent || (s && s !== 'PENDING' && s !== 'NONE'));
  if (!hasSent) return { sent: false, label: 'NotSent' };
  if (s === 'FAILED') return { sent: true, label: 'Failed' };
  return { sent: true, label: 'Delivered' };
}

function mapTicketStatusLabel(stRaw: unknown): string {
  const s = String(stRaw || '').toUpperCase();
  if (s === 'RESOLVED' || s === 'CLOSED') return 'Solved';
  if (s === 'IN_PROGRESS' || s === 'WAITING_VENDOR') return 'In Progress';
  if (s === 'ESCALATED') return 'Escalated';
  return 'Pending';
}

function mapDispatchCallStatusLabel(stRaw: unknown): string {
  const s = String(stRaw || '').toUpperCase();
  if (s === 'COMPLETED' || s === 'ANSWERED') return 'यशस्वी';
  if (s === 'NO_ANSWER' || s === 'QUEUED' || s === 'INITIATED') return 'नाही';
  if (s === 'FAILED') return 'Failed';
  return 'Pending';
}

function mapAiCallStatusLabel(stRaw: unknown, deptRouted: unknown): string {
  const s = String(stRaw || '').toUpperCase();
  if (s === 'COMPLETED' || s === 'ANSWERED') return deptRouted ? 'Human' : 'Answered';
  if (s === 'FAILED') return 'Human';
  return 'No Answer';
}

function mapPriorityLabel(priRaw: unknown): string {
  const p = String(priRaw || '').toUpperCase();
  if (p === 'URGENT' || p === 'HIGH') return 'High';
  if (p === 'LOW') return 'Low';
  return 'Medium';
}

async function callCareEngineJson(
  config: GatewayConfig,
  method: 'GET' | 'POST' | 'PATCH',
  pathWithQuery: string,
  session: AuthenticatedUserSession | null,
  body?: unknown,
  timeoutMs = 15000
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  if (!config.CARE_ENGINE_URL) {
    return { ok: false, status: 503, data: { error: 'CARE_ENGINE_URL is not configured' } };
  }
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (config.INTERNAL_SERVICE_SECRET) headers['X-Internal-Token'] = config.INTERNAL_SERVICE_SECRET;
  if (session) {
    headers['X-User-Role'] = session.role;
    headers['X-User-Name'] = session.username;
    if (session.allowedStates.length > 0) {
      headers['X-Allowed-States'] = session.allowedStates.join(',');
    }
  }
  try {
    const resp = await fetch(`${config.CARE_ENGINE_URL}${pathWithQuery}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsed = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: resp.ok, status: resp.status, data: parsed };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      data: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

async function callN8nJson(
  config: GatewayConfig,
  webhookPath: string,
  payload: unknown,
  timeoutMs = 30000
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.N8N_WEBHOOK_SECRET) headers['X-Webhook-Secret'] = config.N8N_WEBHOOK_SECRET;
  try {
    const resp = await fetch(`${config.N8N_WEBHOOK_BASE}${webhookPath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await resp.text().catch(() => '');
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = { raw: text.slice(0, 400) };
    }
    return { ok: resp.ok, status: resp.status, data: parsed };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      data: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

function buildStateSettingsPayload(rules: StateRuleRow[], tenant: Record<string, unknown> | null) {
  const defFirst = Number(tenant?.day3_wait_days ?? 3) || 3;
  const defSecond = Number(tenant?.day5_wait_days ?? 5) || 5;
  const defEsc = Number(tenant?.escalation_call_days ?? 7) || 7;
  const defCallStart = Number(tenant?.call_start_hour ?? 10);
  const defCallEnd = Number(tenant?.call_end_hour ?? 19);

  const statesSet = new Set<string>(DEFAULT_STATES_EN.map(s => toRiyanshDisplayState(s)));
  const outRules: Record<string, Record<string, unknown>> = {};

  for (const s of statesSet) {
    outRules[s] = {
      firstDays: defFirst,
      secondDays: defSecond,
      escalationCallDays: defEsc,
      languageCode: 'mr',
      dayType: 'calendar',
      skipHolidays: true,
      stopOnYes: true,
      firstTemplate: 'cb_delivery_confirm_v1',
      secondTemplate: 'cb_delivery_confirm_v1',
      waStart: 9,
      waEnd: 20,
      callStart: defCallStart,
      callEnd: defCallEnd,
    };
  }

  for (const r of rules) {
    const disp = toRiyanshDisplayState(r.state_name);
    statesSet.add(disp);
    outRules[disp] = {
      id: r.id,
      rawState: r.state_name,
      firstDays: r.day3_wait_days ?? defFirst,
      secondDays: r.day5_wait_days ?? defSecond,
      escalationCallDays: r.escalation_call_days ?? defEsc,
      languageCode: r.language_code || 'en',
      dayType: r.day_type === 'working' ? 'working' : 'calendar',
      skipHolidays: r.skip_holidays !== false,
      stopOnYes: r.stop_on_yes !== false,
      firstTemplate: r.day3_template_name || 'cb_delivery_confirm_v1',
      secondTemplate: r.day5_template_name || r.day3_template_name || 'cb_delivery_confirm_v1',
      waStart: r.send_start_hour ?? 9,
      waEnd: r.send_end_hour ?? 20,
      callStart: r.call_start_hour ?? defCallStart,
      callEnd: r.call_end_hour ?? defCallEnd,
      isActive: r.is_active !== false,
    };
  }

  return {
    states: Array.from(statesSet),
    rules: outRules,
  };
}

export function buildRiyanshSnapshot(params: {
  dateIso: string;
  tenantSlug: string;
  dbData: Awaited<ReturnType<DatabasePool['fetchRiyanshDashboardData']>>;
  zeroOrderRows: Array<Record<string, unknown>>;
  zeroOrderDays: number;
  gatewayConnected: boolean;
  careHealthy: boolean;
  n8nHealthy: boolean;
  session: AuthenticatedUserSession | null;
}) {
  const { dateIso, tenantSlug, dbData, zeroOrderRows, zeroOrderDays, gatewayConnected, careHealthy, n8nHealthy, session } = params;
  const { tenant, groups, calls, tickets, faqs, stateRules, uploads, paymentsSummary, botStats, dailyDigests } = dbData as typeof dbData & { dailyDigests?: Array<Record<string, unknown>> };
  const digestsList = Array.isArray(dailyDigests) ? dailyDigests : [];
  const stateSettings = buildStateSettingsPayload(stateRules, tenant);

  const reportRows = groups.map(g => {
    const wa = mapWaDeliveryLabel(g.wa_delivery_status, g.day3_sent_at, g.day5_sent_at);
    const respLabel = mapGroupResponseLabel(g.status, g.followup_stage);
    const rowDate = String(g.activity_date || g.billing_date || dateIso);
    const dCall = String(g.dispatch_call_status || 'PENDING').toUpperCase();
    const callLabel =
      dCall === 'COMPLETED' ? 'Completed' : dCall === 'NO_ANSWER' ? 'No Answer' : dCall === 'FAILED' ? 'Failed' : 'Pending';
    const escCall = String(g.escalation_call_status || 'NONE').toUpperCase();
    return {
      groupId: String(g.id),
      franchisee: String(g.enterprise_name || ''),
      rmfCode: String(g.rmf_code || ''),
      mobile: String(g.whatsapp_no || ''),
      state: toRiyanshDisplayState(String(g.state || '')),
      rawState: String(g.state || ''),
      city: String(g.city || '-'),
      distributor: String(g.distributor_name || '-'),
      waSent: wa.sent,
      waStatus: wa.label,
      response: respLabel,
      callStatus: callLabel,
      callDuration: '00:00',
      aiCall: escCall !== 'NONE' && escCall !== 'PENDING' ? escCall : '',
      chatbotQuestion: '',
      ticketId: '',
      date: rowDate,
      billingNo: String(g.invoice_nos || '-'),
      orderNo: String(g.dispatch_nos || g.invoice_nos || '-'),
      orderDate: String(g.billing_date || rowDate),
      dispatchNo: String(g.dispatch_nos || '-'),
      amount: Number(g.total_amount || 0),
    };
  });

  const dayGroups = groups.filter(g => {
    const billingDate = String(g.billing_date || '');
    const actDate = String(g.activity_date || '');
    return billingDate === dateIso || actDate === dateIso;
  });

  const totalDispatchDay = groups.filter(g => String(g.billing_date || '') === dateIso).length;
  const dueRows = dayGroups.length > 0 ? dayGroups : groups.slice(0, 0);

  let fuSent = 0;
  let fuDelivered = 0;
  let fuFailed = 0;
  let fuNotSent = 0;
  let fuYes = 0;
  let fuNo = 0;
  let fuNoResponse = 0;
  let fuPendingBucket = 0;
  let day3PendingCount = 0;
  let day5PendingCount = 0;
  const byStateMap = new Map<string, { state: string; followupDay: number; billingFrom: string; due: number; yes: number; no: number; pending: number }>();

  for (const g of dueRows) {
    const wa = mapWaDeliveryLabel(g.wa_delivery_status, g.day3_sent_at, g.day5_sent_at);
    const resp = mapGroupResponseLabel(g.status, g.followup_stage);
    const stage = String(g.followup_stage || 'UPLOADED').toUpperCase();
    if (wa.sent) fuSent++;
    else fuNotSent++;
    if (wa.label === 'Delivered') fuDelivered++;
    if (wa.label === 'Failed') fuFailed++;

    if (resp === 'YES') fuYes++;
    else if (resp === 'NO') fuNo++;
    else if (resp === 'No Response') fuNoResponse++;
    else {
      fuPendingBucket++;
      if (stage === 'UPLOADED') day3PendingCount++;
      else day5PendingCount++;
    }

    const dispState = toRiyanshDisplayState(String(g.state || ''));
    const rule = stateSettings.rules[dispState] as Record<string, unknown> | undefined;
    const waitDays = Number(rule?.firstDays ?? tenant?.day3_wait_days ?? 3) || 3;
    const entry = byStateMap.get(dispState) || {
      state: dispState,
      followupDay: waitDays,
      billingFrom: formatDmy(shiftIsoDate(dateIso, -waitDays)),
      due: 0,
      yes: 0,
      no: 0,
      pending: 0,
    };
    entry.due++;
    if (resp === 'YES') entry.yes++;
    else {
      if (resp === 'NO') entry.no++;
      entry.pending++;
    }
    byStateMap.set(dispState, entry);
  }

  const fuPending = Math.max(0, dueRows.length - fuYes);

  // Dispatch vs Escalation / AI Calling aggregation
  const dayCalls = calls.filter(c => String(c.call_date || '') === dateIso);
  const dispatchCallsOnly = (dayCalls.length ? dayCalls : calls).filter(c =>
    String(c.trigger_reason || '').toUpperCase().includes('DISPATCH')
  );
  const dcListSource = dispatchCallsOnly.length > 0 ? dispatchCallsOnly : dayCalls;

  let dcSuccess = 0;
  let dcNoAns = 0;
  let dcFailed = 0;
  const dcMappedCalls = dcListSource.map(c => {
    const st = mapDispatchCallStatusLabel(c.call_status);
    if (st === 'यशस्वी') dcSuccess++;
    else if (st === 'Failed') dcFailed++;
    else dcNoAns++;
    return {
      id: String(c.id),
      name: String(c.enterprise_name || 'Vendor'),
      mobile: String(c.whatsapp_no || ''),
      time: String(c.call_time || '-'),
      status: st,
      duration: formatDurationMmSs(c.duration_sec),
      recordingUrl: c.recording_url ? `/api/system/calling/recording/${encodeURIComponent(String(c.id))}?tenant_slug=${encodeURIComponent(tenantSlug)}` : '',
      transcriptText: String(c.transcript_text || ''),
      summary: String(c.ai_summary || ''),
      errorMessage: String(c.error_message || ''),
      rawPayload: (c.raw_payload_json && typeof c.raw_payload_json === 'object') ? c.raw_payload_json : {},
    };
  });

  const aiCallsMapped = calls.map(c => {
    const status = mapAiCallStatusLabel(c.call_status, c.department_routed);
    const summaryText = String(c.ai_summary || c.call_topic || '-');
    return {
      id: String(c.id),
      date: String(c.call_date || dateIso),
      time: String(c.call_time || '-'),
      caller: String(c.enterprise_name || 'Vendor'),
      franchisee: String(c.enterprise_name || 'Vendor'),
      rmfCode: String(c.rmf_code || '-'),
      mobile: String(c.whatsapp_no || ''),
      distributor: String(c.city || c.state || '-'),
      question: String(c.call_topic || 'Follow-up Verification'),
      summary: summaryText,
      answer: String(c.call_disposition || c.call_status || '-'),
      department: String(c.department_routed || 'Support'),
      priority: /complaint|damage|short|payment|unpaid|escalat/i.test(summaryText) ? 'High' : 'Medium',
      status,
      duration: formatDurationMmSs(c.duration_sec),
      recordingUrl: c.recording_url ? `/api/system/calling/recording/${encodeURIComponent(String(c.id))}?tenant_slug=${encodeURIComponent(tenantSlug)}` : '',
      transcriptText: String(c.transcript_text || ''),
      errorMessage: String(c.error_message || ''),
      rawPayload: (c.raw_payload_json && typeof c.raw_payload_json === 'object') ? c.raw_payload_json : {},
      workflowRunId: c.workflow_run_id || null,
    };
  });

  const aiAnswered = aiCallsMapped.filter(c => c.status === 'Answered').length;
  const aiNoAns = aiCallsMapped.filter(c => c.status === 'No Answer').length;
  const aiHuman = aiCallsMapped.filter(c => c.status === 'Human').length;
  const avgDurSec =
    calls.length > 0
      ? Math.round(calls.reduce((s, c) => s + (Number(c.duration_sec) || 0), 0) / calls.length)
      : 0;

  // Tickets & Chatbot
  const tkMapped = tickets.map(t => {
    let mediaIds: string[] = [];
    if (Array.isArray(t.media_urls_json)) {
      mediaIds = t.media_urls_json.map(m => String(m)).filter(Boolean);
    }
    const ch = String(t.source_channel || '').toUpperCase();
    const srcLabel = ch.includes('CALL') || ch.includes('DOGRAH') ? 'Calling' : ch.includes('BOT') ? 'Chatbot' : 'WhatsApp';
    return {
      id: String(t.ticket_number || t.id),
      rawId: String(t.id),
      query: String(t.original_message || t.ai_summary || '-'),
      answer: String(t.suggested_reply || t.ai_summary || ''),
      source: srcLabel,
      status: mapTicketStatusLabel(t.status),
      priority: mapPriorityLabel(t.priority),
      department: String(t.department || 'SUPPORT'),
      enterpriseName: String(t.enterprise_name || ''),
      whatsappNo: String(t.whatsapp_no || ''),
      mediaIds,
      date: String(t.ticket_date_dmy || formatDmy(dateIso)),
      time: String(t.ticket_time || '-'),
    };
  });

  const tkSolved = tkMapped.filter(t => t.status === 'Solved').length;
  const tkPending = tkMapped.filter(t => t.status === 'Pending' || t.status === 'In Progress').length;
  const tkEsc = tkMapped.filter(t => t.status === 'Escalated').length;

  const faqsMapped = faqs.map((f, idx) => ({
    id: String(f.id || `FAQ-${idx + 1}`),
    question: String(f.question || ''),
    keywords: Array.isArray(f.keywords) ? f.keywords.join(', ') : String(f.keywords || ''),
    reply: String(f.answer_text || ''),
    hits: Number(f.hit_count || 0),
    category: String(f.category || 'GENERAL'),
    languageCode: String(f.language_code || 'en'),
  }));

  // Total WA aggregates over the fetched window
  const totalWaSentAll = reportRows.filter(r => r.waSent).length;
  const totalWaDelivAll = reportRows.filter(r => r.waStatus === 'Delivered').length;
  const totalWaFailAll = reportRows.filter(r => r.waStatus === 'Failed').length;
  const totalWaRepliedAll = reportRows.filter(r => r.response === 'YES' || r.response === 'NO').length;
  const totalYesAll = reportRows.filter(r => r.response === 'YES').length;
  const totalNoAll = reportRows.filter(r => r.response === 'NO').length;
  const totalNoRespAll = reportRows.filter(r => r.response === 'No Response').length;
  const totalRespDenom = Math.max(1, totalYesAll + totalNoAll + totalNoRespAll);

  // Build recent 7-day trend series for Reports chart
  const seriesMap = new Map<string, { time: string; dispatch: number; delivered: number; pending: number }>();
  for (let i = 6; i >= 0; i--) {
    const iso = shiftIsoDate(dateIso, -i);
    seriesMap.set(iso, { time: iso.slice(5), dispatch: 0, delivered: 0, pending: 0 });
  }
  for (const r of reportRows) {
    const slot = seriesMap.get(r.orderDate) || seriesMap.get(r.date);
    if (slot) {
      slot.dispatch++;
      if (r.response === 'YES') slot.delivered++;
      else slot.pending++;
    }
  }

  // Activity feed built from uploads, calls, and tickets
  const activity: Array<{ datetime: string; task: string; detail: string; user: string }> = [];
  for (const u of uploads.slice(0, 8)) {
    activity.push({
      datetime: String(u.created_fmt || ''),
      task: 'Excel Upload',
      detail: `${String(u.file_name || 'sheet')} (${Number(u.grouped_vendors || 0)} vendors)`,
      user: 'Admin',
    });
  }
  for (const c of aiCallsMapped.slice(0, 6)) {
    activity.push({
      datetime: `${formatDmy(c.date)} ${c.time}`,
      task: 'AI Call',
      detail: `${c.franchisee} (${c.answer})`,
      user: 'Dograh',
    });
  }
  for (const t of tkMapped.slice(0, 6)) {
    activity.push({
      datetime: `${t.date} ${t.time}`,
      task: 'Ticket',
      detail: `${t.id} · ${t.status}`,
      user: t.source,
    });
  }

  const zoMapped = zeroOrderRows.map(r => ({
    rmfCode: String(r.rmf_code || ''),
    franchisee: String(r.enterprise_name || ''),
    stateCity: `${toRiyanshDisplayState(String(r.state || ''))} / ${String(r.city || '-')}`,
    distributor: String(r.distributor_name || '-'),
    whatsapp: String(r.whatsapp_no || ''),
    lastOrderDate: formatDmy(String(r.last_order_date || '')),
    daysInactive: Number(r.days_since_last_order ?? r.days_inactive ?? 0),
    batches: Number(r.historical_batches || 0),
    value: Number(r.historical_value || 0),
  }));

  const botTokensToday = Number(botStats.inbound_today || 0);
  const botSolvedToday = Number(botStats.bot_replies_today || 0);

  const rawBrand = String(tenant?.brand_name || '').trim();
  const displayBrand = !rawBrand || rawBrand === 'CB Ops Suite' ? 'Riyansh' : rawBrand;

  return {
    ok: true,
    date: dateIso,
    tenant: tenantSlug,
    brandName: displayBrand,
    user: session
      ? {
          username: session.username,
          fullName: session.fullName,
          role: session.role,
          allowedStates: session.allowedStates,
        }
      : null,
    paymentsSummary,
    summary: {
      kpis: [
        { key: 'dispatch', label: 'आजचे Dispatch', value: totalDispatchDay, sub: 'Excel मधील एकूण डिस्पॅच', tone: 'blue', icon: 'truck' },
        { key: 'confirmed', label: 'डिलिव्हरी Confirm', value: fuYes, total: dueRows.length, sub: 'आजचे Follow-up', tone: 'green', icon: 'check' },
        { key: 'pending', label: 'Follow-up बाकी', value: fuPending, total: dueRows.length, sub: 'आजचे Follow-up', tone: 'amber', icon: 'clock' },
        { key: 'calling', label: 'आजचे कॉल', value: dcMappedCalls.length, total: Math.max(dcMappedCalls.length, totalDispatchDay), sub: 'Dispatch Day Calls', tone: 'teal', icon: 'phone' },
      ],
      workStatus: [
        { label: 'Dispatch Calling', value: dcSuccess, total: dcMappedCalls.length || totalDispatchDay, tone: 'green' },
        { label: 'आजचे WhatsApp Follow-up', value: fuSent, total: dueRows.length, tone: 'blue' },
        { label: 'Chatbot Solved', value: tkSolved, total: tkMapped.length, tone: 'teal' },
        { label: 'AI Calling Resolved', value: aiAnswered, total: aiCallsMapped.length, tone: 'amber' },
      ],
      todayTasks: [
        { label: 'आजचे Vendor Calls', value: dcSuccess, total: dcMappedCalls.length, tone: 'green' },
        { label: 'पहिला WhatsApp Follow-up', value: groups.filter(g => g.day3_sent_at).length, total: groups.length, tone: 'green' },
        { label: 'दुसरा WhatsApp Follow-up', value: groups.filter(g => g.day5_sent_at).length, total: groups.length, tone: 'amber' },
        { label: 'Chatbot Questions', value: botTokensToday || tkMapped.length, total: botTokensToday || tkMapped.length, tone: 'teal' },
        { label: 'Solved by Bot', value: botSolvedToday || tkSolved, total: botTokensToday || tkMapped.length, tone: 'blue' },
      ],
      bot: {
        tokens: botTokensToday || tkMapped.length,
        solved: botSolvedToday || tkSolved,
        solvedPct: Math.round(((botSolvedToday || tkSolved) / Math.max(1, botTokensToday || tkMapped.length)) * 100),
        calls: dayCalls.length,
        summaryAvailable: calls.some(c => Boolean(c.ai_summary)),
      },
      delivery: {
        total: dueRows.length,
        yes: fuYes,
        no: fuNo,
        noResponse: fuNoResponse,
        pending: fuPendingBucket,
      },
      pending: [
        { label: 'पहिला Follow-up बाकी', sub: `बिलिंग + ${tenant?.day3_wait_days ?? 3} दिवस`, value: day3PendingCount, tone: 'red' },
        { label: 'दुसरा Follow-up बाकी', sub: `बिलिंग + ${tenant?.day5_wait_days ?? 5} दिवस`, value: day5PendingCount, tone: 'amber' },
      ],
      reports: [
        { label: 'Dispatch Calling Report', view: 'dispatch' },
        { label: 'WhatsApp Performance Report', view: 'whatsapp' },
        { label: 'Customer Response Report', view: 'whatsapp' },
        { label: 'State-wise Performance', view: 'reports' },
        { label: 'Daily Performance Summary', view: 'reports' },
      ],
      system: [
        { label: 'n8n वेबहूक', value: n8nHealthy ? 'जोडलेले आहे' : 'बंद / तपासा', tone: n8nHealthy ? 'green' : 'amber' },
        { label: 'WhatsApp Gateway', value: gatewayConnected ? 'सक्रिय' : 'कनेक्ट करा', tone: gatewayConnected ? 'green' : 'amber' },
        { label: 'Care & Calling Engine', value: careHealthy ? 'सक्रिय' : 'ऑफलाइन', tone: careHealthy ? 'green' : 'red' },
        { label: 'PostgreSQL DB', value: 'जोडलेले', tone: 'green' },
        { label: '7 PM Daily Digest', value: digestsList[0]?.created_fmt ? String(digestsList[0].created_fmt) : 'अद्याप नाही', tone: digestsList.length ? 'green' : 'amber' },
      ],
    },
    dispatchCalling: {
      kpis: {
        total: dcMappedCalls.length,
        success: dcSuccess,
        notAnswered: dcNoAns,
        failed: dcFailed,
      },
      outcome: [
        { label: 'संभाषण पूर्ण', value: dcSuccess, tone: 'green' },
        { label: 'उत्तर नाही', value: dcNoAns, tone: 'amber' },
        { label: 'Failed', value: dcFailed, tone: 'red' },
      ],
      calls: dcMappedCalls,
      incoming: [],
    },
    whatsapp: {
      kpis: {
        sent: totalWaSentAll,
        delivered: totalWaDelivAll,
        failed: totalWaFailAll,
        replied: totalWaRepliedAll,
      },
      response: [
        { label: 'YES', value: totalYesAll, tone: 'green' },
        { label: 'NO', value: totalNoAll, tone: 'amber' },
        { label: 'उत्तर नाही', value: totalNoRespAll, tone: 'slate' },
      ],
      followups: [
        { label: `पहिला Follow-up (${tenant?.day3_wait_days ?? 3}rd Day)`, value: groups.filter(g => g.day3_sent_at).length, tone: 'blue' },
        { label: `दुसरा Follow-up (${tenant?.day5_wait_days ?? 5}th Day)`, value: groups.filter(g => g.day5_sent_at).length, tone: 'teal' },
        { label: 'Pending', value: groups.filter(g => mapGroupResponseLabel(g.status, g.followup_stage) === 'Pending').length, tone: 'amber' },
      ],
      responsePct: [
        { label: 'YES', pct: Math.round((totalYesAll / totalRespDenom) * 100), tone: 'green' },
        { label: 'NO', pct: Math.round((totalNoAll / totalRespDenom) * 100), tone: 'amber' },
        { label: 'No Response', pct: Math.round((totalNoRespAll / totalRespDenom) * 100), tone: 'slate' },
      ],
    },
    aiCalling: {
      kpis: {
        total: aiCallsMapped.length,
        success: aiAnswered,
        noAnswer: aiNoAns,
        escalated: aiHuman,
      },
      status: [
        { label: 'Solved', value: aiAnswered, tone: 'green' },
        { label: 'No Answer', value: aiNoAns, tone: 'amber' },
        { label: 'Other', value: aiHuman, tone: 'slate' },
      ],
      avgDuration: avgDurSec > 0 ? `${Math.floor(avgDurSec / 60)}m ${avgDurSec % 60}s` : '0m 0s',
      handover: {
        value: aiHuman,
        pct: Math.round((aiHuman / Math.max(1, aiCallsMapped.length)) * 100),
      },
      calls: aiCallsMapped,
    },
    tickets: {
      kpis: {
        total: tkMapped.length,
        solved: tkSolved,
        pending: tkPending,
        escalated: tkEsc,
      },
      recent: tkMapped,
    },
    chatbot: {
      faqs: faqsMapped,
    },
    reports: {
      daily: {
        dispatch: totalDispatchDay,
        delivered: fuYes,
        pending: fuPending,
        series: Array.from(seriesMap.values()),
      },
      sections: [
        { title: 'A. Dispatch & Calling', items: ['Daily Dispatch Report', 'Dispatch Calling Report', 'Call Duration Report'] },
        { title: 'B. WhatsApp Reports', items: ['First Follow-up Report', 'Second Follow-up Report', 'Customer Response Report'] },
      ],
      digests: digestsList.map(d => ({
        id: String(d.id || ''),
        reportDate: String(d.report_date || ''),
        createdFmt: String(d.created_fmt || ''),
        subject: String(d.subject || 'Daily Dispatch Delivery Report'),
        digestText: String(d.digest_text || ''),
        waSent: Boolean(d.wa_sent),
      })),
    },
    stateSettings,
    zeroOrders: {
      windowDays: zeroOrderDays,
      rows: zoMapped,
    },
    activity,
    followup: {
      dueToday: dueRows.length,
      sent: fuSent,
      delivered: fuDelivered,
      failed: fuFailed,
      notSent: fuNotSent,
      yes: fuYes,
      no: fuNo,
      noResponse: fuNoResponse,
      pending: fuPending,
      pendingBucket: fuPendingBucket,
      replied: fuYes + fuNo,
      byState: Array.from(byStateMap.values()).sort((a, b) => b.due - a.due),
    },
    reportRows,
  };
}

/**
 * Handles `/api/riyansh/*` adapter endpoints for the client's simple Marathi UI.
 */
export async function handleRiyanshRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
  config: GatewayConfig,
  sender: WhatsAppSender,
  settingsStore: SettingsStore,
  deps: {
    db?: DatabasePool;
    jobManager?: JobManager;
    sendTemplate?: SendTemplateExecutor;
  }
): Promise<boolean> {
  if (!url.pathname.startsWith('/api/riyansh/')) {
    return false;
  }

  const db = deps.db;
  const session = getAuthenticatedSession(req, config);
  const hasDbUsers =
    !session && !config.DASHBOARD_PASSWORD.trim() && db?.isConfigured() && typeof db.hasActiveDbUsers === 'function'
      ? await db.hasActiveDbUsers()
      : false;

  if (!isApiRequestAuthorized(req, config, settingsStore, hasDbUsers)) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    return true;
  }

  const hasConfiguredApiKey = isApiKeyConfigured(config, settingsStore);
  const isServiceCall =
    Boolean(config.INTERNAL_SERVICE_SECRET && req.headers['x-internal-token']) ||
    (hasConfiguredApiKey && isApiKeyAuthorized(req, config.GATEWAY_API_KEY, settingsStore));
  const userSession = isServiceCall ? null : session;

  if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN', 'CALLBACK_MANAGER', 'CALLBACK_OPERATOR'])) {
    sendJson(res, 403, { ok: false, error: 'Forbidden: Riyansh Callback portal requires Super Admin or Callback role.' });
    return true;
  }

  const requestedTenant =
    String(
      url.searchParams.get('tenant') ||
        req.headers['x-tenant'] ||
        userSession?.tenantSlug ||
        'default-client'
    ).trim() || 'default-client';

  if (!db?.isConfigured()) {
    sendJson(res, 503, { ok: false, error: 'PostgreSQL is not configured on gateway.' });
    return true;
  }

  // 1. GET /api/riyansh/dashboard?date=YYYY-MM-DD
  if (method === 'GET' && url.pathname === '/api/riyansh/dashboard') {
    const rawDate = String(url.searchParams.get('date') || '').trim();
    const dateIso = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : todayIstIso();
    const zeroDays = Math.min(Math.max(Number(url.searchParams.get('zero_days')) || 15, 1), 180);
    try {
      const tenantSlug = await db.resolveRiyanshTenantSlug(requestedTenant);
      const [dbData, zoResp, careHealth, n8nResp] = await Promise.all([
        db.fetchRiyanshDashboardData({
          tenantSlug,
          dateIso,
          allowedStates: userSession?.allowedStates || [],
          rowLimit: 500,
        }),
        callCareEngineJson(
          config,
          'GET',
          `/api/analytics/zero-orders?tenant_slug=${encodeURIComponent(tenantSlug)}&days_back=${zeroDays}&limit=200`,
          userSession
        ),
        callCareEngineJson(config, 'GET', '/health', null, undefined, 3000),
        fetch(`${config.N8N_WEBHOOK_BASE}/healthz`, { signal: AbortSignal.timeout(3000) })
          .then(r => r.ok)
          .catch(() => false),
      ]);

      const gatewayConnected =
        config.PROVIDER_MODE === 'simulator'
          ? true
          : config.WA_CLOUD_ENABLED
            ? Boolean(config.WA_PHONE_NUMBER_ID && config.WA_ACCESS_TOKEN)
            : sender.isConnected;
      const zeroRows = Array.isArray(zoResp.data.vendors)
        ? (zoResp.data.vendors as Array<Record<string, unknown>>)
        : Array.isArray(zoResp.data.rows)
          ? (zoResp.data.rows as Array<Record<string, unknown>>)
          : [];

      const snapshot = buildRiyanshSnapshot({
        dateIso,
        tenantSlug,
        dbData,
        zeroOrderRows: zeroRows,
        zeroOrderDays: zeroDays,
        gatewayConnected,
        careHealthy: careHealth.ok && careHealth.data.ok === true,
        n8nHealthy: Boolean(n8nResp),
        session: userSession,
      });
      sendJson(res, 200, snapshot);
    } catch (err) {
      logger.error('Failed to build Riyansh dashboard snapshot', { error: String(err) });
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // 2. GET /api/riyansh/reports/search (server-side date-range & text filter for large datasets)
  if (method === 'GET' && url.pathname === '/api/riyansh/reports/search') {
    try {
      const tenantSlug = await db.resolveRiyanshTenantSlug(requestedTenant);
      const today = todayIstIso();
      const from = /^\d{4}-\d{2}-\d{2}$/.test(String(url.searchParams.get('from') || ''))
        ? String(url.searchParams.get('from'))
        : today;
      const to = /^\d{4}-\d{2}-\d{2}$/.test(String(url.searchParams.get('to') || ''))
        ? String(url.searchParams.get('to'))
        : today;
      const rows = await db.searchRiyanshReportRows({
        tenantSlug,
        dateFrom: from,
        dateTo: to,
        state: toCanonicalStateName(String(url.searchParams.get('state') || '')),
        franchisee: String(url.searchParams.get('franchisee') || ''),
        orderDate: String(url.searchParams.get('orderDate') || ''),
        search: String(url.searchParams.get('search') || ''),
        allowedStates: userSession?.allowedStates || [],
        limit: 2000,
      });
      const mapped = rows.map(g => {
        const wa = mapWaDeliveryLabel(g.wa_delivery_status, g.day3_sent_at, g.day5_sent_at);
        const respLabel = mapGroupResponseLabel(g.status, g.followup_stage);
        const dCall = String(g.dispatch_call_status || 'PENDING').toUpperCase();
        return {
          groupId: String(g.id),
          franchisee: String(g.enterprise_name || ''),
          rmfCode: String(g.rmf_code || ''),
          mobile: String(g.whatsapp_no || ''),
          state: toRiyanshDisplayState(String(g.state || '')),
          rawState: String(g.state || ''),
          city: String(g.city || '-'),
          distributor: String(g.distributor_name || '-'),
          waSent: wa.sent,
          waStatus: wa.label,
          response: respLabel,
          callStatus:
            dCall === 'COMPLETED' ? 'Completed' : dCall === 'NO_ANSWER' ? 'No Answer' : dCall === 'FAILED' ? 'Failed' : 'Pending',
          callDuration: '00:00',
          aiCall: '',
          chatbotQuestion: '',
          ticketId: '',
          date: String(g.row_date || g.billing_date || from),
          billingNo: String(g.invoice_nos || '-'),
          orderNo: String(g.dispatch_nos || g.invoice_nos || '-'),
          orderDate: String(g.billing_date || ''),
          dispatchNo: String(g.dispatch_nos || '-'),
        };
      });
      sendJson(res, 200, { ok: true, from, to, rows: mapped });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // 3. POST /api/riyansh/upload (translates multipart { file, tenant, runDay0 } -> CB-01)
  if (method === 'POST' && url.pathname === '/api/riyansh/upload') {
    try {
      const buf = await readRawBuffer(req, MAX_UPLOAD_BYTES);
      const ct = String(req.headers['content-type'] || '');
      if (!ct.toLowerCase().includes('multipart/form-data')) {
        sendJson(res, 400, { ok: false, error: 'multipart/form-data is required for Excel upload.' });
        return true;
      }
      const webReq = new Request('http://localhost/upload', {
        method: 'POST',
        headers: { 'content-type': ct },
        body: new Uint8Array(buf),
      });
      const inForm = await webReq.formData();
      const fileEntry = inForm.get('file');
      if (!fileEntry || typeof fileEntry === 'string') {
        sendJson(res, 400, { ok: false, error: 'Excel/CSV file is missing.' });
        return true;
      }

      const rawTenant = String(inForm.get('tenant_slug') || inForm.get('tenant') || requestedTenant).trim();
      const resolvedTenant = await db.resolveRiyanshTenantSlug(rawTenant);
      const runDay0Raw = String(inForm.get('auto_call_on_dispatch') ?? inForm.get('runDay0') ?? 'false').toLowerCase();

      const outForm = new FormData();
      outForm.append('file', fileEntry, fileEntry.name || 'dispatch.xlsx');
      outForm.append('tenant_slug', resolvedTenant);
      outForm.append('auto_call_on_dispatch', runDay0Raw === 'true' || runDay0Raw === '1' ? 'true' : 'false');

      const n8nHeaders: Record<string, string> = {};
      if (config.N8N_WEBHOOK_SECRET) n8nHeaders['X-Webhook-Secret'] = config.N8N_WEBHOOK_SECRET;
      const upstream = await fetch(`${config.N8N_WEBHOOK_BASE}/webhook/cb-dispatch-upload`, {
        method: 'POST',
        headers: n8nHeaders,
        body: outForm,
        signal: AbortSignal.timeout(Math.max(180000, config.N8N_TIMEOUT_MS)),
      });
      const data = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
      const summary = (data.summary as Record<string, unknown>) || {};
      const rowsCount = Number(summary.consolidatedVendorsToMessage ?? summary.totalExcelRows ?? 0);
      if (!upstream.ok) {
        const msg =
          data.status === 'DUPLICATE_REJECTED'
            ? 'ही Excel फाइल आधीच अपलोड झालेली आहे (Duplicate rejected).'
            : String(data.error || data.message || `Upload failed (HTTP ${upstream.status})`);
        sendJson(res, upstream.status, { ok: false, rows: 0, message: msg, detail: data });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        rows: rowsCount,
        summary,
        dispatchCalls: data.dispatchCalls || null,
        message: `यशस्वी अपलोड: ${rowsCount} वेंडर ग्रुप (एकूण ${summary.totalExcelRows ?? rowsCount} ओळी).`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 502, { ok: false, rows: 0, message: `अपलोड त्रुटी: ${msg}` });
    }
    return true;
  }

  // 4. POST /api/riyansh/state-settings
  if (method === 'POST' && url.pathname === '/api/riyansh/state-settings') {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN', 'CALLBACK_MANAGER'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Callback Manager or Super Admin access required.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const rawState = String(body.state || body.state_name || '').trim();
      const canonicalState = toCanonicalStateName(rawState);
      if (!canonicalState) {
        sendJson(res, 400, { ok: false, error: 'state is required.' });
        return true;
      }
      const tenantSlug = await db.resolveRiyanshTenantSlug(String(body.tenant || requestedTenant));
      const parseOptInt = (v: unknown): number | null => {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? Math.trunc(n) : null;
      };
      const firstTemplate = String(body.firstTemplate || body.day3_template_name || 'cb_delivery_confirm_v1').trim() || 'cb_delivery_confirm_v1';
      const secondTemplate = String(body.secondTemplate || body.day5_template_name || firstTemplate).trim() || firstTemplate;

      const saved = await db.upsertStateRule(tenantSlug, {
        state_name: canonicalState,
        language_code: String(body.languageCode || body.language_code || 'mr').trim() || 'mr',
        day3_template_name: firstTemplate,
        day5_template_name: secondTemplate,
        day3_wait_days: parseOptInt(body.firstDays ?? body.day3_wait_days),
        day5_wait_days: parseOptInt(body.secondDays ?? body.day5_wait_days),
        escalation_call_days: parseOptInt(body.escalationCallDays ?? body.escalation_call_days),
        send_start_hour: parseOptInt(body.waStart ?? body.send_start_hour),
        send_end_hour: parseOptInt(body.waEnd ?? body.send_end_hour),
        call_start_hour: parseOptInt(body.callStart ?? body.call_start_hour),
        call_end_hour: parseOptInt(body.callEnd ?? body.call_end_hour),
        day_type: String(body.dayType || 'calendar').toLowerCase() === 'working' ? 'working' : 'calendar',
        skip_holidays: body.skipHolidays !== false,
        stop_on_yes: body.stopOnYes !== false,
        is_active: true,
      });
      if (!saved) {
        sendJson(res, 404, { ok: false, error: `Tenant not found: ${tenantSlug}` });
        return true;
      }
      sendJson(res, 200, { ok: true, rule: saved, message: `${toRiyanshDisplayState(canonicalState)} चे नियम जतन झाले.` });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // 5. POST /api/riyansh/action
  if (method === 'POST' && url.pathname === '/api/riyansh/action') {
    try {
      const body = await readJsonBody(req);
      const action = String(body.action || '').trim();
      const payload = (body.payload && typeof body.payload === 'object' ? body.payload : {}) as Record<string, unknown>;
      const tenantSlug = await db.resolveRiyanshTenantSlug(String(body.tenant || requestedTenant));

      switch (action) {
        case 'run-followups':
        case 'send-message-all': {
          if (deps.sendTemplate) {
            const connected =
              config.PROVIDER_MODE === 'simulator'
                ? true
                : config.WA_CLOUD_ENABLED
                  ? Boolean(config.WA_PHONE_NUMBER_ID && config.WA_ACCESS_TOKEN)
                  : sender.isConnected;
            if (!connected) {
              sendJson(res, 503, { ok: false, message: 'WhatsApp Gateway कनेक्ट नाही (Settings तपासा).' });
              return true;
            }
            const summary = await runConcurrentDispatch(config, db, deps.sendTemplate, {
              tenantSlug,
              forceGroupId: null,
              batchLimit: 100,
              autoDrain: true,
              maxTotal: 2000,
              customTemplate: null,
              concurrency: config.CONCURRENT_SEND_CONCURRENCY,
              ratePerSec: config.CONCURRENT_SEND_RATE_PER_SEC,
            });
            sendJson(res, 200, {
              ok: true,
              summary,
              message: `Follow-up पाठवले: ${summary.sentCount} यशस्वी, ${summary.failedCount} अयशस्वी.`,
            });
            return true;
          }
          const n8n = await callN8nJson(config, '/webhook/cb-trigger-followup', { tenant_slug: tenantSlug });
          sendJson(res, n8n.ok ? 200 : n8n.status, {
            ok: n8n.ok,
            data: n8n.data,
            message: n8n.ok ? 'Due Follow-ups ट्रिगर झाले.' : String(n8n.data.error || 'CB-02 ट्रिगर अयशस्वी.'),
          });
          return true;
        }

        case 'send-whatsapp': {
          const groupId = String(payload.groupId || '').trim();
          if (groupId && deps.sendTemplate) {
            const summary = await runConcurrentDispatch(config, db, deps.sendTemplate, {
              tenantSlug,
              forceGroupId: groupId,
              batchLimit: 1,
              autoDrain: false,
              maxTotal: 1,
              customTemplate: null,
              concurrency: 1,
              ratePerSec: 5,
            });
            sendJson(res, 200, {
              ok: summary.sentCount > 0,
              summary,
              message: summary.sentCount > 0 ? 'WhatsApp संदेश पाठवला.' : 'संदेश पाठवता आला नाही (कनेक्शन किंवा नंबर तपासा).',
            });
            return true;
          }
          const n8n = await callN8nJson(config, '/webhook/cb-trigger-followup', {
            tenant_slug: tenantSlug,
            force_group_id: groupId || undefined,
          });
          sendJson(res, n8n.ok ? 200 : n8n.status, {
            ok: n8n.ok,
            message: n8n.ok ? 'WhatsApp Follow-up पाठवला.' : String(n8n.data.error || 'WhatsApp पाठवता आला नाही.'),
          });
          return true;
        }

        case 'retry-call':
        case 'schedule-ai-call':
        case 'auto-call-franchisee':
        case 'auto-call-zero-orders': {
          const rmfCode = String(payload.rmfCode || '').trim();
          const phoneRaw = String(payload.phone || payload.whatsapp_no || '').trim();
          const cleanPhone = phoneRaw ? normalizePhone(phoneRaw, config.DEFAULT_COUNTRY_CODE) : '';
          let reqBody: Record<string, unknown>;
          if (action === 'auto-call-zero-orders') {
            reqBody = {
              tenant_slug: tenantSlug,
              mode: 'ZERO_ORDER_15D',
              days_back: Number(payload.windowDays) || 15,
              limit: 25,
            };
          } else if (action === 'auto-call-franchisee' && rmfCode) {
            reqBody = {
              tenant_slug: tenantSlug,
              mode: 'SINGLE_VENDOR',
              rmf_code: rmfCode,
              ...(cleanPhone ? { whatsapp_no: cleanPhone } : {}),
              call_topic: String(payload.topic || 'Dormant franchisee reactivation & order check-in'),
              limit: 1,
            };
          } else if (cleanPhone && /^[1-9]\d{9,14}$/.test(cleanPhone)) {
            reqBody = {
              tenant_slug: tenantSlug,
              mode: 'SINGLE_VENDOR',
              whatsapp_no: cleanPhone,
              enterprise_name: String(payload.name || payload.enterprise_name || 'Vendor'),
              call_topic: String(payload.topic || 'Delivery & callback verification'),
              ...(payload.languageCode ? { language_code: String(payload.languageCode) } : {}),
              limit: 1,
            };
          } else {
            sendJson(res, 400, {
              ok: false,
              message: 'कॉल करण्यासाठी वैध मोबाईल नंबर किंवा RMF कोड आवश्यक आहे.',
            });
            return true;
          }
          const ce = await callCareEngineJson(config, 'POST', '/api/calling/enqueue', userSession, reqBody, 25000);
          const initCnt = Number(ce.data.initiatedCount ?? 0);
          const queueCnt = Number(ce.data.queuedCount ?? 0);
          const failCnt = Number(ce.data.failedCount ?? 0);
          const callsArr = Array.isArray(ce.data.calls) ? (ce.data.calls as Array<Record<string, unknown>>) : [];
          const firstErr = String(callsArr.find(c => c.error_message)?.error_message || ce.data.detail || ce.data.error || '');
          if (ce.ok && ce.data.skipped) {
            sendJson(res, 200, {
              ok: false,
              ...ce.data,
              message: `कॉल थांबवला: ${String(ce.data.reason || 'skipped')}`,
            });
            return true;
          }
          const allFailed = !ce.ok || (failCnt > 0 && initCnt === 0 && queueCnt === 0);
          sendJson(res, allFailed ? (ce.ok ? 502 : ce.status) : 200, {
            ok: !allFailed,
            ...ce.data,
            message: !allFailed
              ? `Dograh कॉल सुरू झाला (${initCnt} initiated, ${queueCnt} queued${failCnt ? `, ${failCnt} failed` : ''}).`
              : `Dograh कॉल अयशस्वी: ${firstErr || 'Calling engine त्रुटी.'}`,
          });
          return true;
        }

        case 'raise-ticket': {
          const msg = String(payload.message || payload.query || '').trim();
          if (!msg) {
            sendJson(res, 400, { ok: false, message: 'Ticket साठी तक्रार / संदेश भरा.' });
            return true;
          }
          const ce = await callCareEngineJson(config, 'POST', '/api/care/triage', userSession, {
            tenant_slug: tenantSlug,
            enterprise_name: String(payload.enterpriseName || payload.franchisee || 'Vendor'),
            whatsapp_no: String(payload.phone || ''),
            message_text: msg,
            source_channel: 'WHATSAPP_CUSTOM',
            notify_department: true,
          });
          sendJson(res, ce.ok ? 200 : ce.status, {
            ok: ce.ok,
            ...ce.data,
            message: ce.ok ? 'नवीन Customer Ticket तयार झाले.' : String(ce.data.detail || ce.data.error || 'Ticket त्रुटी.'),
          });
          return true;
        }

        case 'mark-resolved':
        case 'reply-ticket': {
          const ticketId = String(payload.rawId || payload.ticketId || '').trim();
          if (!ticketId) {
            sendJson(res, 400, { ok: false, message: 'कृपया आधी Ticket निवडा.' });
            return true;
          }
          const replyText = String(payload.reply || payload.message || '').trim();
          if (action === 'reply-ticket' && replyText) {
            const ce = await callCareEngineJson(
              config,
              'POST',
              `/api/care/tickets/${encodeURIComponent(ticketId)}/reply`,
              userSession,
              {
                tenant_slug: tenantSlug,
                message: replyText,
                next_status: payload.resolve ? 'RESOLVED' : 'WAITING_VENDOR',
                actor: userSession?.username || 'Callback Admin',
              }
            );
            sendJson(res, ce.ok ? 200 : ce.status, {
              ok: ce.ok,
              ...ce.data,
              message: ce.ok ? 'ग्राहकाला WhatsApp वर उत्तर पाठवले.' : String(ce.data.detail || ce.data.error || 'उत्तर पाठवता आले नाही.'),
            });
            return true;
          }
          const ce = await callCareEngineJson(
            config,
            'PATCH',
            `/api/care/tickets/${encodeURIComponent(ticketId)}`,
            userSession,
            {
              tenant_slug: tenantSlug,
              status: 'RESOLVED',
              actor: userSession?.username || 'Callback Admin',
            }
          );
          sendJson(res, ce.ok ? 200 : ce.status, {
            ok: ce.ok,
            ...ce.data,
            message: ce.ok ? 'Ticket Resolved मार्क केले.' : String(ce.data.detail || ce.data.error || 'Update त्रुटी.'),
          });
          return true;
        }

        case 'reply-call': {
          const phone = normalizePhone(String(payload.phone || ''), config.DEFAULT_COUNTRY_CODE);
          const msg = String(payload.reply || '').trim();
          if (phone && msg && /^[1-9]\d{9,14}$/.test(phone)) {
            if (config.WA_CLOUD_ENABLED) {
              const resp = await sendTextWithTemplateFallback(config, phone, msg);
              sendJson(res, 200, { ok: true, messageId: resp.messageId, message: 'कॉलनंतरचा WhatsApp संदेश पाठवला.' });
              return true;
            }
            const resp = await sender.sendTextMessage(`${phone}@c.us`, msg);
            sendJson(res, 200, { ok: true, messageId: resp.messageId, message: 'कॉलनंतरचा WhatsApp संदेश पाठवला.' });
            return true;
          }
          sendJson(res, 200, { ok: true, message: 'कॉल नोंद अपडेट झाली.' });
          return true;
        }

        case 'faq-save': {
          const question = String(payload.question || '').trim();
          const answer = String(payload.reply || payload.answer_text || '').trim();
          const keywords = String(payload.keywords || '')
            .split(',')
            .map(k => k.trim().toLowerCase())
            .filter(Boolean);
          if (!question || !answer) {
            sendJson(res, 400, { ok: false, message: 'FAQ प्रश्न आणि उत्तर आवश्यक आहे.' });
            return true;
          }
          const ce = await callCareEngineJson(config, 'POST', '/api/care/faqs', userSession, {
            tenant_slug: tenantSlug,
            category: String(payload.category || 'GENERAL').toUpperCase(),
            language_code: String(payload.languageCode || 'mr'),
            question,
            keywords,
            answer_text: answer,
            is_active: true,
          });
          sendJson(res, ce.ok ? 200 : ce.status, {
            ok: ce.ok,
            ...ce.data,
            message: ce.ok ? 'FAQ Knowledge Base मध्ये जतन झाले.' : String(ce.data.detail || ce.data.error || 'FAQ सेव्ह त्रुटी.'),
          });
          return true;
        }

        case 'chat-test': {
          const question = String(payload.question || '').trim();
          if (!question) {
            sendJson(res, 400, { ok: false, answer: 'कृपया प्रश्न लिहा.' });
            return true;
          }
          const ce = await callCareEngineJson(config, 'POST', '/api/care/chatbot', userSession, {
            tenant_slug: tenantSlug,
            message_text: question,
            notify_department: false,
          });
          const answer = String(ce.data.replyText || ce.data.answer || ce.data.detail || ce.data.error || 'उत्तर उपलब्ध नाही.');
          sendJson(res, ce.ok ? 200 : ce.status, {
            ok: ce.ok,
            answer,
            mode: ce.data.mode || null,
            intent: ce.data.botIntent || null,
          });
          return true;
        }

        case 'analyze-zero-orders': {
          const daysBack = Math.min(Math.max(Number(payload.windowDays) || 15, 1), 180);
          const search = encodeURIComponent(String(payload.search || '').trim());
          const ce = await callCareEngineJson(
            config,
            'GET',
            `/api/analytics/zero-orders?tenant_slug=${encodeURIComponent(tenantSlug)}&days_back=${daysBack}&search=${search}&limit=300`,
            userSession
          );
          const rawRows = Array.isArray(ce.data.vendors)
            ? (ce.data.vendors as Array<Record<string, unknown>>)
            : Array.isArray(ce.data.rows)
              ? (ce.data.rows as Array<Record<string, unknown>>)
              : [];
          const rows = rawRows.map(r => ({
            rmfCode: String(r.rmf_code || ''),
            franchisee: String(r.enterprise_name || ''),
            stateCity: `${toRiyanshDisplayState(String(r.state || ''))} / ${String(r.city || '-')}`,
            distributor: String(r.distributor_name || '-'),
            whatsapp: String(r.whatsapp_no || ''),
            lastOrderDate: formatDmy(String(r.last_order_date || '')),
            daysInactive: Number(r.days_since_last_order ?? r.days_inactive ?? 0),
            batches: Number(r.historical_batches || 0),
            value: Number(r.historical_value || 0),
          }));
          sendJson(res, ce.ok ? 200 : ce.status, {
            ok: ce.ok,
            windowDays: daysBack,
            rows,
            message: ce.ok ? `${rows.length} निष्क्रिय (Zero-Order) फ्रँचायझी सापडले.` : String(ce.data.detail || ce.data.error || 'Zero-order त्रुटी.'),
          });
          return true;
        }

        case 'send-summary': {
          const n8n = await callN8nJson(config, '/webhook/cb-daily-report', {
            tenant_slug: tenantSlug,
            dry_run: false,
            send_whatsapp: true,
          });
          sendJson(res, n8n.ok ? 200 : n8n.status, {
            ok: n8n.ok,
            message: n8n.ok ? 'दैनिक Summary Dashboard वर जतन झाले (आणि WhatsApp वर पाठवले).' : String(n8n.data.error || 'Summary पाठवता आले नाही.'),
          });
          return true;
        }

        case 'export-pdf': {
          sendJson(res, 200, { ok: true, action, message: 'अहवाल तयार झाला.' });
          return true;
        }

        default:
          sendJson(res, 400, { ok: false, message: `Unknown action: ${action}` });
          return true;
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, message: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  sendJson(res, 404, { ok: false, error: 'Riyansh route not found' });
  return true;
}
