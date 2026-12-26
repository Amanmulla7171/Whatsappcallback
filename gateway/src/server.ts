import * as http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CbReplyEvent,
  GatewayConfig,
  GatewayMetrics,
  InteractiveButtonInput,
  ProviderMode,
  TemplateButtonInput,
} from './types.ts';
import type { WhatsAppSender } from './baileys-client.ts';
import type { RecoveryJournal } from './journal.ts';
import {
  extractCloudApiReplyEvents,
  extractCloudApiStatusEvents,
  sendInteractiveButtonsViaCloudApi,
  sendTemplateViaCloudApi,
  sendTextWithTemplateFallback,
  verifyMetaSignature,
  type TemplateFallbackOption,
} from './cloud-api.ts';
import {
  enqueueInboundReplyForward,
  forwardReplyToN8n,
  forwardStatusToN8n,
  pipelineHealth,
} from './forwarder.ts';
import {
  normalizePhone,
  renderTemplateFallbackText,
  toCanonicalChatId,
} from './phone.ts';
import {
  createAuthCookieHeader,
  createLogoutCookieHeader,
  createUserAuthCookieHeader,
  getAuthenticatedSession,
  getSessionSigningKey,
  hashPassword,
  isApiKeyConfigured,
  isApiRequestAuthorized,
  isDashboardAuthenticated,
  isHttpsRequest,
  isRoleAllowed,
  verifyPasswordHash,
} from './auth.ts';
import { SettingsStore } from './settings-store.ts';
import { DatabasePool } from './db.ts';
import { JobManager } from './jobs.ts';
import type { SendTemplateExecutor } from './dispatcher.ts';
import {
  renderApiKeysPageHtml,
  renderControlPlanePageHtml,
  renderDashboardHtml,
  renderLoginPage,
} from './ui.ts';
import { handleSystemRoutes } from './system-routes.ts';
import { handleRiyanshRoutes } from './riyansh-routes.ts';
import { logger } from './logger.ts';

const MAX_BODY_BYTES = 5 * 1024 * 1024;

function readRawBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const buf = await readRawBuffer(req);
  return buf.toString('utf8');
}

