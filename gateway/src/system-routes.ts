import type * as http from 'node:http';
import type { GatewayConfig } from './types.ts';
import type { WhatsAppSender } from './baileys-client.ts';
import type { RecoveryJournal } from './journal.ts';
import type { SettingsStore } from './settings-store.ts';
import { isApiKeyConfigured, isApiRequestAuthorized } from './auth.ts';
import { logger } from './logger.ts';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const PROXY_TIMEOUT_MS = 180000;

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
  settingsStore: SettingsStore
): Promise<boolean> {
  if (!url.pathname.startsWith('/api/system/')) {
    return false;
  }

  if (!isApiRequestAuthorized(req, config, settingsStore)) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid API key.' });
    return true;
  }

  if (method === 'GET' && url.pathname === '/api/system/health') {
    const n8nBase = config.N8N_WEBHOOK_BASE;
    const connected = config.WA_CLOUD_ENABLED
      ? Boolean(config.WA_PHONE_NUMBER_ID && config.WA_ACCESS_TOKEN)
      : sender.isConnected;

    const [healthz, ...webhooks] = await Promise.all([
      checkN8nHealthz(n8nBase),
      checkWebhookRegistered(n8nBase, 'CB-01', '/webhook/cb-dispatch-upload'),
      checkWebhookRegistered(n8nBase, 'CB-02', '/webhook/cb-trigger-followup'),
      checkWebhookRegistered(n8nBase, 'CB-03', getCb03WebhookPath(config)),
      checkWebhookRegistered(n8nBase, 'CB-04', '/webhook/cb-daily-report'),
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
        pendingJournalRecords: journal.getPendingCount(),
        uptimeSeconds: Math.floor(process.uptime()),
      },
      n8nBase,
      n8nHealthy: healthz.healthy,
      n8nStatus: healthz.status,
      ...(healthz.error ? { n8nError: healthz.error } : {}),
      webhooks,
    });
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

  sendJson(res, 404, { ok: false, error: 'System route not found' });
  return true;
}
