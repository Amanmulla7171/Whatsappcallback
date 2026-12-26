import type * as http from 'node:http';
import type { AuthenticatedUserSession, GatewayConfig } from './types.ts';
import type { WhatsAppSender } from './baileys-client.ts';
import type { RecoveryJournal } from './journal.ts';
import type { SettingsStore } from './settings-store.ts';
import type { DatabasePool } from './db.ts';
import type { JobManager } from './jobs.ts';
import { runConcurrentDispatch, type SendTemplateExecutor } from './dispatcher.ts';
import { replayPendingJournal } from './forwarder.ts';
import {
  enforceStateFilter,
  getAuthenticatedSession,
  hashPassword,
  isApiKeyAuthorized,
  isApiKeyConfigured,
  isApiRequestAuthorized,
  isRoleAllowed,
} from './auth.ts';
import { normalizePhone } from './phone.ts';
import { logger } from './logger.ts';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const PROXY_TIMEOUT_MS = 180000;
type HealthProbeResult = [
  Awaited<ReturnType<typeof checkN8nHealthz>>,
  boolean,
  Awaited<ReturnType<typeof checkCareHealth>>,
  ...WebhookCheckResult[],
];
const inflightHealthProbes = new Map<string, Promise<HealthProbeResult>>();

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readRawBodyBuffer(req, 5 * 1024 * 1024);
  const raw = buf.toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export interface WebhookCheckResult {
  workflow: string;
  path: string;
  reachable: boolean;
  registered: boolean;
  status: number;
  error?: string;
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function readRawBodyBuffer(req: http.IncomingMessage, maxBytes = MAX_UPLOAD_BYTES): Promise<Buffer> {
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

function getCb03WebhookPath(config: GatewayConfig): string {
  try {
    const parsed = new URL(config.N8N_REPLY_WEBHOOK_URL);
    return parsed.pathname || '/webhook/cb-whatsapp-reply';
  } catch {
    return '/webhook/cb-whatsapp-reply';
  }
}

/**
 * Probes an n8n POST webhook using GET so we verify whether the workflow is
 * active & registered in n8n without triggering workflow execution.
 */
async function checkWebhookRegistered(
  n8nBase: string,
  workflow: string,
  webhookPath: string
): Promise<WebhookCheckResult> {
  const targetUrl = `${n8nBase}${webhookPath}`;
  try {
    const resp = await fetch(targetUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(4000),
    });
    const text = await resp.text().catch(() => '');
    const isRegisteredPostOnly =
      resp.status === 404 && text.toLowerCase().includes('not registered for get');
    const registered = resp.ok || isRegisteredPostOnly;

    return {
      workflow,
      path: webhookPath,
      reachable: true,
      registered,
      status: resp.status,
      ...(registered ? {} : { error: text.slice(0, 220) || `HTTP ${resp.status}` }),
    };
  } catch (err) {
    return {
      workflow,
      path: webhookPath,
      reachable: false,
      registered: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkN8nHealthz(n8nBase: string): Promise<{ healthy: boolean; status: number; error?: string }> {
  try {
    const resp = await fetch(`${n8nBase}/healthz`, {
      method: 'GET',
      signal: AbortSignal.timeout(4000),
    });
    return { healthy: resp.ok, status: resp.status };
  } catch (err) {
    return {
      healthy: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkCareHealth(careUrl: string): Promise<Record<string, unknown>> {
  if (!careUrl) {
    return { configured: false, healthy: false };
  }
  try {
    const resp = await fetch(`${careUrl}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(4000),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      configured: true,
      healthy: resp.ok && data.ok === true,
      ...data,
    };
  } catch (err) {
    return {
      configured: true,
      healthy: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function proxyToCareEngine(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: GatewayConfig,
  method: string,
  targetPathWithQuery: string,
  session?: AuthenticatedUserSession | null,
  overrideBody?: Buffer
): Promise<void> {
  const careBase = config.CARE_ENGINE_URL;
  if (!careBase) {
    sendJson(res, 503, { ok: false, error: 'CARE_ENGINE_URL is not configured on gateway.' });
    return;
  }
  const targetUrl = `${careBase}${targetPathWithQuery}`;
  try {
    const hasBody = method === 'POST' || method === 'PATCH' || method === 'PUT';
    const rawBuffer = hasBody
      ? (overrideBody ?? (await readRawBodyBuffer(req, 5 * 1024 * 1024)))
      : Buffer.alloc(0);
    const headers: Record<string, string> = {};
    if (hasBody) headers['Content-Type'] = 'application/json';
    if (config.INTERNAL_SERVICE_SECRET) {
      headers['X-Internal-Token'] = config.INTERNAL_SERVICE_SECRET;
    }
    if (session) {
      headers['X-User-Role'] = session.role;
      headers['X-User-Name'] = session.username;
      if (session.allowedStates.length > 0) {
        headers['X-Allowed-States'] = session.allowedStates.join(',');
      }
    }
    const upstream = await fetch(targetUrl, {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      ...(hasBody ? { body: new Uint8Array(rawBuffer.length ? rawBuffer : Buffer.from('{}')) } : {}),
      signal: AbortSignal.timeout(30000),
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
    });
    res.end(buf);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Proxy to care-engine failed', { targetUrl, error: msg });
    sendJson(res, 502, { ok: false, error: `care-engine unavailable: ${msg}` });
  }
}

async function proxyToN8n(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: GatewayConfig,
  targetPath: string,
  preserveBinary = false,
  overrideBody?: Buffer
): Promise<void> {
  const targetUrl = `${config.N8N_WEBHOOK_BASE}${targetPath}`;
  try {
    const rawBuffer = overrideBody ?? (await readRawBodyBuffer(req));
    const headers: Record<string, string> = {};
    const incomingContentType = req.headers['content-type'];
    if (typeof incomingContentType === 'string' && incomingContentType.trim() && !overrideBody) {
      headers['Content-Type'] = incomingContentType;
    } else if (!preserveBinary || overrideBody) {
      headers['Content-Type'] = 'application/json';
    }

    if (config.N8N_WEBHOOK_SECRET) {
      headers['X-Webhook-Secret'] = config.N8N_WEBHOOK_SECRET;
    }

    const bodyToSend =
      !preserveBinary && rawBuffer.length === 0 ? Buffer.from('{}', 'utf8') : rawBuffer;

    const upstream = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: new Uint8Array(bodyToSend),
      signal: AbortSignal.timeout(Math.max(PROXY_TIMEOUT_MS, config.N8N_TIMEOUT_MS)),
    });

    const responseText = await upstream.text();
    const upstreamType = upstream.headers.get('content-type') || 'application/json; charset=utf-8';
    res.writeHead(upstream.status, { 'Content-Type': upstreamType });
    res.end(responseText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Unified system proxy to n8n failed', { targetUrl, error: msg });
    sendJson(res, 502, { ok: false, targetUrl, error: msg });
  }
}

/**
 * Handles `/api/system/*` unified control plane routes on the gateway so n8n
 * workflows (CB-01..CB-06) and health checks can be operated from one port.
 */
export async function handleSystemRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
  config: GatewayConfig,
  sender: WhatsAppSender,
  journal: RecoveryJournal,
  settingsStore: SettingsStore,
  deps?: {
    db?: DatabasePool;
    jobManager?: JobManager;
    sendTemplate?: SendTemplateExecutor;
  }
): Promise<boolean> {
  if (!url.pathname.startsWith('/api/system/')) {
    return false;
  }

  const db = deps?.db;
  const jobManager = deps?.jobManager;
  const sendTemplate = deps?.sendTemplate;

  const session = getAuthenticatedSession(req, config);
  const hasDbUsers =
    !session && !config.DASHBOARD_PASSWORD.trim() && db?.isConfigured() && typeof db.hasActiveDbUsers === 'function'
      ? await db.hasActiveDbUsers()
      : false;

  if (!isApiRequestAuthorized(req, config, settingsStore, hasDbUsers)) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid API key.' });
    return true;
  }

  const hasConfiguredApiKey = isApiKeyConfigured(config, settingsStore);
  const hasInternalHeader = Boolean(config.INTERNAL_SERVICE_SECRET && req.headers['x-internal-token']);
  const isServiceCall =
    hasInternalHeader ||
    (hasConfiguredApiKey && isApiKeyAuthorized(req, config.GATEWAY_API_KEY, settingsStore));
  const userSession = isServiceCall ? null : session;

  if (method === 'GET' && url.pathname === '/api/system/health') {
    const n8nBase = config.N8N_WEBHOOK_BASE;
    const connected =
      config.PROVIDER_MODE === 'simulator'
        ? true
        : config.WA_CLOUD_ENABLED
          ? Boolean(config.WA_PHONE_NUMBER_ID && config.WA_ACCESS_TOKEN)
          : sender.isConnected;

    const cb03Path = getCb03WebhookPath(config);
    const probeKey = `${n8nBase}|${config.CARE_ENGINE_URL || ''}|${cb03Path}`;
    let probePromise = inflightHealthProbes.get(probeKey);
    if (!probePromise) {
      probePromise = Promise.all([
        checkN8nHealthz(n8nBase),
        db ? db.ping() : Promise.resolve(false),
        checkCareHealth(config.CARE_ENGINE_URL),
        checkWebhookRegistered(n8nBase, 'CB-01', '/webhook/cb-dispatch-upload'),
        checkWebhookRegistered(n8nBase, 'CB-02', '/webhook/cb-trigger-followup'),
        checkWebhookRegistered(n8nBase, 'CB-03', cb03Path),
        checkWebhookRegistered(n8nBase, 'CB-04', '/webhook/cb-daily-report'),
        checkWebhookRegistered(n8nBase, 'CB-05', '/webhook/cb-client-settings'),
        checkWebhookRegistered(n8nBase, 'CB-07', '/webhook/cb-payment-upload'),
        checkWebhookRegistered(n8nBase, 'CB-08', '/webhook/cb-payment-dispatch'),
      ]).finally(() => {
        inflightHealthProbes.delete(probeKey);
      }) as Promise<HealthProbeResult>;
      inflightHealthProbes.set(probeKey, probePromise);
    }
    const [healthz, dbConnected, careHealth, ...webhooks] = await probePromise;

    sendJson(res, 200, {
      ok: true,
      gateway: {
        port: config.PORT,
        connected,
        provider: config.PROVIDER_MODE,
        userPhone: sender.userPhone,
        apiKeyRequired: isApiKeyConfigured(config, settingsStore),
        activeApiKeysCount:
          settingsStore.getActiveKeyCount() + (config.GATEWAY_API_KEY.trim() ? 1 : 0),
        pendingJournalRecords: journal.getPendingCount() + journal.getPendingStatusCount(),
        uptimeSeconds: Math.floor(process.uptime()),
      },
      database: {
        configured: Boolean(db?.isConfigured()),
        connected: dbConnected,
      },
      careEngine: careHealth,
      journal: {
        pendingReplies: journal.getPendingCount(),
        pendingStatuses: journal.getPendingStatusCount(),
      },
      n8nBase,
      n8nHealthy: healthz.healthy,
      n8nStatus: healthz.status,
      ...(healthz.error ? { n8nError: healthz.error } : {}),
      webhooks,
    });
    return true;
  }

  // State & Language Callback Rules CRUD (cb_state_rules)
  if (method === 'GET' && url.pathname === '/api/system/state-rules') {
    if (!db?.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
      return true;
    }
    try {
      const tenantSlug = (url.searchParams.get('tenant_slug') || 'default-client').trim() || 'default-client';
      const rules = await db.listStateRules(tenantSlug);
      sendJson(res, 200, { ok: true, tenant_slug: tenantSlug, rules });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === 'POST' && url.pathname === '/api/system/state-rules') {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN', 'CALLBACK_MANAGER'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Callback Manager or Super Admin access required.' });
      return true;
    }
    if (!db?.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const tenantSlug = String(body.tenant_slug || 'default-client').trim() || 'default-client';
      const stateName = String(body.state_name || '').trim();
      const languageCode = String(body.language_code || 'en').trim() || 'en';
      const day3Tpl = String(body.day3_template_name || 'cb_delivery_confirm_v1').trim() || 'cb_delivery_confirm_v1';
      const day5Tpl = String(body.day5_template_name || day3Tpl).trim() || day3Tpl;
      if (!stateName) {
        sendJson(res, 400, { ok: false, error: 'state_name is required.' });
        return true;
      }
      const parseOptInt = (v: unknown): number | null => {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? Math.trunc(n) : null;
      };
      const rule = await db.upsertStateRule(tenantSlug, {
        state_name: stateName,
        language_code: languageCode,
        day3_template_name: day3Tpl,
        day5_template_name: day5Tpl,
        day3_wait_days: parseOptInt(body.day3_wait_days),
        day5_wait_days: parseOptInt(body.day5_wait_days),
        escalation_call_days: parseOptInt(body.escalation_call_days),
        send_start_hour: parseOptInt(body.send_start_hour),
        send_end_hour: parseOptInt(body.send_end_hour),
        call_start_hour: parseOptInt(body.call_start_hour),
        call_end_hour: parseOptInt(body.call_end_hour),
        is_active: body.is_active !== false,
      });
      if (!rule) {
        sendJson(res, 404, { ok: false, error: `Tenant not found: ${tenantSlug}` });
        return true;
      }
      sendJson(res, 200, { ok: true, rule });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const stateRuleDeleteMatch = url.pathname.match(/^\/api\/system\/state-rules\/([^/]+)$/);
  if (method === 'DELETE' && stateRuleDeleteMatch) {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN', 'CALLBACK_MANAGER'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Callback Manager or Super Admin access required.' });
      return true;
    }
    if (!db?.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
      return true;
    }
    try {
      const ruleId = decodeURIComponent(stateRuleDeleteMatch[1] || '');
      const tenantSlug = (url.searchParams.get('tenant_slug') || 'default-client').trim() || 'default-client';
      const deleted = await db.deleteStateRule(tenantSlug, ruleId);
      sendJson(res, deleted ? 200 : 404, { ok: deleted, id: ruleId });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // Team Logins / RBAC User Management (SUPER_ADMIN only)
  if (url.pathname === '/api/system/users' || url.pathname.startsWith('/api/system/users/')) {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Super Admin access required to manage team logins.' });
      return true;
    }
    if (!db?.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
      return true;
    }
    if (method === 'GET' && url.pathname === '/api/system/users') {
      const tenantSlug = (url.searchParams.get('tenant_slug') || 'default-client').trim() || 'default-client';
      const users = await db.listUsers(tenantSlug);
      sendJson(res, 200, { ok: true, users });
      return true;
    }
    if (method === 'POST' && url.pathname === '/api/system/users') {
      try {
        const body = await readJsonBody(req);
        const tenantSlug = String(body.tenant_slug || 'default-client').trim() || 'default-client';
        const username = String(body.username || '').trim().toLowerCase();
        const fullName = String(body.full_name || username).trim() || username;
        const password = String(body.password || '');
        const roleRaw = String(body.role || 'CALLBACK_OPERATOR').trim().toUpperCase();
        const allowedRoles = [
          'SUPER_ADMIN',
          'CALLBACK_MANAGER',
          'CALLBACK_OPERATOR',
          'CARE_MANAGER',
          'CARE_AGENT',
          'ACCOUNTS_MANAGER',
          'ACCOUNTS_EXEC',
        ];
        const assignedDeptRaw = String(body.assigned_department || 'ALL').trim().toUpperCase() || 'ALL';
        const allowedDepts = ['ALL', 'LOGISTICS', 'WAREHOUSE', 'ACCOUNTS', 'SUPPORT'];
        const assignedDept = allowedDepts.includes(assignedDeptRaw) ? assignedDeptRaw : 'ALL';
        if (!username || !/^[a-z0-9_.-]{3,40}$/.test(username)) {
          sendJson(res, 400, { ok: false, error: 'Username must be 3-40 lowercase characters (a-z, 0-9, _, ., -).' });
          return true;
        }
        if (!allowedRoles.includes(roleRaw)) {
          sendJson(res, 400, { ok: false, error: 'Invalid role specified.' });
          return true;
        }
        const existing = await db.findUserByUsername(username).catch(() => null);
        if (!existing && password.length < 6) {
          sendJson(res, 400, { ok: false, error: 'Password of at least 6 characters is required for new users.' });
          return true;
        }
        if (password && password.length < 6) {
          sendJson(res, 400, { ok: false, error: 'Updated password must be at least 6 characters.' });
          return true;
        }
        const allowedStates = Array.isArray(body.allowed_states)
          ? body.allowed_states.map(s => String(s).trim()).filter(Boolean)
          : String(body.allowed_states || '')
              .split(',')
              .map(s => s.trim())
              .filter(Boolean);

        const user = await db.upsertUser(tenantSlug, {
          username,
          full_name: fullName,
          ...(password ? { password_hash: hashPassword(password) } : {}),
          role: roleRaw as
            | 'SUPER_ADMIN'
            | 'CALLBACK_MANAGER'
            | 'CALLBACK_OPERATOR'
            | 'CARE_MANAGER'
            | 'CARE_AGENT'
            | 'ACCOUNTS_MANAGER'
            | 'ACCOUNTS_EXEC',
          allowed_states: allowedStates,
          assigned_department: assignedDept,
          is_active: body.is_active !== false,
        });
        if (!user) {
          sendJson(res, 404, { ok: false, error: `Tenant not found: ${tenantSlug}` });
          return true;
        }
        sendJson(res, 200, { ok: true, user });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    const delUserMatch = url.pathname.match(/^\/api\/system\/users\/([^/]+)$/);
    if (method === 'DELETE' && delUserMatch) {
      const userId = decodeURIComponent(delUserMatch[1] || '');
      const tenantSlug = (url.searchParams.get('tenant_slug') || 'default-client').trim() || 'default-client';
      const deleted = await db.deleteUser(tenantSlug, userId);
      sendJson(res, deleted ? 200 : 404, { ok: deleted, id: userId });
      return true;
    }
  }

  // Vendor Batch Detail Drawer, Inline Phone Fix & Manual Status Override
  const groupDetailMatch = url.pathname.match(/^\/api\/system\/groups\/([^/]+)\/detail$/);
  if (method === 'GET' && groupDetailMatch) {
    if (!db?.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
      return true;
    }
    try {
      const groupId = decodeURIComponent(groupDetailMatch[1] || '');
      const tenantSlug = (url.searchParams.get('tenant_slug') || 'default-client').trim() || 'default-client';
      const detail = await db.getVendorGroupDetail(tenantSlug, groupId, userSession?.allowedStates || []);
      if (!detail) {
        sendJson(res, 404, { ok: false, error: 'Vendor group not found or outside your state access.' });
        return true;
      }
      sendJson(res, 200, { ok: true, ...detail });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const groupPhoneMatch = url.pathname.match(/^\/api\/system\/groups\/([^/]+)\/phone$/);
  if ((method === 'PATCH' || method === 'POST') && groupPhoneMatch) {
    if (!db?.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
      return true;
    }
    try {
      const groupId = decodeURIComponent(groupPhoneMatch[1] || '');
      const body = await readJsonBody(req);
      const tenantSlug = String(body.tenant_slug || 'default-client').trim() || 'default-client';
      const cleanPhone = normalizePhone(String(body.whatsapp_no || body.phone || ''), config.DEFAULT_COUNTRY_CODE);
      if (!/^[1-9]\d{10,14}$/.test(cleanPhone)) {
        sendJson(res, 400, { ok: false, error: 'Valid 10-15 digit WhatsApp phone number is required.' });
        return true;
      }
      const updated = await db.updateVendorGroupPhone(tenantSlug, groupId, cleanPhone, userSession?.allowedStates || []);
      if (!updated) {
        sendJson(res, 404, { ok: false, error: 'Vendor group not found or outside your state access.' });
        return true;
      }
      sendJson(res, 200, { ok: true, group: updated });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const groupStatusMatch = url.pathname.match(/^\/api\/system\/groups\/([^/]+)\/status$/);
  if ((method === 'PATCH' || method === 'POST') && groupStatusMatch) {
    if (!db?.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
      return true;
    }
    try {
      const groupId = decodeURIComponent(groupStatusMatch[1] || '');
      const body = await readJsonBody(req);
      const tenantSlug = String(body.tenant_slug || 'default-client').trim() || 'default-client';
      const nextStatus = String(body.status || '').trim().toUpperCase();
      if (!['PENDING', 'YES', 'NO', 'PARTIAL_ISSUE', 'NO_REPLY'].includes(nextStatus)) {
        sendJson(res, 400, { ok: false, error: 'Invalid status value.' });
        return true;
      }
      const note = String(body.note || '').trim().slice(0, 240);
      const actor = userSession?.username || 'Callback Operator';
      const updated = await db.updateVendorGroupStatus(
        tenantSlug,
        groupId,
        nextStatus,
        note,
        actor,
        userSession?.allowedStates || []
      );
      if (!updated) {
        sendJson(res, 404, { ok: false, error: 'Vendor group not found or outside your state access.' });
        return true;
      }
      sendJson(res, 200, { ok: true, group: updated });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // Dashboard Daily Digest Feed (replaces SMTP email reports)
  if (method === 'GET' && url.pathname === '/api/system/reports/digests') {
    if (!db?.isConfigured()) {
      sendJson(res, 200, { ok: true, digests: [] });
      return true;
    }
    const tenantSlug = (url.searchParams.get('tenant_slug') || 'default-client').trim() || 'default-client';
    const digests = await db.listDailyReports(tenantSlug, 15);
    sendJson(res, 200, { ok: true, digests });
    return true;
  }

  // Dedicated state-aware NO_REPLY transition (decoupled from CB-04 daily report)
  if (method === 'POST' && url.pathname === '/api/system/escalations/run') {
    if (!db?.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const tenantSlug = String(body.tenant_slug || 'default-client').trim() || 'default-client';
      const out = await db.processNoReplyEscalations(tenantSlug);
      sendJson(res, 200, { ok: true, ...out });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // Recovery Journal inspection & manual replay
  if (method === 'GET' && url.pathname === '/api/system/journal') {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Super Admin access required.' });
      return true;
    }
    const records = await journal.readPendingRecords();
    sendJson(res, 200, {
      ok: true,
      pendingReplies: journal.getPendingCount(),
      pendingStatuses: journal.getPendingStatusCount(),
      recentReplies: records.slice(0, 20).map(r => ({
        messageId: r.event.messageId,
        from: r.event.from,
        failedAt: r.failedAt,
        retryAttempts: r.retryAttempts,
        lastError: r.lastError,
      })),
    });
    return true;
  }

  if (method === 'POST' && url.pathname === '/api/system/journal/replay') {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Super Admin access required.' });
      return true;
    }
    const result = await replayPendingJournal(config, journal);
    sendJson(res, 200, {
      ok: true,
      ...result,
      pendingReplies: journal.getPendingCount(),
      pendingStatuses: journal.getPendingStatusCount(),
    });
    return true;
  }

  // High-throughput Concurrent Batch Dispatcher (sync or async background job)
  if (method === 'POST' && url.pathname === '/api/system/dispatch/run') {
    if (!db?.isConfigured() || !sendTemplate) {
      sendJson(res, 503, {
        ok: false,
        error: 'Concurrent dispatcher requires POSTGRES_HOST / DATABASE_URL on gateway.',
      });
      return true;
    }

    const connected =
      config.PROVIDER_MODE === 'simulator'
        ? true
        : config.WA_CLOUD_ENABLED
          ? Boolean(config.WA_PHONE_NUMBER_ID && config.WA_ACCESS_TOKEN)
          : sender.isConnected;
    if (!connected) {
      sendJson(res, 503, { ok: false, status: 'ABORTED', reason: 'GATEWAY_NOT_CONNECTED' });
      return true;
    }

    try {
      const body = await readJsonBody(req);
      const opts = {
        tenantSlug: String(body.tenant_slug || 'default-client').trim() || 'default-client',
        forceGroupId: body.force_group_id ? String(body.force_group_id).trim() : null,
        batchLimit: Number(body.batch_limit) || 100,
        autoDrain: body.auto_drain !== false,
        maxTotal: Number(body.max_total) || 5000,
        customTemplate: typeof body.custom_template === 'string' ? body.custom_template : null,
        concurrency: Number(body.concurrency) || config.CONCURRENT_SEND_CONCURRENCY,
        ratePerSec: Number(body.rate_per_sec) || config.CONCURRENT_SEND_RATE_PER_SEC,
      };

      if (body.async === true && jobManager) {
        const job = jobManager.startJob(
          'dispatch',
          { claimedTotal: 0, processedCount: 0, sentCount: 0, failedCount: 0, batchesCompleted: 0 },
          ctx =>
            runConcurrentDispatch(config, db, sendTemplate, {
              ...opts,
              onProgress: p => ctx.updateProgress(p),
            })
        );
        sendJson(res, 202, { ok: true, async: true, jobId: job.id, job });
        return true;
      }

      const summary = await runConcurrentDispatch(config, db, sendTemplate, opts);
      sendJson(res, 200, { ok: true, ...summary });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // Async Background Filtered Excel Export Job (up to 50,000 rows)
  if (method === 'POST' && url.pathname === '/api/system/report/export-job') {
    if (!db?.isConfigured() || !jobManager) {
      sendJson(res, 503, { ok: false, error: 'Background export requires PostgreSQL pool on gateway.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const requestedState = String(body.state_filter ?? body.state ?? 'ALL').trim() || 'ALL';
      const exportParams = {
        tenantSlug: String(body.tenant_slug || 'default-client').trim() || 'default-client',
        daysBack: Math.min(Math.max(Number(body.days_back) || 60, 1), 365),
        statusFilter: String(body.status_filter ?? body.status ?? 'ALL').trim().toUpperCase() || 'ALL',
        stateFilter: enforceStateFilter(requestedState, userSession),
        cityFilter: String(body.city_filter ?? body.city ?? 'ALL').trim() || 'ALL',
        courierFilter: String(body.courier_filter ?? body.courier ?? 'ALL').trim() || 'ALL',
        stageFilter: String(body.stage_filter ?? body.stage ?? 'ALL').trim().toUpperCase() || 'ALL',
        waStatusFilter: String(body.wa_status_filter ?? body.wa_status ?? 'ALL').trim().toUpperCase() || 'ALL',
        dispatchCallFilter: String(body.dispatch_call_filter ?? 'ALL').trim().toUpperCase() || 'ALL',
        escalationCallFilter: String(body.escalation_call_filter ?? 'ALL').trim().toUpperCase() || 'ALL',
        allowedStates: userSession?.allowedStates || [],
        dateFrom: /^\d{4}-\d{2}-\d{2}$/.test(String(body.date_from || '').trim()) ? String(body.date_from).trim() : null,
        dateTo: /^\d{4}-\d{2}-\d{2}$/.test(String(body.date_to || '').trim()) ? String(body.date_to).trim() : null,
        search: String(body.search || '').trim(),
        exportLimit: Math.min(Math.max(Number(body.export_limit) || 50000, 1), 50000),
      };

      const job = jobManager.startJob('export', { stage: 'querying_postgres' }, async ctx => {
        const data = await db.fetchFilteredExportRows(exportParams);
        ctx.updateProgress({
          stage: 'ready',
          vendorsCount: data.summaryVendors.length,
          itemsCount: data.excelRows.length,
        });
        return data;
      });

      sendJson(res, 202, { ok: true, async: true, jobId: job.id, job });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (method === 'GET' && url.pathname === '/api/system/jobs') {
    const jobs = jobManager ? await jobManager.listJobsAsync() : [];
    sendJson(res, 200, { ok: true, jobs });
    return true;
  }

  const jobMatch = url.pathname.match(/^\/api\/system\/jobs\/([^/]+)$/);
  if (method === 'GET' && jobMatch) {
    const id = decodeURIComponent(jobMatch[1] || '');
    const job = jobManager ? await jobManager.getJobAsync(id) : null;
    if (!job) {
      sendJson(res, 404, { ok: false, error: 'Job not found' });
      return true;
    }
    sendJson(res, 200, { ok: true, job });
    return true;
  }

  if (method === 'POST' && url.pathname === '/api/system/upload') {
    await proxyToN8n(req, res, config, '/webhook/cb-dispatch-upload', true);
    return true;
  }

  if (method === 'POST' && url.pathname === '/api/system/followup/trigger') {
    await proxyToN8n(req, res, config, '/webhook/cb-trigger-followup', false);
    return true;
  }

  if (method === 'POST' && url.pathname === '/api/system/report/daily') {
    if (userSession && userSession.allowedStates.length > 0) {
      const body = await readJsonBody(req);
      body.state_filter = enforceStateFilter(String(body.state_filter ?? body.state ?? 'ALL'), userSession);
      await proxyToN8n(req, res, config, '/webhook/cb-daily-report', false, Buffer.from(JSON.stringify(body), 'utf8'));
      return true;
    }
    await proxyToN8n(req, res, config, '/webhook/cb-daily-report', false);
    return true;
  }

  if (method === 'POST' && url.pathname === '/api/system/settings') {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN', 'CALLBACK_MANAGER'])) {
      const peek = await readJsonBody(req);
      if (String(peek.action || 'get').toLowerCase() === 'save') {
        sendJson(res, 403, { ok: false, error: 'Forbidden: Callback Manager or Super Admin required to change settings.' });
        return true;
      }
      await proxyToN8n(req, res, config, '/webhook/cb-client-settings', false, Buffer.from(JSON.stringify(peek), 'utf8'));
      return true;
    }
    await proxyToN8n(req, res, config, '/webhook/cb-client-settings', false);
    return true;
  }

  // WhatsApp FAQ Knowledge Base & Self-Serve Chatbot -> available to Callback & Care roles
  if (url.pathname.startsWith('/api/system/faqs') || url.pathname === '/api/system/chatbot') {
    const suffix = url.pathname === '/api/system/chatbot'
      ? '/api/care/chatbot'
      : url.pathname.replace(/^\/api\/system\/faqs/, '/api/care/faqs');
    await proxyToCareEngine(req, res, config, method, `${suffix}${url.search}`, userSession);
    return true;
  }

  // Industry Reporting & Analytics Aggregator (Executive, Courier, State, Care SLA, FAQ Deflection, Calling)
  if (method === 'GET' && url.pathname === '/api/system/reports/analytics') {
    if (!db?.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
      return true;
    }
    try {
      const tenantSlug = (url.searchParams.get('tenant_slug') || 'default-client').trim() || 'default-client';
      const analytics = await db.fetchIndustryReportAnalytics({
        tenantSlug,
        daysBack: Math.min(Math.max(Number(url.searchParams.get('days_back')) || 60, 1), 365),
        statusFilter: (url.searchParams.get('status') || 'ALL').trim().toUpperCase(),
        stateFilter: enforceStateFilter((url.searchParams.get('state') || 'ALL').trim(), userSession),
        cityFilter: (url.searchParams.get('city') || 'ALL').trim() || 'ALL',
        courierFilter: (url.searchParams.get('courier') || 'ALL').trim() || 'ALL',
        stageFilter: (url.searchParams.get('stage') || 'ALL').trim().toUpperCase(),
        waStatusFilter: (url.searchParams.get('wa_status') || 'ALL').trim().toUpperCase(),
        dispatchCallFilter: (url.searchParams.get('dispatch_call') || 'ALL').trim().toUpperCase(),
        escalationCallFilter: (url.searchParams.get('escalation_call') || 'ALL').trim().toUpperCase(),
        allowedStates: userSession?.allowedStates || [],
        dateFrom: /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('date_from') || '')
          ? String(url.searchParams.get('date_from'))
          : null,
        dateTo: /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('date_to') || '')
          ? String(url.searchParams.get('date_to'))
          : null,
        search: (url.searchParams.get('search') || '').trim(),
        exportLimit: 25000,
      });
      sendJson(res, 200, analytics);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // Customer Care (Module 2) -> Super Admin, Care Manager, Care Agent, or Callback Manager (plus GET ticket visibility)
  if (url.pathname.startsWith('/api/system/care/') || url.pathname === '/api/system/care/tickets') {
    if (
      userSession &&
      method !== 'GET' &&
      !isRoleAllowed(userSession, ['SUPER_ADMIN', 'CARE_MANAGER', 'CARE_AGENT', 'CALLBACK_MANAGER'])
    ) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Customer Care write access denied.' });
      return true;
    }
    const suffix = url.pathname.replace(/^\/api\/system\/care/, '/api/care');
    await proxyToCareEngine(req, res, config, method, `${suffix}${url.search}`, userSession);
    return true;
  }

  if (url.pathname.startsWith('/api/system/calling/') || url.pathname === '/api/system/calling/logs') {
    if (
      url.pathname === '/api/system/calling/config' &&
      method !== 'GET' &&
      userSession &&
      !isRoleAllowed(userSession, ['SUPER_ADMIN'])
    ) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Super Admin required for Dograh endpoint config.' });
      return true;
    }
    if (url.pathname === '/api/system/calling/enqueue' && method === 'POST') {
      const body = await readJsonBody(req);
      if (
        userSession &&
        ['CALLBACK_MANAGER', 'CALLBACK_OPERATOR'].includes(userSession.role) &&
        String(body.mode || '').toUpperCase() === 'ZERO_ORDER_15D'
      ) {
        sendJson(res, 403, { ok: false, error: 'Forbidden: 15-Day Zero-Order campaign is restricted to Super Admin.' });
        return true;
      }
      if (userSession && userSession.allowedStates.length > 0) {
        body.state_filter = enforceStateFilter(String(body.state_filter || 'ALL'), userSession);
      }
      const suffix = url.pathname.replace(/^\/api\/system\/calling/, '/api/calling');
      await proxyToCareEngine(
        req,
        res,
        config,
        method,
        `${suffix}${url.search}`,
        userSession,
        Buffer.from(JSON.stringify(body), 'utf8')
      );
      return true;
    }
    const suffix = url.pathname.replace(/^\/api\/system\/calling/, '/api/calling');
    await proxyToCareEngine(req, res, config, method, `${suffix}${url.search}`, userSession);
    return true;
  }

  if (method === 'GET' && url.pathname === '/api/system/analytics/zero-orders') {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Zero-Order retention module is restricted to Super Admin.' });
      return true;
    }
    await proxyToCareEngine(req, res, config, 'GET', `/api/analytics/zero-orders${url.search}`, userSession);
    return true;
  }

  // Product Go-Live Readiness Checklist & 1-Click Self-Test
  if (method === 'GET' && url.pathname === '/api/system/readiness') {
    const tenantSlug = (url.searchParams.get('tenant_slug') || 'default-client').trim() || 'default-client';
    const n8nBase = config.N8N_WEBHOOK_BASE;
    const [healthz, dbSummary, careHealth, ...webhooks] = await Promise.all([
      checkN8nHealthz(n8nBase),
      db?.isConfigured() ? db.getReadinessSummary(tenantSlug).catch(() => ({ tenantExists: false })) : Promise.resolve({ tenantExists: false }),
      checkCareHealth(config.CARE_ENGINE_URL),
      checkWebhookRegistered(n8nBase, 'CB-01', '/webhook/cb-dispatch-upload'),
      checkWebhookRegistered(n8nBase, 'CB-02', '/webhook/cb-trigger-followup'),
      checkWebhookRegistered(n8nBase, 'CB-03', getCb03WebhookPath(config)),
      checkWebhookRegistered(n8nBase, 'CB-04', '/webhook/cb-daily-report'),
      checkWebhookRegistered(n8nBase, 'CB-05', '/webhook/cb-client-settings'),
      checkWebhookRegistered(n8nBase, 'CB-07', '/webhook/cb-payment-upload'),
      checkWebhookRegistered(n8nBase, 'CB-08', '/webhook/cb-payment-dispatch'),
    ]);

    const waConnected =
      config.PROVIDER_MODE === 'simulator'
        ? true
        : config.WA_CLOUD_ENABLED
          ? Boolean(config.WA_PHONE_NUMBER_ID && config.WA_ACCESS_TOKEN)
          : sender.isConnected;
    const securityWarnings: string[] = [];
    if (!config.DASHBOARD_PASSWORD || config.DASHBOARD_PASSWORD === 'admin123') {
      securityWarnings.push('Default DASHBOARD_PASSWORD in use');
    }
    if (!config.INTERNAL_SERVICE_SECRET || config.INTERNAL_SERVICE_SECRET === 'cb_internal_service_2026') {
      securityWarnings.push('Default INTERNAL_SERVICE_SECRET in use');
    }
    const dbRec = dbSummary as Record<string, unknown>;
    const registeredCount = webhooks.filter(w => w.registered).length;
    const checks = [
      { key: 'database', label: 'PostgreSQL & v8 Schema', ok: Boolean(dbRec.tenantExists), detail: `${Array.isArray(dbRec.migrations) ? dbRec.migrations.length : 0} migrations` },
      { key: 'care_engine', label: 'Care & Calling Engine', ok: Boolean(careHealth.healthy), detail: String(careHealth.llmModel || 'unreachable') },
      { key: 'n8n_webhooks', label: 'n8n Automations (CB-01..08)', ok: healthz.healthy && registeredCount >= 6, detail: `${registeredCount}/${webhooks.length} registered` },
      { key: 'whatsapp', label: `WhatsApp (${config.PROVIDER_MODE})`, ok: waConnected, detail: waConnected ? 'Ready' : 'Configure Cloud API / QR' },
      { key: 'state_rules', label: 'State & Language Rules', ok: Number(dbRec.activeStateRules || 0) > 0, detail: `${dbRec.activeStateRules || 0} active rules` },
      { key: 'dept_users', label: 'Department RBAC Logins', ok: Number(dbRec.activeUsersCount || 0) > 0, detail: `${dbRec.activeUsersCount || 0} active accounts` },
      { key: 'security', label: 'Production Secrets Hardened', ok: securityWarnings.length === 0, detail: securityWarnings.length ? securityWarnings.join('; ') : 'Strong credentials set' },
    ];
    sendJson(res, 200, {
      ok: true,
      readyScore: `${checks.filter(c => c.ok).length}/${checks.length}`,
      fastPathEnabled: config.FEATURE_FAST_PATH_REPLIES,
      journalBacklog: journal.getPendingCount() + journal.getPendingStatusCount(),
      checks,
      webhooks,
      dbSummary: dbRec,
    });
    return true;
  }

  if (method === 'POST' && url.pathname === '/api/system/self-test') {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Super Admin access required.' });
      return true;
    }
    const tenantSlug = (url.searchParams.get('tenant_slug') || 'default-client').trim() || 'default-client';
    const probeCare = async (p: string): Promise<{ ok: boolean; status: number }> => {
      if (!config.CARE_ENGINE_URL) return { ok: false, status: 0 };
      try {
        const headers: Record<string, string> = {};
        if (config.INTERNAL_SERVICE_SECRET) headers['X-Internal-Token'] = config.INTERNAL_SERVICE_SECRET;
        const r = await fetch(`${config.CARE_ENGINE_URL}${p}`, { headers, signal: AbortSignal.timeout(6000) });
        return { ok: r.ok, status: r.status };
      } catch {
        return { ok: false, status: 0 };
      }
    };
    const [dbPing, n8nHz, careHz, faqChk, payChk, callChk] = await Promise.all([
      db?.isConfigured() ? db.ping() : Promise.resolve(false),
      checkN8nHealthz(config.N8N_WEBHOOK_BASE),
      probeCare('/health'),
      probeCare(`/api/care/faqs?tenant_slug=${encodeURIComponent(tenantSlug)}`),
      probeCare(`/api/payments/config?tenant_slug=${encodeURIComponent(tenantSlug)}`),
      probeCare(`/api/calling/config?tenant_slug=${encodeURIComponent(tenantSlug)}`),
    ]);
    const results = [
      { suite: 'Postgres Pool', passed: dbPing },
      { suite: 'n8n Engine', passed: n8nHz.healthy },
      { suite: 'Care Engine /health', passed: careHz.ok },
      { suite: 'Care FAQ Endpoint', passed: faqChk.ok },
      { suite: 'Payments Config Endpoint', passed: payChk.ok },
      { suite: 'Calling Config Endpoint', passed: callChk.ok },
    ];
    sendJson(res, 200, {
      ok: results.every(r => r.passed),
      passedCount: results.filter(r => r.passed).length,
      totalCount: results.length,
      results,
    });
    return true;
  }

  // White-Label Tenant Branding (GET for all authenticated portals, PATCH for SUPER_ADMIN)
  if (url.pathname === '/api/system/branding') {
    const tenantSlug = (url.searchParams.get('tenant_slug') || userSession?.tenantSlug || 'default-client').trim() || 'default-client';
    if (method === 'GET') {
      const branding = db?.isConfigured()
        ? await db.getTenantBranding(tenantSlug).catch(() => null)
        : null;
      sendJson(res, 200, {
        ok: true,
        branding: branding || {
          tenant_slug: tenantSlug,
          brand_name: 'CB Ops Suite',
          brand_short_code: 'CB',
          support_email: '',
          onboarding_completed: false,
        },
      });
      return true;
    }
    if (method === 'PATCH' || method === 'POST') {
      if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN'])) {
        sendJson(res, 403, { ok: false, error: 'Forbidden: Super Admin access required.' });
        return true;
      }
      if (!db?.isConfigured()) {
        sendJson(res, 503, { ok: false, error: 'Database pool not configured on gateway.' });
        return true;
      }
      const body = await readJsonBody(req);
      const updated = await db.upsertTenantBranding(String(body.tenant_slug || tenantSlug), {
        brand_name: typeof body.brand_name === 'string' ? body.brand_name : undefined,
        brand_short_code: typeof body.brand_short_code === 'string' ? body.brand_short_code : undefined,
        support_email: typeof body.support_email === 'string' ? body.support_email : undefined,
        onboarding_completed: typeof body.onboarding_completed === 'boolean' ? body.onboarding_completed : undefined,
      });
      if (!updated) {
        sendJson(res, 404, { ok: false, error: `Tenant not found: ${tenantSlug}` });
        return true;
      }
      sendJson(res, 200, { ok: true, branding: updated });
      return true;
    }
  }

  // WhatsApp Cloud Media Binary Proxy (for damaged box photos, POD PDFs, payment proofs)
  const mediaMatch = url.pathname.match(/^\/api\/system\/whatsapp\/media\/([^/]+)$/);
  if (method === 'GET' && mediaMatch) {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN', 'CARE_MANAGER', 'CARE_AGENT', 'ACCOUNTS_MANAGER', 'ACCOUNTS_EXEC'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Care or Accounts portal access required.' });
      return true;
    }
    const mediaId = decodeURIComponent(mediaMatch[1] || '');
    try {
      const { fetchCloudMediaStream } = await import('./cloud-api.ts');
      const media = await fetchCloudMediaStream(config, mediaId);
      res.writeHead(200, {
        'Content-Type': media.contentType,
        'Cache-Control': 'private, max-age=300',
      });
      res.end(media.buffer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, msg.includes('Invalid') ? 400 : 502, { ok: false, error: msg });
    }
    return true;
  }

  // Module 3: Payment Collection & Accounts Department Routes
  if (url.pathname.startsWith('/api/system/payments/') || url.pathname === '/api/system/payments') {
    if (userSession && !isRoleAllowed(userSession, ['SUPER_ADMIN', 'ACCOUNTS_MANAGER', 'ACCOUNTS_EXEC'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Accounts / Payment portal access required.' });
      return true;
    }
    if (method === 'POST' && url.pathname === '/api/system/payments/upload') {
      await proxyToN8n(req, res, config, '/webhook/cb-payment-upload', true);
      return true;
    }
    if (method === 'POST' && url.pathname === '/api/system/payments/dispatch') {
      await proxyToN8n(req, res, config, '/webhook/cb-payment-dispatch', false);
      return true;
    }
    if (
      url.pathname === '/api/system/payments/config' &&
      method !== 'GET' &&
      userSession &&
      !isRoleAllowed(userSession, ['SUPER_ADMIN', 'ACCOUNTS_MANAGER'])
    ) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Accounts Manager or Super Admin required.' });
      return true;
    }
    if (url.pathname === '/api/system/payments/enqueue-calls' && method === 'POST') {
      const body = await readJsonBody(req);
      if (userSession && userSession.allowedStates.length > 0) {
        body.state_filter = enforceStateFilter(String(body.state_filter || 'ALL'), userSession);
      }
      await proxyToCareEngine(
        req,
        res,
        config,
        'POST',
        `/api/payments/enqueue-calls${url.search}`,
        userSession,
        Buffer.from(JSON.stringify(body), 'utf8')
      );
      return true;
    }
    const suffix = url.pathname.replace(/^\/api\/system\/payments/, '/api/payments');
    await proxyToCareEngine(req, res, config, method, `${suffix}${url.search}`, userSession);
    return true;
  }

  sendJson(res, 404, { ok: false, error: 'System route not found' });
  return true;
}