async function serveStaticFile(
  res: http.ServerResponse,
  filePath: string,
  contentType: string
): Promise<boolean> {
  try {
    const content = await fs.promises.readFile(filePath);
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(content);
    return true;
  } catch {
    return false;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function isGatewayConnected(config: GatewayConfig, sender: WhatsAppSender): boolean {
  if (config.PROVIDER_MODE === 'simulator') return true;
  if (config.WA_CLOUD_ENABLED) {
    return Boolean(config.WA_PHONE_NUMBER_ID && config.WA_ACCESS_TOKEN);
  }
  return sender.isConnected;
}

function mapTemplateButtonsToInteractive(buttons: TemplateButtonInput[]): InteractiveButtonInput[] {
  return buttons.slice(0, 3).map((b, idx) => {
    const p = String(b.payload || '');
    let title = p;
    if (/^CB_YES/i.test(p)) title = '1 - Yes, Arrived';
    else if (/^CB_NO/i.test(p)) title = '2 - No, Not Arrived';
    else if (!title) title = `Option ${idx + 1}`;
    return { id: p, title };
  });
}

function recordAndSendSimulatedMessage(
  config: GatewayConfig,
  sender: WhatsAppSender,
  metrics: GatewayMetrics,
  target: string,
  text: string,
  buttons: InteractiveButtonInput[],
  templateName?: string
): Record<string, unknown> {
  const to = normalizePhone(target, config.DEFAULT_COUNTRY_CODE);
  const chatId = toCanonicalChatId(to, config.DEFAULT_COUNTRY_CODE);
  const messageId = `sim_out_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

  metrics.outboundSent++;
  sender.recordActivity({
    id: messageId,
    direction: 'outbound',
    timestamp: new Date().toISOString(),
    peer: chatId,
    preview: text.length > 90 ? `${text.slice(0, 90)}...` : text,
    fullText: text,
    ...(buttons.length > 0 ? { buttons } : {}),
    ...(templateName ? { templateName } : {}),
    status: 'sent',
  });

  // Notify CB-03 status tracking webhook non-blockingly so delivery receipts work in simulator tests
  forwardStatusToN8n(
    {
      wamid: messageId,
      status: 'delivered',
      recipient: to,
      timestamp: new Date().toISOString(),
    },
    config
  ).catch(err => logger.debug('Simulated status forward failed', { error: String(err) }));

  return {
    sent: true,
    simulated: true,
    messageId,
    to,
    chatId,
    provider: 'simulator',
    buttons,
    buttonsMode: buttons.length > 0 ? 'simulated_interactive' : 'none',
    ...(templateName ? { templateName } : {}),
  };
}

export function createHttpServer(
  config: GatewayConfig,
  sender: WhatsAppSender,
  journal: RecoveryJournal,
  metrics: GatewayMetrics,
  settingsStore: SettingsStore = new SettingsStore(config.JOURNAL_DIR, config),
  db: DatabasePool = new DatabasePool(config),
  jobManager: JobManager = new JobManager()
): http.Server {
  const envDeptAdmins: Array<{
    username: string;
    password: string;
    fullName: string;
    role: 'CALLBACK_MANAGER' | 'CARE_MANAGER' | 'ACCOUNTS_MANAGER';
    dept: string;
    homePath: string;
  }> = [
    {
      username: config.CALLBACK_ADMIN_USERNAME || 'callback_admin',
      password: config.CALLBACK_ADMIN_PASSWORD.trim(),
      fullName: 'Callback Department Lead',
      role: 'CALLBACK_MANAGER',
      dept: 'ALL',
      homePath: '/callback',
    },
    {
      username: config.CARE_ADMIN_USERNAME || 'care_admin',
      password: config.CARE_ADMIN_PASSWORD.trim(),
      fullName: 'Customer Care Admin',
      role: 'CARE_MANAGER',
      dept: 'SUPPORT',
      homePath: '/care',
    },
    {
      username: config.PAYMENT_ADMIN_USERNAME || 'payment_admin',
      password: config.PAYMENT_ADMIN_PASSWORD.trim(),
      fullName: 'Payment & Accounts Admin',
      role: 'ACCOUNTS_MANAGER',
      dept: 'ACCOUNTS',
      homePath: '/payments',
    },
  ];

  if (db.isConfigured()) {
    if (typeof db.upsertBackgroundJob === 'function') {
      jobManager.attachPersistence({
        upsertJob: job => db.upsertBackgroundJob(job),
        getJob: typeof db.getBackgroundJob === 'function' ? id => db.getBackgroundJob(id) : undefined,
        listJobs: typeof db.listBackgroundJobs === 'function' ? () => db.listBackgroundJobs() : undefined,
      });
    }
    for (const adm of envDeptAdmins) {
      if (adm.password) {
        db.ensureSeedUser('default-client', adm.username, adm.fullName, hashPassword(adm.password), adm.role).catch(err =>
          logger.debug(`Deferred ${adm.role} user seed`, { error: String(err) })
        );
      }
    }
  }

  if (process.env.NODE_ENV === 'production') {
    if (!config.DASHBOARD_PASSWORD || config.DASHBOARD_PASSWORD === 'admin123') {
      logger.warn('SECURITY: DASHBOARD_PASSWORD is empty or default ("admin123") in production.');
    }
    if (!config.INTERNAL_SERVICE_SECRET || config.INTERNAL_SERVICE_SECRET === 'cb_internal_service_2026') {
      logger.warn('SECURITY: INTERNAL_SERVICE_SECRET is using default value in production.');
    }
  }

  const executeOutboundTemplate: SendTemplateExecutor = async ({
    phone,
    templateName,
    languageCode,
    params,
    buttons,
    fallbackText,
  }) => {
    if (config.PROVIDER_MODE === 'simulator') {
      const rendered = renderTemplateFallbackText(templateName, params, fallbackText);
      const interactiveBtns = mapTemplateButtonsToInteractive(buttons);
      const res = recordAndSendSimulatedMessage(
        config,
        sender,
        metrics,
        phone,
        rendered,
        interactiveBtns,
        templateName
      );
      return {
        sent: true,
        messageId: String(res.messageId),
        provider: 'simulator',
      };
    }

    if (config.WA_CLOUD_ENABLED) {
      const result = await sendTemplateViaCloudApi(
        config,
        phone,
        templateName,
        params,
        languageCode,
        buttons
      );
      metrics.outboundSent++;
      sender.recordActivity({
        id: result.messageId,
        direction: 'outbound',
        timestamp: new Date().toISOString(),
        peer: result.chatId,
        preview: `[${templateName}] ${params.join(' | ')}`.slice(0, 90),
        fullText: renderTemplateFallbackText(templateName, params, fallbackText),
        buttons: mapTemplateButtonsToInteractive(buttons),
        templateName,
        status: 'sent',
      });
      return {
        sent: true,
        messageId: result.messageId,
        provider: 'cloud_api',
      };
    }

    const rendered = renderTemplateFallbackText(templateName, params, fallbackText);
    const result = await sender.sendTextMessage(phone, rendered);
    return {
      sent: Boolean(result.sent),
      messageId: result.messageId,
      provider: 'baileys',
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
    const hostHeader = String(req.headers.host || '127.0.0.1').trim() || '127.0.0.1';
    const url = new URL(req.url || '/', `http://${hostHeader}`);
    const method = (req.method || 'GET').toUpperCase();

    // Allow same-origin requests plus explicit CORS_ALLOWED_ORIGINS (or local loopback during dev)
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.trim()) {
      const allowedList = String(config.CORS_ALLOWED_ORIGINS || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      let isSameHost = false;
      try {
        const oUrl = new URL(origin);
        isSameHost = oUrl.host === req.headers.host || oUrl.hostname === '127.0.0.1' || oUrl.hostname === 'localhost';
      } catch {
        isSameHost = false;
      }
      if (isSameHost || allowedList.includes(origin) || allowedList.includes('*')) {
        res.setHeader('Access-Control-Allow-Origin', origin);
      }
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, Authorization');
    res.setHeader('Vary', 'Origin');

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 1. Liveness probe for Docker HEALTHCHECK
    if (method === 'GET' && url.pathname === '/health/live') {
      sendJson(res, 200, { status: 'ok', uptimeSeconds: Math.floor(process.uptime()) });
      return;
    }

    // 2. Public Status / Health endpoint (matches both /api/status and /health contracts)
    if (method === 'GET' && (url.pathname === '/api/status' || url.pathname === '/health')) {
      const connected = isGatewayConnected(config, sender);

      sendJson(res, 200, {
        ok: true,
        connected,
        provider: config.PROVIDER_MODE,
        cloudApiEnabled: config.WA_CLOUD_ENABLED,
        simulatorEnabled: config.PROVIDER_MODE === 'simulator',
        hasPhoneNumberId: Boolean(config.WA_PHONE_NUMBER_ID),
        hasAccessToken: Boolean(config.WA_ACCESS_TOKEN),
        userJid: sender.userJid,
        userPhone: sender.userPhone,
        userName: sender.userName,
        n8nReplyWebhook: config.N8N_REPLY_WEBHOOK_URL,
        replyWebhook: config.N8N_REPLY_WEBHOOK_URL,
        hasWebhookSecret: Boolean(config.N8N_WEBHOOK_SECRET),
        apiKeyRequired: isApiKeyConfigured(config, settingsStore),
        activeApiKeysCount:
          settingsStore.getActiveKeyCount() + (config.GATEWAY_API_KEY.trim() ? 1 : 0),
        pendingJournalRecords: journal.getPendingCount(),
        uptimeSeconds: Math.floor(process.uptime()),
        pipelineHealth,
        metrics,
      });
      return;
    }

    // 3. Outbound Text Message Endpoint (called by n8n CB-02 & CB-04)
    if (method === 'POST' && (url.pathname === '/api/messages/send' || url.pathname === '/api/send')) {
      if (!isApiRequestAuthorized(req, config, settingsStore)) {
        sendJson(res, 401, { sent: false, error: 'Unauthorized: invalid API key.' });
        return;
      }

      try {
        const body = await readJsonBody(req);
        const target = String(body.phone || body.chatId || body.groupId || body.to || '').trim();
        const text = String(body.text ?? body.message ?? '');

        if (!target || !text.trim()) {
          sendJson(res, 400, {
            sent: false,
            error: 'Both phone/chatId and text are required.',
          });
          return;
        }

        const rawButtons = Array.isArray(body.buttons)
          ? (body.buttons as InteractiveButtonInput[]).filter(b => b && b.title)
          : [];

        if (config.PROVIDER_MODE === 'simulator' || body.simulate === true) {
          const result = recordAndSendSimulatedMessage(
            config,
            sender,
            metrics,
            target,
            text,
            rawButtons.slice(0, 3)
          );
          sendJson(res, 200, result);
          return;
        }

        if (config.WA_CLOUD_ENABLED) {
          const footerText = typeof body.footerText === 'string' ? body.footerText : undefined;
          const templateFallback =
            body.templateFallback && typeof body.templateFallback === 'object'
              ? (body.templateFallback as TemplateFallbackOption)
              : body.isSupportAlert === true
                ? { languageCode: 'en', params: [text] }
                : undefined;

          const result =
            rawButtons.length > 0
              ? await sendInteractiveButtonsViaCloudApi(config, target, text, rawButtons, footerText)
              : await sendTextWithTemplateFallback(config, target, text, templateFallback);

          metrics.outboundSent++;
          sender.recordActivity({
            id: result.messageId,
            direction: 'outbound',
            timestamp: new Date().toISOString(),
            peer: result.chatId,
            preview: text.length > 90 ? `${text.slice(0, 90)}...` : text,
            fullText: text,
            ...(rawButtons.length > 0 ? { buttons: rawButtons.slice(0, 3) } : {}),
            status: 'sent',
          });
          sendJson(res, 200, {
            sent: true,
            messageId: result.messageId,
            to: result.to,
            chatId: result.chatId,
            provider: 'cloud_api',
            usedTemplateFallback: Boolean(result.usedTemplateFallback),
            buttonsMode: rawButtons.length > 0 ? 'cloud_api_interactive' : 'none',
          });
          return;
        }

        let baileysText = text;
        if (rawButtons.length > 0 && !/reply\s*[\r\n:]+\s*\*?1\*?/i.test(text)) {
          const optionLines = rawButtons
            .slice(0, 3)
            .map((b, idx) => `*${idx + 1}* — ${b.title}`);
          baileysText = `${text.trim()}\n\nPlease reply:\n${optionLines.join('\n')}`;
        }

        const result = await sender.sendTextMessage(target, baileysText);
        sendJson(res, 200, {
          ...result,
          provider: 'baileys',
          buttonsMode: rawButtons.length > 0 ? 'baileys_text_fallback' : 'none',
        });
      } catch (err) {
        metrics.outboundFailed++;
        const e = err as Error & { statusCode?: number; providerResponse?: unknown };
        const isDisconnected = e.message.toLowerCase().includes('not connected');
        const status = e.statusCode || (isDisconnected ? 503 : 500);
        logger.error('Outbound /api/messages/send failed', { error: e.message, status });
        sendJson(res, status, {
          sent: false,
          error: e.message,
          ...(e.providerResponse ? { providerResponse: e.providerResponse } : {}),
        });
      }
      return;
    }

    // 4. Outbound Template Endpoint (Cloud API templates or Baileys readable fallback)
    if (method === 'POST' && url.pathname === '/api/messages/send-template') {
      if (!isApiRequestAuthorized(req, config, settingsStore)) {
        sendJson(res, 401, { sent: false, error: 'Unauthorized: invalid API key.' });
        return;
      }

      try {
        const body = await readJsonBody(req);
        const target = String(body.phone || body.chatId || body.to || '').trim();
        const templateName = String(body.templateName || '').trim();
        const params = Array.isArray(body.params) ? body.params : [];
        const languageCode = String(body.languageCode || 'en').trim() || 'en';
        const buttons = Array.isArray(body.buttons)
          ? (body.buttons as TemplateButtonInput[]).filter(b => b && b.payload)
          : [];
        const fallbackText = typeof body.fallbackText === 'string' ? body.fallbackText : undefined;

        if (!target || !templateName) {
          sendJson(res, 400, {
            sent: false,
            error: 'Both phone/chatId and templateName are required.',
          });
          return;
        }

        if (config.PROVIDER_MODE === 'simulator' || body.simulate === true) {
          const rendered = renderTemplateFallbackText(templateName, params, fallbackText);
          const interactiveBtns = mapTemplateButtonsToInteractive(buttons);
          const result = recordAndSendSimulatedMessage(
            config,
            sender,
            metrics,
            target,
            rendered,
            interactiveBtns,
            templateName
          );
          sendJson(res, 200, result);
          return;
        }

        if (config.WA_CLOUD_ENABLED) {
          const result = await sendTemplateViaCloudApi(
            config,
            target,
            templateName,
            params,
            languageCode,
            buttons
          );
          metrics.outboundSent++;
          sender.recordActivity({
            id: result.messageId,
            direction: 'outbound',
            timestamp: new Date().toISOString(),
            peer: result.chatId,
            preview: `[${templateName}] ${params.join(' | ')}`.slice(0, 90),
            fullText: renderTemplateFallbackText(templateName, params, fallbackText),
            buttons: mapTemplateButtonsToInteractive(buttons),
            templateName,
            status: 'sent',
          });
          sendJson(res, 200, {
            sent: true,
            messageId: result.messageId,
            to: result.to,
            chatId: result.chatId,
            templateName,
            provider: 'cloud_api',
          });
          return;
        }

        const rendered = renderTemplateFallbackText(templateName, params, fallbackText);
        const result = await sender.sendTextMessage(target, rendered);
        sendJson(res, 200, {
          ...result,
          templateName,
          provider: 'baileys',
        });
      } catch (err) {
        metrics.outboundFailed++;
        const e = err as Error & { statusCode?: number; providerResponse?: unknown };
        const isDisconnected = e.message.toLowerCase().includes('not connected');
        const status = e.statusCode || (isDisconnected ? 503 : 500);
        sendJson(res, status, {
          sent: false,
          error: e.message,
          ...(e.providerResponse ? { providerResponse: e.providerResponse } : {}),
        });
      }
      return;
    }

    // 5. Meta WhatsApp Cloud API Webhook Verification & Inbound Receiver
    if (url.pathname === '/webhook/whatsapp') {
      if (method === 'GET') {
        const mode = url.searchParams.get('hub.mode');
        const token = url.searchParams.get('hub.verify_token');
        const challenge = url.searchParams.get('hub.challenge') || '';

        if (mode === 'subscribe' && config.WA_VERIFY_TOKEN && token === config.WA_VERIFY_TOKEN) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(challenge);
          return;
        }
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }

      if (method === 'POST') {
        let rawBuffer: Buffer;
        let payload: Record<string, unknown> = {};
        try {
          rawBuffer = await readRawBuffer(req);
          if (config.WA_APP_SECRET) {
            const sig = typeof req.headers['x-hub-signature-256'] === 'string'
              ? req.headers['x-hub-signature-256']
              : undefined;
            if (!verifyMetaSignature(rawBuffer, sig, config.WA_APP_SECRET)) {
              sendJson(res, 401, { received: false, error: 'Invalid Meta webhook signature' });
              return;
            }
          }
          const rawText = rawBuffer.toString('utf8');
          payload = rawText.trim() ? (JSON.parse(rawText) as Record<string, unknown>) : {};
        } catch {
          sendJson(res, 400, { received: false, error: 'Invalid JSON payload' });
          return;
        }

        // Respond quickly to Meta to avoid webhook retries
        sendJson(res, 200, { received: true });

        const events = extractCloudApiReplyEvents(payload, config.DEFAULT_COUNTRY_CODE);
        for (const event of events) {
          metrics.inboundReceived++;
          const processPromise = (async () => {
            if (config.FEATURE_FAST_PATH_REPLIES && db.isConfigured()) {
              try {
                const fp = await db.applyFastPathReply({
                  messageId: event.messageId,
                  phone: event.phone,
                  text: event.text,
                  buttonPayload: event.buttonPayload,
                  replyToMessageId: event.replyToMessageId,
                  mediaId: event.mediaId,
                  mediaType: event.mediaType,
                  mediaFilename: event.mediaFilename,
                });
                if (fp.handled) {
                  if (!fp.duplicate && fp.replyText) {
                    await sendTextWithTemplateFallback(config, `${event.phone}@c.us`, fp.replyText).catch(() => undefined);
                  }
                  return { success: true, attempts: 1, statusCode: 200 };
                }
              } catch (fpErr) {
                logger.warn('Fast-path reply fallback to n8n', { error: String(fpErr) });
              }
            }
            return enqueueInboundReplyForward(event, config, journal);
          })();

          processPromise
            .then(result => {
              if (result.success) metrics.inboundForwarded++;
              else metrics.inboundFailedJournaled++;

              sender.recordActivity({
                id: event.messageId,
                direction: 'inbound',
                timestamp: new Date().toISOString(),
                peer: event.from,
                preview: event.text.length > 90 ? `${event.text.slice(0, 90)}...` : event.text,
                status: result.success ? 'forwarded' : 'failed_journaled',
              });
            })
            .catch(err => logger.error('Cloud webhook forward failed', { error: String(err) }));
        }

        const statuses = extractCloudApiStatusEvents(payload, config.DEFAULT_COUNTRY_CODE);
        for (const st of statuses) {
          forwardStatusToN8n(st, config, journal).catch(err =>
            logger.debug('Cloud status forward failed', { error: String(err) })
          );
        }
        return;
      }
    }

    // 6. Local CB-03 Reply Simulator
    if (method === 'POST' && url.pathname === '/api/simulate-reply') {
      if (!isApiRequestAuthorized(req, config, settingsStore)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      try {
        const body = await readJsonBody(req);
        const fromRaw = String(body.from || body.phone || body.chatId || '').trim();
        const text = String(body.text ?? '').trim();
        const buttonPayload = typeof body.buttonPayload === 'string' ? body.buttonPayload.trim() : null;
        const messageId = String(body.messageId || `sim_${Date.now()}`);

        if (!fromRaw || (!text && !buttonPayload)) {
          sendJson(res, 400, { error: 'Both from/phone and text (or buttonPayload) are required.' });
          return;
        }

        const phone = normalizePhone(fromRaw, config.DEFAULT_COUNTRY_CODE);
        const event: CbReplyEvent = {
          fromMe: false,
          messageId,
          from: toCanonicalChatId(phone, config.DEFAULT_COUNTRY_CODE),
          phone,
          text: text || buttonPayload || '',
          ...(buttonPayload ? { buttonPayload } : {}),
          timestamp: new Date().toISOString(),
          provider: 'simulator',
        };

        const result = await forwardReplyToN8n(event, config, journal);
        sender.recordActivity({
          id: messageId,
          direction: 'inbound',
          timestamp: new Date().toISOString(),
          peer: event.from,
          preview: `[SIM] ${text}`.slice(0, 90),
          status: result.success ? 'forwarded' : 'failed_journaled',
        });

        sendJson(res, result.success ? 200 : 502, {
          forwardedTo: config.N8N_REPLY_WEBHOOK_URL,
          n8nStatus: result.statusCode || 0,
          n8nResponse: result.responseText || result.error || '',
          payload: event,
        });
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // 6b. WhatsApp Signup & Provider Mode Config (used by client-ui & dashboard)
    if (url.pathname === '/api/whatsapp/config') {
      const session = getAuthenticatedSession(req, config);
      if (
        !isApiRequestAuthorized(req, config, settingsStore) &&
        !isDashboardAuthenticated(req, config)
      ) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }
      if (session && !isRoleAllowed(session, ['SUPER_ADMIN'])) {
        sendJson(res, 403, { ok: false, error: 'Forbidden: Super Admin access required.' });
        return;
      }

      if (method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          providerMode: config.PROVIDER_MODE,
          cloudApiEnabled: config.WA_CLOUD_ENABLED,
          waGraphVersion: config.WA_GRAPH_VERSION,
          waPhoneNumberId: config.WA_PHONE_NUMBER_ID,
          hasAccessToken: Boolean(config.WA_ACCESS_TOKEN),
          hasVerifyToken: Boolean(config.WA_VERIFY_TOKEN),
          connected: isGatewayConnected(config, sender),
          userPhone: sender.userPhone,
          userName: sender.userName,
        });
        return;
      }

      if (method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const modeRaw = String(body.providerMode || config.PROVIDER_MODE).trim().toLowerCase();
          const providerMode: ProviderMode =
            modeRaw === 'cloud_api'
              ? 'cloud_api'
              : modeRaw === 'simulator'
                ? 'simulator'
                : 'baileys';

          if (providerMode === 'cloud_api') {
            const phoneId = String(body.waPhoneNumberId || config.WA_PHONE_NUMBER_ID || '').trim();
            const token = String(body.waAccessToken || config.WA_ACCESS_TOKEN || '').trim();
            if (!phoneId || !token) {
              sendJson(res, 400, {
                ok: false,
                error: 'WA Phone Number ID and Access Token are required for Cloud API mode.',
              });
              return;
            }
          }

          settingsStore.updateWhatsAppConfig(config, {
            providerMode,
            waGraphVersion: typeof body.waGraphVersion === 'string' ? body.waGraphVersion : undefined,
            waPhoneNumberId: typeof body.waPhoneNumberId === 'string' ? body.waPhoneNumberId : undefined,
            waAccessToken: typeof body.waAccessToken === 'string' ? body.waAccessToken : undefined,
            waVerifyToken: typeof body.waVerifyToken === 'string' ? body.waVerifyToken : undefined,
          });

          if (providerMode === 'baileys' && !sender.isConnected && !sender.qrCodeDataUrl && sender.start) {
            sender.start().catch(err => logger.error('Failed to start Baileys after mode switch', { error: String(err) }));
          }

          logger.info('Updated WhatsApp provider configuration from signup UI', {
            providerMode: config.PROVIDER_MODE,
            hasPhoneNumberId: Boolean(config.WA_PHONE_NUMBER_ID),
            hasAccessToken: Boolean(config.WA_ACCESS_TOKEN),
          });

          sendJson(res, 200, {
            ok: true,
            providerMode: config.PROVIDER_MODE,
            cloudApiEnabled: config.WA_CLOUD_ENABLED,
            waGraphVersion: config.WA_GRAPH_VERSION,
            waPhoneNumberId: config.WA_PHONE_NUMBER_ID,
            hasAccessToken: Boolean(config.WA_ACCESS_TOKEN),
            hasVerifyToken: Boolean(config.WA_VERIFY_TOKEN),
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
    }

    // 7. Unified System Control Plane Proxy & Health Routes (/api/system/*)
    if (
      await handleSystemRoutes(req, res, url, method, config, sender, journal, settingsStore, {
        db,
        jobManager,
        sendTemplate: executeOutboundTemplate,
      })
    ) {
      return;
    }

    // 7b. Riyansh Marathi Client UI Adapter Routes (/api/riyansh/*)
    if (
      await handleRiyanshRoutes(req, res, url, method, config, sender, settingsStore, {
        db,
        jobManager,
        sendTemplate: executeOutboundTemplate,
      })
    ) {
      return;
    }

    const hasEnvDeptAdmins = envDeptAdmins.some(a => a.password.length > 0);
    const roleHomePath = (role?: string): string => {
      if (role === 'CALLBACK_MANAGER' || role === 'CALLBACK_OPERATOR') return '/callback';
      if (role === 'CARE_MANAGER' || role === 'CARE_AGENT') return '/care';
      if (role === 'ACCOUNTS_MANAGER' || role === 'ACCOUNTS_EXEC') return '/payments';
      return '/';
    };

    const sendDeptAccessDenied = (
      userSess: { username: string; role: string },
      requiredDeptLabel: string,
      requiredPath: string
    ) => {
      const ownPath = roleHomePath(userSess.role);
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Department Access Restricted</title><style>body{font-family:system-ui,Segoe UI,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0;padding:20px}.card{max-width:460px;background:#1e293b;border:1px solid #334155;border-radius:14px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,.4)}h1{font-size:19px;margin:0 0 10px}p{font-size:14px;line-height:1.5;color:#cbd5e1;margin:0 0 18px}code{background:#0f172a;padding:2px 6px;border-radius:6px;color:#38bdf8}.actions{display:flex;gap:10px;flex-wrap:wrap}a,button{padding:10px 14px;border-radius:8px;font-weight:600;font-size:13px;cursor:pointer;text-decoration:none;border:0}.primary{background:#2563eb;color:#fff}.ghost{background:#334155;color:#f8fafc}</style></head><body><div class="card"><h1>Department Portal Restricted</h1><p>This page (<code>${requiredPath}</code>) is only for <strong>${requiredDeptLabel}</strong>.<br>You are currently signed in as <code>${userSess.username}</code> (<code>${userSess.role}</code>).</p><div class="actions"><a class="primary" href="${ownPath}">Open My Portal (${ownPath})</a><form method="POST" action="/logout" style="margin:0"><button class="ghost" type="submit">Switch Account / Sign Out</button></form></div></div></body></html>`;
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    };

    // 8. Optional Dashboard Login / Logout (supports per-user cb_users + env department admins + legacy DASHBOARD_PASSWORD)
    if (url.pathname === '/login') {
      const hasDbUsers = db.isConfigured() && typeof db.hasActiveDbUsers === 'function' ? await db.hasActiveDbUsers() : false;
      if (!config.DASHBOARD_PASSWORD && !hasDbUsers && !hasEnvDeptAdmins) {
        res.writeHead(302, { Location: '/' });
        res.end();
        return;
      }
      if (method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderLoginPage(false));
        return;
      }
      if (method === 'POST') {
        const isHttps = isHttpsRequest(req);
        const raw = await readBody(req);
        const params = new URLSearchParams(raw);
        const username = String(params.get('username') || '').trim();
        const password = String(params.get('password') || '');

        if (
          config.DASHBOARD_PASSWORD &&
          (!username || username.toLowerCase() === 'admin') &&
          password === config.DASHBOARD_PASSWORD
        ) {
          const adminSession = {
            userId: 'super-admin',
            username: 'admin',
            fullName: 'Super Admin',
            role: 'SUPER_ADMIN' as const,
            tenantSlug: 'default-client',
            allowedStates: [],
            isLegacySuperAdmin: true,
          };
          res.writeHead(302, {
            Location: '/',
            'Set-Cookie': createUserAuthCookieHeader(adminSession, getSessionSigningKey(config), isHttps),
          });
          res.end();
          return;
        }

        const matchedEnvAdmin = username
          ? envDeptAdmins.find(
              adm =>
                adm.password.length > 0 &&
                adm.username.toLowerCase() === username.toLowerCase() &&
                password === adm.password
            )
          : undefined;

        if (matchedEnvAdmin) {
          const deptSession = {
            userId: `env-${matchedEnvAdmin.role.toLowerCase()}`,
            username: matchedEnvAdmin.username,
            fullName: matchedEnvAdmin.fullName,
            role: matchedEnvAdmin.role,
            tenantSlug: 'default-client',
            allowedStates: [],
            assignedDepartment: matchedEnvAdmin.dept,
          };
          res.writeHead(302, {
            Location: matchedEnvAdmin.homePath,
            'Set-Cookie': createUserAuthCookieHeader(deptSession, getSessionSigningKey(config), isHttps),
          });
          res.end();
          return;
        }

        if (username && db.isConfigured()) {
          const user = await db.findUserByUsername(username).catch(() => null);
          if (user && verifyPasswordHash(password, user.password_hash)) {
            await db.touchUserLogin(user.id).catch(() => undefined);
            const userSession = {
              userId: user.id,
              username: user.username,
              fullName: user.full_name,
              role: user.role,
              tenantSlug: user.tenant_slug || 'default-client',
              allowedStates: Array.isArray(user.allowed_states) ? user.allowed_states : [],
              assignedDepartment: user.assigned_department || 'ALL',
            };
            res.writeHead(302, {
              Location: roleHomePath(user.role),
              'Set-Cookie': createUserAuthCookieHeader(userSession, getSessionSigningKey(config), isHttps),
            });
            res.end();
            return;
          }
        }

        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderLoginPage(true));
        return;
      }
    }

    if (url.pathname === '/logout' && (method === 'POST' || method === 'GET')) {
      const hasDbUsers = db.isConfigured() && typeof db.hasActiveDbUsers === 'function' ? await db.hasActiveDbUsers() : false;
      res.writeHead(302, {
        Location: config.DASHBOARD_PASSWORD || hasDbUsers || hasEnvDeptAdmins ? '/login' : '/',
        'Set-Cookie': createLogoutCookieHeader(isHttpsRequest(req)),
      });
      res.end();
      return;
    }

    // 8. Dashboard Authentication Gate
    const hasDbUsers =
      config.DASHBOARD_PASSWORD.trim().length > 0 || !db.isConfigured() || typeof db.hasActiveDbUsers !== 'function'
        ? false
        : await db.hasActiveDbUsers();
    if (!isDashboardAuthenticated(req, config, hasDbUsers || hasEnvDeptAdmins)) {
      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 401, { error: 'Unauthorized. Please login to dashboard.' });
        return;
      }
      res.writeHead(302, { Location: '/login' });
      res.end();
      return;
    }

    const session = getAuthenticatedSession(req, config);
    const isAdminOnlyApi =
      url.pathname.startsWith('/api/keys') ||
      url.pathname.startsWith('/api/n8n/') ||
      url.pathname === '/api/session/logout';
    if (isAdminOnlyApi && session && !isRoleAllowed(session, ['SUPER_ADMIN'])) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: Super Admin access required.' });
      return;
    }

    // 9. API Keys & n8n Connection Management Routes
    if (method === 'GET' && url.pathname === '/api/keys') {
      sendJson(res, 200, {
        apiKeyRequired: isApiKeyConfigured(config, settingsStore),
        envKeyConfigured: Boolean(config.GATEWAY_API_KEY.trim()),
        keys: settingsStore.listApiKeys(),
        n8nReplyWebhookUrl: config.N8N_REPLY_WEBHOOK_URL,
        hasWebhookSecret: Boolean(config.N8N_WEBHOOK_SECRET),
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/keys') {
      try {
        const body = await readJsonBody(req);
        const name = String(body.name || 'n8n Key');
        const created = settingsStore.createApiKey(name);
        logger.info('Created new gateway API key', { id: created.record.id, name: created.record.name });
        sendJson(res, 201, {
          key: created.record,
          plainKey: created.plainKey,
        });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid request body' });
      }
      return;
    }

    const revokeMatch = url.pathname.match(/^\/api\/keys\/([^/]+)\/revoke$/);
    if (method === 'POST' && revokeMatch) {
      const id = decodeURIComponent(revokeMatch[1] || '');
      const ok = settingsStore.revokeApiKey(id);
      if (!ok) {
        sendJson(res, 404, { error: 'API key not found' });
        return;
      }
      logger.info('Revoked gateway API key', { id });
      sendJson(res, 200, { ok: true, id });
      return;
    }

    const deleteMatch = url.pathname.match(/^\/api\/keys\/([^/]+)$/);
    if (method === 'DELETE' && deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1] || '');
      const ok = settingsStore.deleteApiKey(id);
      if (!ok) {
        sendJson(res, 404, { error: 'API key not found' });
        return;
      }
      logger.info('Deleted gateway API key', { id });
      sendJson(res, 200, { ok: true, id });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/n8n/config') {
      try {
        const body = await readJsonBody(req);
        const webhookUrl = String(body.n8nReplyWebhookUrl || '').trim();
        const secret = typeof body.n8nWebhookSecret === 'string' ? body.n8nWebhookSecret : undefined;
        const clearSecret = body.clearSecret === true;

        let parsed: URL;
        try {
          parsed = new URL(webhookUrl);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Invalid n8n webhook URL.' });
          return;
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          sendJson(res, 400, { ok: false, error: 'Webhook URL must use http:// or https://.' });
          return;
        }

        settingsStore.updateN8nConfig(config, parsed.toString(), secret, clearSecret);
        logger.info('Updated n8n connection settings from UI', {
          n8nReplyWebhookUrl: config.N8N_REPLY_WEBHOOK_URL,
          hasWebhookSecret: Boolean(config.N8N_WEBHOOK_SECRET),
        });
        sendJson(res, 200, {
          ok: true,
          n8nReplyWebhookUrl: config.N8N_REPLY_WEBHOOK_URL,
          hasWebhookSecret: Boolean(config.N8N_WEBHOOK_SECRET),
        });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === 'POST' && url.pathname === '/api/n8n/test') {
      const startedAt = Date.now();
      try {
        const body = await readJsonBody(req);
        const mode = body.mode === 'webhook' ? 'webhook' : 'ping';
        const rawTarget = String(body.n8nReplyWebhookUrl || config.N8N_REPLY_WEBHOOK_URL || '').trim();

        let parsed: URL;
        try {
          parsed = new URL(rawTarget);
        } catch {
          sendJson(res, 400, { reachable: false, error: 'Invalid n8n webhook URL.' });
          return;
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          sendJson(res, 400, { reachable: false, error: 'Webhook URL must use http:// or https://.' });
          return;
        }

        if (mode === 'ping') {
          const healthzUrl = `${parsed.origin}/healthz`;
          try {
            const resp = await fetch(healthzUrl, {
              method: 'GET',
              signal: AbortSignal.timeout(5000),
            });
            const text = await resp.text().catch(() => '');
            sendJson(res, 200, {
              reachable: resp.ok,
              mode: 'ping',
              healthzUrl,
              webhookUrl: parsed.toString(),
              statusCode: resp.status,
              latencyMs: Date.now() - startedAt,
              response: text.slice(0, 300),
            });
          } catch (err) {
            sendJson(res, 502, {
              reachable: false,
              mode: 'ping',
              healthzUrl,
              webhookUrl: parsed.toString(),
              latencyMs: Date.now() - startedAt,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-CB-Message-Id': `gw_test_${Date.now()}`,
          'X-CB-Session-Id': config.SESSION_ID,
          'X-CB-Test-Ping': 'true',
        };
        if (config.N8N_WEBHOOK_SECRET) {
          headers['X-Webhook-Secret'] = config.N8N_WEBHOOK_SECRET;
        }

        const testPayload: CbReplyEvent = {
          fromMe: false,
          messageId: `gw_test_${Date.now()}`,
          from: '910000000000@c.us',
          phone: '910000000000',
          text: '__gateway_connection_test__',
          timestamp: new Date().toISOString(),
          provider: 'simulator',
          senderName: 'Gateway Test',
        };

        try {
          const resp = await fetch(parsed.toString(), {
            method: 'POST',
            headers,
            body: JSON.stringify(testPayload),
            signal: AbortSignal.timeout(config.N8N_TIMEOUT_MS),
          });
          const text = await resp.text().catch(() => '');
          sendJson(res, resp.ok ? 200 : 502, {
            reachable: resp.ok,
            mode: 'webhook',
            webhookUrl: parsed.toString(),
            statusCode: resp.status,
            latencyMs: Date.now() - startedAt,
            response: text.slice(0, 500),
          });
        } catch (err) {
          sendJson(res, 502, {
            reachable: false,
            mode: 'webhook',
            webhookUrl: parsed.toString(),
            latencyMs: Date.now() - startedAt,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } catch (err) {
        sendJson(res, 400, { reachable: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // 10. QR Status JSON, Activity Feed, Logout & Control Panel HTML
    if (method === 'GET' && url.pathname === '/api/qr') {
      sendJson(res, 200, {
        connected: sender.isConnected,
        provider: config.PROVIDER_MODE,
        qrDataUrl: sender.qrCodeDataUrl,
        qrRawString: sender.qrRawString,
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/activity') {
      sendJson(res, 200, { activity: sender.getRecentActivity() });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/session/logout') {
      await sender.logoutSession();
      sendJson(res, 200, {
        success: true,
        message: 'Logged out. Scan the new QR code to reconnect.',
      });
      return;
    }

    if (method === 'GET' && (url.pathname === '/api/auth/session' || url.pathname === '/api/auth/me')) {
      sendJson(res, 200, {
        authenticated: true,
        passwordRequired: Boolean(config.DASHBOARD_PASSWORD) || hasDbUsers,
        user: session || {
          userId: 'super-admin',
          username: 'admin',
          fullName: 'Super Admin',
          role: 'SUPER_ADMIN',
          tenantSlug: 'default-client',
          allowedStates: [],
        },
      });
      return;
    }

    const adminPagePaths = new Set(['/control-plane', '/system', '/api-keys', '/api-key', '/n8n', '/gateway', '/qr']);
    if (adminPagePaths.has(url.pathname) && session && !isRoleAllowed(session, ['SUPER_ADMIN'])) {
      const dest =
        session.role === 'CARE_MANAGER' || session.role === 'CARE_AGENT'
          ? '/care'
          : session.role === 'ACCOUNTS_MANAGER' || session.role === 'ACCOUNTS_EXEC'
            ? '/payments'
            : '/callback';
      res.writeHead(302, { Location: dest });
      res.end();
      return;
    }

    if (method === 'GET' && (url.pathname === '/control-plane' || url.pathname === '/system')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderControlPlanePageHtml(Boolean(config.DASHBOARD_PASSWORD)));
      return;
    }

    if (method === 'GET' && (url.pathname === '/api-keys' || url.pathname === '/api-key' || url.pathname === '/n8n')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderApiKeysPageHtml(Boolean(config.DASHBOARD_PASSWORD)));
      return;
    }

    if (method === 'GET' && (url.pathname === '/gateway' || url.pathname === '/qr')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderDashboardHtml(Boolean(config.DASHBOARD_PASSWORD)));
      return;
    }

    // Serve protected Client Operations Portal (client-ui/) when present
    // Serve protected Client Operations Portal (client-ui/) when present
    if (method === 'GET' && url.pathname === '/riyansh-app.js') {
      if (await serveStaticFile(res, path.join(config.CLIENT_UI_DIR, 'riyansh-app.js'), 'application/javascript; charset=utf-8')) {
        return;
      }
    }

    if (method === 'GET' && url.pathname === '/care-app.js') {
      if (await serveStaticFile(res, path.join(config.CLIENT_UI_DIR, 'care-app.js'), 'application/javascript; charset=utf-8')) {
        return;
      }
    }

    if (method === 'GET' && url.pathname === '/payments-app.js') {
      if (await serveStaticFile(res, path.join(config.CLIENT_UI_DIR, 'payments-app.js'), 'application/javascript; charset=utf-8')) {
        return;
      }
    }

    if (method === 'GET' && url.pathname === '/xlsx-export.js') {
      if (await serveStaticFile(res, path.join(config.CLIENT_UI_DIR, 'xlsx-export.js'), 'application/javascript; charset=utf-8')) {
        return;
      }
    }

    if (method === 'GET' && url.pathname === '/ops-classic') {
      const dest = session && !isRoleAllowed(session, ['SUPER_ADMIN']) ? roleHomePath(session.role) : '/';
      res.writeHead(302, { Location: dest });
      res.end();
      return;
    }

    if (method === 'GET' && (url.pathname === '/callback' || url.pathname === '/callback-portal')) {
      if (session && !isRoleAllowed(session, ['SUPER_ADMIN', 'CALLBACK_MANAGER', 'CALLBACK_OPERATOR'])) {
        sendDeptAccessDenied(session, 'Callback Service Department', '/callback');
        return;
      }
      if (await serveStaticFile(res, path.join(config.CLIENT_UI_DIR, 'callback.html'), 'text/html; charset=utf-8')) {
        return;
      }
    }

    if (method === 'GET' && (url.pathname === '/care' || url.pathname === '/care-portal')) {
      if (session && !isRoleAllowed(session, ['SUPER_ADMIN', 'CARE_MANAGER', 'CARE_AGENT'])) {
        sendDeptAccessDenied(session, 'Customer Care Department', '/care');
        return;
      }
      if (await serveStaticFile(res, path.join(config.CLIENT_UI_DIR, 'care.html'), 'text/html; charset=utf-8')) {
        return;
      }
    }

    if (method === 'GET' && (url.pathname === '/payments' || url.pathname === '/payments-portal')) {
      if (session && !isRoleAllowed(session, ['SUPER_ADMIN', 'ACCOUNTS_MANAGER', 'ACCOUNTS_EXEC'])) {
        sendDeptAccessDenied(session, 'Accounts & Payment Department', '/payments');
        return;
      }
      if (await serveStaticFile(res, path.join(config.CLIENT_UI_DIR, 'payments.html'), 'text/html; charset=utf-8')) {
        return;
      }
    }

    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/portal')) {
      if (session && !isRoleAllowed(session, ['SUPER_ADMIN'])) {
        res.writeHead(302, { Location: roleHomePath(session.role) });
        res.end();
        return;
      }
      if (await serveStaticFile(res, path.join(config.CLIENT_UI_DIR, 'index.html'), 'text/html; charset=utf-8')) {
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderDashboardHtml(Boolean(config.DASHBOARD_PASSWORD)));
      return;
    }

    sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Unhandled HTTP request error', { url: req.url, method: req.method, error: msg });
      if (!res.headersSent) {
        const status = msg.toLowerCase().includes('too large') ? 413 : 500;
        sendJson(res, status, { ok: false, error: msg });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.requestTimeout = 190_000;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  return server;
}
