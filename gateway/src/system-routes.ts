import type * as http from 'node:http';
import type { GatewayConfig } from './types.ts';
import type { WhatsAppSender } from './baileys-client.ts';
import type { RecoveryJournal } from './journal.ts';
import type { SettingsStore } from './settings-store.ts';
import type { DatabasePool } from './db.ts';
import type { JobManager } from './jobs.ts';
import { runConcurrentDispatch, type SendTemplateExecutor } from './dispatcher.ts';
import { replayPendingJournal } from './forwarder.ts';
import { isApiKeyConfigured, isApiRequestAuthorized } from './auth.ts';
import { logger } from './logger.ts';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const PROXY_TIMEOUT_MS = 180000;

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
  targetPathWithQuery: string
): Promise<void> {
  const careBase = config.CARE_ENGINE_URL;
  if (!careBase) {
    sendJson(res, 503, { ok: false, error: 'CARE_ENGINE_URL is not configured on gateway.' });
    return;
  }
  const targetUrl = `${careBase}${targetPathWithQuery}`;
  try {
    const hasBody = method === 'POST' || method === 'PATCH' || method === 'PUT';
    const rawBuffer = hasBody ? await readRawBodyBuffer(req, 5 * 1024 * 1024) : Buffer.alloc(0);
    const upstream = await fetch(targetUrl, {
      method,
      headers: hasBody ? { 'Content-Type': 'application/json' } : undefined,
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
  preserveBinary = false
): Promise<void> {
  const targetUrl = `${config.N8N_WEBHOOK_BASE}${targetPath}`;
  try {
    const rawBuffer = await readRawBodyBuffer(req);
    const headers: Record<string, string> = {};
    const incomingContentType = req.headers['content-type'];
    if (typeof incomingContentType === 'string' && incomingContentType.trim()) {
      headers['Content-Type'] = incomingContentType;
    } else if (!preserveBinary) {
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
 * workflows (CB-01..CB-04) and health checks can be operated from one port.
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

  if (!isApiRequestAuthorized(req, config, settingsStore)) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid API key.' });
    return true;
  }

  const db = deps?.db;
  const jobManager = deps?.jobManager;
  const sendTemplate = deps?.sendTemplate;

  if (method === 'GET' && url.pathname === '/api/system/health') {
    const n8nBase = config.N8N_WEBHOOK_BASE;
    const connected =
      config.PROVIDER_MODE === 'simulator'
        ? true
        : config.WA_CLOUD_ENABLED
          ? Boolean(config.WA_PHONE_NUMBER_ID && config.WA_ACCESS_TOKEN)
          : sender.isConnected;

    const [healthz, dbConnected, careHealth, ...webhooks] = await Promise.all([
      checkN8nHealthz(n8nBase),
      db ? db.ping() : Promise.resolve(false),
      checkCareHealth(config.CARE_ENGINE_URL),
      checkWebhookRegistered(n8nBase, 'CB-01', '/webhook/cb-dispatch-upload'),
      checkWebhookRegistered(n8nBase, 'CB-02', '/webhook/cb-trigger-followup'),
      checkWebhookRegistered(n8nBase, 'CB-03', getCb03WebhookPath(config)),
      checkWebhookRegistered(n8nBase, 'CB-04', '/webhook/cb-daily-report'),
      checkWebhookRegistered(n8nBase, 'CB-05', '/webhook/cb-client-settings'),
    ]);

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
        send_start_hour: parseOptInt(body.send_start_hour),
        send_end_hour: parseOptInt(body.send_end_hour),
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

  // Recovery Journal inspection & manual replay
  if (method === 'GET' && url.pathname === '/api/system/journal') {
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
      const exportParams = {
        tenantSlug: String(body.tenant_slug || 'default-client').trim() || 'default-client',
        daysBack: Math.min(Math.max(Number(body.days_back) || 60, 1), 365),
        statusFilter: String(body.status_filter ?? body.status ?? 'ALL').trim().toUpperCase() || 'ALL',
        stateFilter: String(body.state_filter ?? body.state ?? 'ALL').trim() || 'ALL',
        cityFilter: String(body.city_filter ?? body.city ?? 'ALL').trim() || 'ALL',
        courierFilter: String(body.courier_filter ?? body.courier ?? 'ALL').trim() || 'ALL',
        stageFilter: String(body.stage_filter ?? body.stage ?? 'ALL').trim().toUpperCase() || 'ALL',
        waStatusFilter: String(body.wa_status_filter ?? body.wa_status ?? 'ALL').trim().toUpperCase() || 'ALL',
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
    sendJson(res, 200, { ok: true, jobs: jobManager ? jobManager.listJobs() : [] });
    return true;
  }

  const jobMatch = url.pathname.match(/^\/api\/system\/jobs\/([^/]+)$/);
  if (method === 'GET' && jobMatch) {
    const id = decodeURIComponent(jobMatch[1] || '');
    const job = jobManager ? jobManager.getJob(id) : null;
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
    await proxyToN8n(req, res, config, '/webhook/cb-daily-report', false);
    return true;
  }

  if (method === 'POST' && url.pathname === '/api/system/settings') {
    await proxyToN8n(req, res, config, '/webhook/cb-client-settings', false);
    return true;
  }

  // Customer Care (Module 2), Calling Agent (Module 1B) & Zero-Order Analytics -> Python FastAPI care-engine
  if (url.pathname.startsWith('/api/system/care/') || url.pathname === '/api/system/care/tickets') {
    const suffix = url.pathname.replace(/^\/api\/system\/care/, '/api/care');
    await proxyToCareEngine(req, res, config, method, `${suffix}${url.search}`);
    return true;
  }

  if (url.pathname.startsWith('/api/system/calling/') || url.pathname === '/api/system/calling/logs') {
    const suffix = url.pathname.replace(/^\/api\/system\/calling/, '/api/calling');
    await proxyToCareEngine(req, res, config, method, `${suffix}${url.search}`);
    return true;
  }

  if (method === 'GET' && url.pathname === '/api/system/analytics/zero-orders') {
    await proxyToCareEngine(req, res, config, 'GET', `/api/analytics/zero-orders${url.search}`);
    return true;
  }

  sendJson(res, 404, { ok: false, error: 'System route not found' });
  return true;
}
