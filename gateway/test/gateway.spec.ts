import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  extractBaileysMessageText,
  normalizePhone,
  renderTemplateFallbackText,
  toCanonicalChatId,
  toWhatsAppJid,
} from '../src/phone.ts';
import { loadConfig } from '../src/config.ts';
import { RecoveryJournal } from '../src/journal.ts';
import { SettingsStore } from '../src/settings-store.ts';
import { createHttpServer } from '../src/server.ts';
import crypto from 'node:crypto';
import {
  buildTemplateComponents,
  extractCloudApiReplyEvent,
  extractCloudApiReplyEvents,
  extractCloudApiStatusEvents,
  metaOutboundScheduler,
  sanitizeTemplateParam,
  sendTemplateViaCloudApi,
  sendTextViaCloudApi,
  sendTextWithTemplateFallback,
  verifyMetaSignature,
} from '../src/cloud-api.ts';
import {
  enqueueInboundReplyForward,
  forwardStatusToN8n,
  replayPendingJournal,
} from '../src/forwarder.ts';
import { JobManager } from '../src/jobs.ts';
import {
  createSignedSessionToken,
  createUserAuthCookieHeader,
  enforceStateFilter,
  hashPassword,
  isRoleAllowed,
  verifyPasswordHash,
  verifySignedSessionToken,
} from '../src/auth.ts';
import type { DatabasePool, DueFollowupRow, StateRuleRow } from '../src/db.ts';
import type { WhatsAppSender } from '../src/baileys-client.ts';
import type { ActivityItem, GatewayMetrics } from '../src/types.ts';

function createMockSender(connected = true): {
  sender: WhatsAppSender;
  sentCalls: Array<{ target: string; text: string }>;
} {
  const sentCalls: Array<{ target: string; text: string }> = [];
  const activity: ActivityItem[] = [];

  const sender: WhatsAppSender = {
    isConnected: connected,
    qrCodeDataUrl: connected ? null : 'data:image/png;base64,MOCK',
    qrRawString: connected ? null : 'MOCK_QR',
    userJid: connected ? '919800000001@s.whatsapp.net' : null,
    userPhone: connected ? '919800000001' : null,
    userName: connected ? 'CB Test Device' : null,
    async sendTextMessage(target: string, text: string) {
      if (!connected) {
        throw new Error('WhatsApp session is not connected.');
      }
      sentCalls.push({ target, text });
      const phone = normalizePhone(target);
      const chatId = toCanonicalChatId(target);
      return {
        sent: true,
        messageId: `baileys_test_${sentCalls.length}`,
        to: phone,
        chatId,
      };
    },
    getRecentActivity() {
      return [...activity];
    },
    recordActivity(item: ActivityItem) {
      activity.unshift(item);
    },
    async logoutSession() {},
  };

  return { sender, sentCalls };
}

function createMetrics(): GatewayMetrics {
  return {
    inboundReceived: 0,
    inboundForwarded: 0,
    inboundFailedJournaled: 0,
    inboundDroppedGroup: 0,
    inboundDroppedOutgoing: 0,
    inboundDroppedNonText: 0,
    outboundSent: 0,
    outboundFailed: 0,
  };
}

async function startServer(server: http.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Unexpected server address');
  return `http://127.0.0.1:${addr.port}`;
}

test('phone normalization handles 10-digit, 0-prefixed, @c.us, @s.whatsapp.net, and @g.us', () => {
  assert.equal(normalizePhone('9876543210'), '919876543210');
  assert.equal(normalizePhone('09876543210'), '919876543210');
  assert.equal(normalizePhone('919876543210@c.us'), '919876543210');
  assert.equal(normalizePhone('919876543210:12@s.whatsapp.net'), '919876543210');
  assert.equal(toWhatsAppJid('9876543210'), '919876543210@s.whatsapp.net');
  assert.equal(toWhatsAppJid('120363021234567890@g.us'), '120363021234567890@g.us');
  assert.equal(toCanonicalChatId('9876543210'), '919876543210@c.us');
});

test('extractBaileysMessageText extracts plain text, button replies, and ephemeral messages', () => {
  assert.equal(extractBaileysMessageText({ conversation: '  1  ' }), '1');
  assert.equal(
    extractBaileysMessageText({ extendedTextMessage: { text: '2' } }),
    '2'
  );
  assert.equal(
    extractBaileysMessageText({
      ephemeralMessage: { message: { conversation: 'Delivered' } },
    }),
    'Delivered'
  );
  assert.equal(
    extractBaileysMessageText({
      buttonsResponseMessage: { selectedDisplayText: 'YES', selectedButtonId: '1' },
    }),
    'YES'
  );
});

test('renderTemplateFallbackText builds readable fallback for Baileys mode', () => {
  assert.equal(
    renderTemplateFallbackText('delivery_confirm_v1', ['Ramesh', 'ORD-101']),
    'Ramesh | ORD-101'
  );
  assert.equal(
    renderTemplateFallbackText('delivery_confirm_v1', ['Ramesh'], 'Hi Ramesh, reply 1 for YES'),
    'Hi Ramesh, reply 1 for YES'
  );
});

test('extractCloudApiReplyEvent normalizes Meta webhook payload into CB-03 contract', () => {
  const event = extractCloudApiReplyEvent({
    entry: [
      {
        changes: [
          {
            value: {
              contacts: [{ profile: { name: 'Franchisee A' } }],
              messages: [
                {
                  id: 'wamid.123',
                  from: '919811112222',
                  timestamp: '1760000000',
                  interactive: { button_reply: { id: '1', title: '1' } },
                },
              ],
            },
          },
        ],
      },
    ],
  });

  assert.ok(event);
  assert.equal(event.fromMe, false);
  assert.equal(event.messageId, 'wamid.123');
  assert.equal(event.from, '919811112222@c.us');
  assert.equal(event.phone, '919811112222');
  assert.equal(event.text, '1');
});

test('HTTP endpoints: /api/status, /health, /api/messages/send, /api/messages/send-template, and /api/simulate-reply', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-test-'));
  let receivedWebhookBody: Record<string, unknown> | null = null;

  // Mock n8n CB-03 receiver
  const mockN8n = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    receivedWebhookBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, recorded: true }));
  });

  const n8nUrl = await startServer(mockN8n);
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'baileys',
    WA_CLOUD_ENABLED: 'false',
    WA_VERIFY_TOKEN: 'verify_secret_123',
    N8N_REPLY_WEBHOOK_URL: `${n8nUrl}/webhook/cb-whatsapp-reply`,
    JOURNAL_DIR: tmpDir,
  });

  const journal = new RecoveryJournal(tmpDir);
  const metrics = createMetrics();
  const { sender, sentCalls } = createMockSender(true);
  const server = createHttpServer(config, sender, journal, metrics);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    mockN8n.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. /api/status & /health
  const statusRes = await fetch(`${baseUrl}/api/status`);
  assert.equal(statusRes.status, 200);
  const statusJson = (await statusRes.json()) as Record<string, unknown>;
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.connected, true);
  assert.equal(statusJson.provider, 'baileys');

  // 2. /api/messages/send (CB-02 / CB-04)
  const sendRes = await fetch(`${baseUrl}/api/messages/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chatId: '9876543210@c.us',
      phone: '9876543210',
      text: 'Day +3 Follow-up: Reply 1 for YES',
    }),
  });
  assert.equal(sendRes.status, 200);
  const sendJson = (await sendRes.json()) as Record<string, unknown>;
  assert.equal(sendJson.sent, true);
  assert.equal(sendJson.to, '919876543210');
  assert.equal(sentCalls.length, 1);

  // 3. /api/messages/send-template (Baileys fallback)
  const tplRes = await fetch(`${baseUrl}/api/messages/send-template`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phone: '919811112222',
      templateName: 'delivery_confirm_v1',
      params: ['Franchisee X', 'DSP-42'],
    }),
  });
  assert.equal(tplRes.status, 200);
  const tplJson = (await tplRes.json()) as Record<string, unknown>;
  assert.equal(tplJson.sent, true);
  assert.equal(sentCalls[1]?.text, 'Franchisee X | DSP-42');

  // 4. /api/simulate-reply -> forwards to mock n8n CB-03
  const simRes = await fetch(`${baseUrl}/api/simulate-reply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: '9876543210', text: '1' }),
  });
  assert.equal(simRes.status, 200);
  const simJson = (await simRes.json()) as Record<string, unknown>;
  assert.equal(simJson.n8nStatus, 200);
  assert.ok(receivedWebhookBody);
  assert.equal(receivedWebhookBody.fromMe, false);
  assert.equal(receivedWebhookBody.from, '919876543210@c.us');
  assert.equal(receivedWebhookBody.text, '1');

  // 5. GET /webhook/whatsapp Meta verification
  const verifyRes = await fetch(
    `${baseUrl}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=verify_secret_123&hub.challenge=998877`
  );
  assert.equal(verifyRes.status, 200);
  assert.equal(await verifyRes.text(), '998877');

  // 6. POST /webhook/whatsapp -> forwards Meta Cloud payload to CB-03
  receivedWebhookBody = null;
  const cloudWebhookRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.cloud.99',
                    from: '919822223333',
                    timestamp: '1760000010',
                    text: { body: '2' },
                  },
                ],
              },
            },
          ],
        },
      ],
    }),
  });
  assert.equal(cloudWebhookRes.status, 200);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(receivedWebhookBody);
  assert.equal(receivedWebhookBody.from, '919822223333@c.us');
  assert.equal(receivedWebhookBody.text, '2');

  // 7. 400 validation on missing text/phone
  const badRes = await fetch(`${baseUrl}/api/messages/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '9876543210' }),
  });
  assert.equal(badRes.status, 400);

  // 8. Control Panel HTML renders at GET /
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /CB WhatsApp Gateway/);
});

test('HTTP endpoints return 503 when Baileys QR is not yet connected', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-disc-'));
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'baileys',
    JOURNAL_DIR: tmpDir,
  });
  const journal = new RecoveryJournal(tmpDir);
  const metrics = createMetrics();
  const { sender } = createMockSender(false);
  const server = createHttpServer(config, sender, journal, metrics);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const statusRes = await fetch(`${baseUrl}/api/status`);
  const statusJson = (await statusRes.json()) as Record<string, unknown>;
  assert.equal(statusJson.connected, false);

  const sendRes = await fetch(`${baseUrl}/api/messages/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '9876543210', text: 'hello' }),
  });
  assert.equal(sendRes.status, 503);
});

test('API Keys & n8n connection page: create/enforce/revoke API key and save/test n8n webhook', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-keys-'));
  let lastMethod = '';
  let lastPath = '';
  let lastSecretHeader = '';
  let lastWebhookBody: Record<string, unknown> | null = null;

  const mockN8n = http.createServer(async (req, res) => {
    lastMethod = req.method || '';
    lastPath = req.url || '';
    lastSecretHeader = String(req.headers['x-webhook-secret'] || '');
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    lastWebhookBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ received: true }));
  });

  const n8nOrigin = await startServer(mockN8n);
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'baileys',
    JOURNAL_DIR: tmpDir,
    N8N_REPLY_WEBHOOK_URL: 'http://127.0.0.1:9999/webhook/initial',
  });
  const journal = new RecoveryJournal(tmpDir);
  const settingsStore = new SettingsStore(tmpDir, config);
  const metrics = createMetrics();
  const { sender } = createMockSender(true);
  const server = createHttpServer(config, sender, journal, metrics, settingsStore);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    mockN8n.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. /api-keys HTML renders
  const pageRes = await fetch(`${baseUrl}/api-keys`);
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, /Create Gateway API Key/);
  assert.match(pageHtml, /Connect n8n Reply Webhook/);

  // 2. Create API key
  const createRes = await fetch(`${baseUrl}/api/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'n8n CB-02 Test' }),
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as {
    key: { id: string; name: string; revoked: boolean };
    plainKey: string;
  };
  assert.equal(created.key.name, 'n8n CB-02 Test');
  assert.match(created.plainKey, /^cbwa_/);

  // 3. Send endpoint now enforces API key even with blank DASHBOARD_PASSWORD
  const unauthRes = await fetch(`${baseUrl}/api/messages/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '9876543210', text: 'Should fail without key' }),
  });
  assert.equal(unauthRes.status, 401);

  const authRes = await fetch(`${baseUrl}/api/messages/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': created.plainKey,
    },
    body: JSON.stringify({ phone: '9876543210', text: 'Authorized from n8n' }),
  });
  assert.equal(authRes.status, 200);

  // 4. Reload SettingsStore from disk to verify persistence across restarts
  const reloadedConfig = loadConfig({ PORT: '0', JOURNAL_DIR: tmpDir });
  const reloadedStore = new SettingsStore(tmpDir, reloadedConfig);
  assert.equal(reloadedStore.verifyApiKey(created.plainKey), true);

  // 5. Save n8n config & test ping + webhook
  const saveN8nRes = await fetch(`${baseUrl}/api/n8n/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      n8nReplyWebhookUrl: `${n8nOrigin}/webhook/cb-whatsapp-reply`,
      n8nWebhookSecret: 'super-secret-n8n',
    }),
  });
  assert.equal(saveN8nRes.status, 200);
  assert.equal(config.N8N_REPLY_WEBHOOK_URL, `${n8nOrigin}/webhook/cb-whatsapp-reply`);

  const pingRes = await fetch(`${baseUrl}/api/n8n/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'ping' }),
  });
  assert.equal(pingRes.status, 200);
  const pingJson = (await pingRes.json()) as { reachable: boolean; statusCode: number };
  assert.equal(pingJson.reachable, true);
  assert.equal(lastMethod, 'GET');
  assert.equal(lastPath, '/healthz');

  const webhookTestRes = await fetch(`${baseUrl}/api/n8n/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'webhook' }),
  });
  assert.equal(webhookTestRes.status, 200);
  assert.equal(lastPath, '/webhook/cb-whatsapp-reply');
  assert.equal(lastSecretHeader, 'super-secret-n8n');
  assert.equal(lastWebhookBody?.text, '__gateway_connection_test__');

  // 6. Revoke API key -> 401 again, then delete
  const revokeRes = await fetch(`${baseUrl}/api/keys/${created.key.id}/revoke`, {
    method: 'POST',
  });
  assert.equal(revokeRes.status, 200);

  const afterRevokeRes = await fetch(`${baseUrl}/api/messages/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${created.plainKey}`,
    },
    body: JSON.stringify({ phone: '9876543210', text: 'Should fail after revoke' }),
  });
  assert.equal(afterRevokeRes.status, 401);

  const delRes = await fetch(`${baseUrl}/api/keys/${created.key.id}`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);
});

test('Unified system control plane: /api/system/health, /api/system/upload, /api/system/followup/trigger, /api/system/report/daily', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-sys-'));
  const seenCalls: Array<{ method: string; url: string; contentType: string; body: string }> = [];

  const mockN8n = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    const urlPath = req.url || '';

    if (req.method === 'GET' && urlPath === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (req.method === 'GET' && urlPath.startsWith('/webhook/')) {
      if (urlPath === '/webhook/cb-daily-report') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 404, message: 'The requested webhook "GET cb-daily-report" is not registered.' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, message: 'This webhook is not registered for GET requests. Did you mean to make a POST request?' }));
      return;
    }

    seenCalls.push({
      method: req.method || '',
      url: urlPath,
      contentType: String(req.headers['content-type'] || ''),
      body: bodyStr,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, proxiedPath: urlPath }));
  });

  const n8nOrigin = await startServer(mockN8n);
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'baileys',
    JOURNAL_DIR: tmpDir,
    GATEWAY_API_KEY: 'sys_test_key_123',
    N8N_REPLY_WEBHOOK_URL: `${n8nOrigin}/webhook/cb-whatsapp-reply`,
  });
  const journal = new RecoveryJournal(tmpDir);
  const settingsStore = new SettingsStore(tmpDir, config);
  const metrics = createMetrics();
  const { sender } = createMockSender(true);
  const server = createHttpServer(config, sender, journal, metrics, settingsStore);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    mockN8n.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. /control-plane HTML renders and CORS preflight works
  const preflightRes = await fetch(`${baseUrl}/api/system/health`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:8090' },
  });
  assert.equal(preflightRes.status, 204);
  assert.equal(preflightRes.headers.get('access-control-allow-origin'), 'http://localhost:8090');

  const cpRes = await fetch(`${baseUrl}/control-plane`);
  assert.equal(cpRes.status, 200);
  const cpHtml = await cpRes.text();
  assert.match(cpHtml, /Unified System Health/);

  // 2. /api/system/health requires API key
  const unauthHealth = await fetch(`${baseUrl}/api/system/health`);
  assert.equal(unauthHealth.status, 401);

  const healthRes = await fetch(`${baseUrl}/api/system/health`, {
    headers: { 'X-API-Key': 'sys_test_key_123' },
  });
  assert.equal(healthRes.status, 200);
  const healthJson = (await healthRes.json()) as {
    ok: boolean;
    n8nHealthy: boolean;
    webhooks: Array<{ workflow: string; registered: boolean }>;
  };
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.n8nHealthy, true);
  assert.equal(healthJson.webhooks.find(w => w.workflow === 'CB-01')?.registered, true);
  assert.equal(healthJson.webhooks.find(w => w.workflow === 'CB-02')?.registered, true);
  assert.equal(healthJson.webhooks.find(w => w.workflow === 'CB-03')?.registered, true);
  assert.equal(healthJson.webhooks.find(w => w.workflow === 'CB-04')?.registered, false);
  assert.equal(seenCalls.length, 0);

  // 3. /api/system/followup/trigger -> CB-02
  const trigRes = await fetch(`${baseUrl}/api/system/followup/trigger`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'sys_test_key_123' },
    body: JSON.stringify({ force_group_id: 'd755f604-7550-4f6e-977c-22d6dee76414' }),
  });
  assert.equal(trigRes.status, 200);
  const trigJson = (await trigRes.json()) as { proxiedPath: string };
  assert.equal(trigJson.proxiedPath, '/webhook/cb-trigger-followup');
  assert.match(seenCalls[0]?.body || '', /d755f604-7550-4f6e-977c-22d6dee76414/);

  // 4. /api/system/report/daily -> CB-04
  const repRes = await fetch(`${baseUrl}/api/system/report/daily`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'sys_test_key_123' },
    body: JSON.stringify({ tenant_slug: 'default' }),
  });
  assert.equal(repRes.status, 200);
  const repJson = (await repRes.json()) as { proxiedPath: string };
  assert.equal(repJson.proxiedPath, '/webhook/cb-daily-report');

  // 5. /api/system/upload -> multipart passthrough to CB-01
  const form = new FormData();
  form.append('tenant_slug', 'default');
  form.append('file', new Blob(['col1,col2\na,b\n'], { type: 'text/csv' }), 'dispatch.csv');
  const upRes = await fetch(`${baseUrl}/api/system/upload`, {
    method: 'POST',
    headers: { 'X-API-Key': 'sys_test_key_123' },
    body: form,
  });
  assert.equal(upRes.status, 200);
  const upJson = (await upRes.json()) as { proxiedPath: string };
  assert.equal(upJson.proxiedPath, '/webhook/cb-dispatch-upload');
  assert.match(seenCalls[2]?.contentType || '', /^multipart\/form-data;/);
  assert.match(seenCalls[2]?.body || '', /dispatch\.csv/);

  // 6. /api/whatsapp/config -> switch to cloud_api & back to baileys with persistence
  const waCfgRes = await fetch(`${baseUrl}/api/whatsapp/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'sys_test_key_123' },
    body: JSON.stringify({
      providerMode: 'cloud_api',
      waPhoneNumberId: '1234567890',
      waAccessToken: 'EAA_TEST_TOKEN',
      waVerifyToken: 'verify_tok_99',
    }),
  });
  assert.equal(waCfgRes.status, 200);
  const waCfgJson = (await waCfgRes.json()) as { providerMode: string; cloudApiEnabled: boolean };
  assert.equal(waCfgJson.providerMode, 'cloud_api');
  assert.equal(waCfgJson.cloudApiEnabled, true);

  const waCfgReloaded = new SettingsStore(tmpDir, loadConfig({ PORT: '0', JOURNAL_DIR: tmpDir }));
  const checkCfg = loadConfig({ PORT: '0', JOURNAL_DIR: tmpDir });
  waCfgReloaded.applyToConfig(checkCfg);
  assert.equal(checkCfg.PROVIDER_MODE, 'cloud_api');
  assert.equal(checkCfg.WA_PHONE_NUMBER_ID, '1234567890');

  // 7. /api/system/settings -> CB-05 proxy
  const setRes = await fetch(`${baseUrl}/api/system/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'sys_test_key_123' },
    body: JSON.stringify({ action: 'get', tenant_slug: 'default-client' }),
  });
  assert.equal(setRes.status, 200);
  const setJson = (await setRes.json()) as { proxiedPath: string };
  assert.equal(setJson.proxiedPath, '/webhook/cb-client-settings');
});

test('Meta Cloud API: quick-reply button payloads, HMAC signature, delivery statuses, and dashboard password gate', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-cloud-'));
  const clientUiDir = path.resolve(import.meta.dirname, '../../client-ui');
  const forwardedReplies: Array<Record<string, unknown>> = [];
  const forwardedStatuses: Array<Record<string, unknown>> = [];

  const mockN8n = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw.trim() ? JSON.parse(raw) : {};
    if (req.url === '/webhook/cb-whatsapp-status') {
      forwardedStatuses.push(body);
    } else if (req.method === 'POST') {
      forwardedReplies.push(body);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  const n8nOrigin = await startServer(mockN8n);
  const appSecret = 'meta_app_secret_test_123';
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'cloud_api',
    WA_CLOUD_ENABLED: 'true',
    WA_PHONE_NUMBER_ID: '99887766',
    WA_ACCESS_TOKEN: 'EAA_TEST',
    WA_VERIFY_TOKEN: 'verify_123',
    WA_APP_SECRET: appSecret,
    DASHBOARD_PASSWORD: 'secret_pass_2026',
    CLIENT_UI_DIR: clientUiDir,
    N8N_REPLY_WEBHOOK_URL: `${n8nOrigin}/webhook/cb-whatsapp-reply`,
    N8N_STATUS_WEBHOOK_URL: `${n8nOrigin}/webhook/cb-whatsapp-status`,
    JOURNAL_DIR: tmpDir,
  });

  const journal = new RecoveryJournal(tmpDir);
  const metrics = createMetrics();
  const { sender } = createMockSender(true);
  const server = createHttpServer(config, sender, journal, metrics);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    mockN8n.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Quick-reply button component builder
  const comps = buildTemplateComponents(
    ['1st Follow-Up', 'Vendor A'],
    [
      { index: 0, payload: 'CB_YES:11111111-1111-1111-1111-111111111111' },
      { index: 1, payload: 'CB_NO:11111111-1111-1111-1111-111111111111' },
    ]
  );
  assert.equal(comps.length, 3);
  assert.equal(comps[1]?.sub_type, 'quick_reply');
  assert.equal((comps[1]?.parameters as Array<{ payload: string }>)[0]?.payload, 'CB_YES:11111111-1111-1111-1111-111111111111');

  // 2. Dashboard password gate blocks unauthenticated GET / and /api/system/health
  const unauthRoot = await fetch(`${baseUrl}/`, { redirect: 'manual' });
  assert.equal(unauthRoot.status, 302);
  assert.equal(unauthRoot.headers.get('location'), '/login');

  const unauthSys = await fetch(`${baseUrl}/api/system/health`);
  assert.equal(unauthSys.status, 401);

  const loginPageRes = await fetch(`${baseUrl}/login`);
  assert.equal(loginPageRes.status, 200);
  assert.match(await loginPageRes.text(), /Dispatch Confirmation Portal/);

  // Wrong password rejected
  const badLogin = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'password=wrong',
  });
  assert.equal(badLogin.status, 401);

  // Correct password returns session cookie unlocking client-ui
  const goodLogin = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'password=secret_pass_2026',
  });
  assert.equal(goodLogin.status, 302);
  const setCookie = goodLogin.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0] || '';
  assert.match(cookiePair, /^cb_wa_auth_session=/);

  const authRoot = await fetch(`${baseUrl}/`, { headers: { Cookie: cookiePair } });
  assert.equal(authRoot.status, 200);
  assert.match(await authRoot.text(), /Live Vendor Dispatch Tracker/);

  // 3. Meta webhook rejects invalid signature and accepts valid HMAC + forwards buttonPayload & statuses
  const metaBodyObj = {
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  id: 'wamid.btn.1',
                  from: '919876543210',
                  timestamp: '1760000100',
                  type: 'button',
                  button: {
                    text: 'Yes, Received',
                    payload: 'CB_YES:11111111-1111-1111-1111-111111111111',
                  },
                },
              ],
              statuses: [
                {
                  id: 'wamid.out.77',
                  status: 'delivered',
                  recipient_id: '919876543210',
                  timestamp: '1760000105',
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const rawPayload = Buffer.from(JSON.stringify(metaBodyObj), 'utf8');
  assert.equal(verifyMetaSignature(rawPayload, 'sha256=deadbeef', appSecret), false);

  const validSig = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawPayload).digest('hex');
  assert.equal(verifyMetaSignature(rawPayload, validSig, appSecret), true);

  const badSigRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=bad' },
    body: rawPayload,
  });
  assert.equal(badSigRes.status, 401);

  const goodSigRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': validSig },
    body: rawPayload,
  });
  assert.equal(goodSigRes.status, 200);

  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(forwardedReplies.length, 1);
  assert.equal(forwardedReplies[0]?.buttonPayload, 'CB_YES:11111111-1111-1111-1111-111111111111');
  assert.equal(forwardedReplies[0]?.text, 'Yes, Received');

  assert.equal(forwardedStatuses.length, 1);
  assert.equal(forwardedStatuses[0]?.wamid, 'wamid.out.77');
  assert.equal(forwardedStatuses[0]?.status, 'delivered');

  const extractedStatus = extractCloudApiStatusEvents(metaBodyObj);
  assert.equal(extractedStatus.length, 1);
  assert.equal(extractedStatus[0]?.status, 'delivered');
});

test('simulator mode connects without QR/Meta keys and records clickable 1/2 interactive messages', async t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-sim-'));
  const journalDir = path.join(tempDir, 'journal');
  const authDir = path.join(tempDir, 'auth');

  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'simulator',
    JOURNAL_DIR: journalDir,
    AUTH_DIR: authDir,
    N8N_REPLY_WEBHOOK_URL: 'http://127.0.0.1:9/webhook/cb-whatsapp-reply',
    N8N_MAX_RETRIES: '1',
    N8N_RETRY_DELAY_MS: '10',
  });

  const { sender } = createMockSender(false); // Baileys offline
  const metrics = createMetrics();
  const journal = new RecoveryJournal(journalDir);
  const settingsStore = new SettingsStore(journalDir, config);
  const server = createHttpServer(config, sender, journal, metrics, settingsStore);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const statusRes = await fetch(`${baseUrl}/api/status`);
  assert.equal(statusRes.status, 200);
  const statusJson = (await statusRes.json()) as Record<string, unknown>;
  assert.equal(statusJson.connected, true);
  assert.equal(statusJson.provider, 'simulator');
  assert.equal(statusJson.simulatorEnabled, true);

  const sendTplRes = await fetch(`${baseUrl}/api/messages/send-template`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phone: '9876543210',
      templateName: 'delivery_confirm_v1',
      params: ['Vendor A', 'DOC-99', '1000'],
      buttons: [
        { index: 0, subType: 'quick_reply', payload: 'CB_YES:grp-1' },
        { index: 1, subType: 'quick_reply', payload: 'CB_NO:grp-1' },
      ],
      fallbackText: 'Did material for DOC-99 arrive?',
    }),
  });
  assert.equal(sendTplRes.status, 200);
  const tplJson = (await sendTplRes.json()) as Record<string, unknown>;
  assert.equal(tplJson.sent, true);
  assert.equal(tplJson.simulated, true);
  assert.equal(tplJson.provider, 'simulator');
  assert.equal(Array.isArray(tplJson.buttons), true);
  assert.equal((tplJson.buttons as Array<{ title: string }>)[0]?.title, '1 - Yes, Arrived');

  const actRes = await fetch(`${baseUrl}/api/activity`);
  const actJson = (await actRes.json()) as { activity: ActivityItem[] };
  assert.equal(actJson.activity.length, 1);
  assert.equal(actJson.activity[0]?.buttons?.length, 2);
});

test('sanitizeTemplateParam cleans Meta-disallowed newlines, tabs, multi-spaces, and long values', () => {
  assert.equal(sanitizeTemplateParam('Hello\n\tWorld    Team'), 'Hello World Team');
  assert.equal(sanitizeTemplateParam('   '), '-');
  assert.equal(sanitizeTemplateParam('A'.repeat(1200)).length, 1024);

  const comps = buildTemplateComponents(['Line1\nLine2', ''], []);
  const bodyParams = (comps[0] as { parameters: Array<{ text: string }> }).parameters;
  assert.equal(bodyParams[0]?.text, 'Line1 Line2');
  assert.equal(bodyParams[1]?.text, '-');
});

test('Cloud API retries HTTP 429 and falls back to support alert template on 131047 24h window error', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const config = loadConfig({
    PROVIDER_MODE: 'cloud_api',
    WA_CLOUD_ENABLED: 'true',
    WA_PHONE_NUMBER_ID: '1234567890',
    WA_ACCESS_TOKEN: 'test_token',
    SUPPORT_ALERT_TEMPLATE_NAME: 'cb_support_alert_v1',
  });

  // 1. Simulate 429 followed by 200 OK
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: 'Rate limited', code: 130429 } }), {
        status: 429,
        headers: { 'retry-after': '0.01', 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.retry.ok' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const tplRes = await sendTemplateViaCloudApi(config, '9876543210', 'cb_delivery_confirm_v1', ['Vendor']);
  assert.equal(calls, 2);
  assert.equal(tplRes.messageId, 'wamid.retry.ok');

  // 2. Simulate 131047 (24h window closed) -> fallback to template
  const capturedPayloads: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    capturedPayloads.push(body);
    if (body.type === 'text') {
      return new Response(JSON.stringify({ error: { message: 'Re-engagement message', code: 131047 } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.tpl.fallback' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const fallbackRes = await sendTextWithTemplateFallback(config, '919900001111', 'Support Alert:\nVendor complained', {
    languageCode: 'en',
  });
  assert.equal(fallbackRes.sent, true);
  assert.equal(fallbackRes.usedTemplateFallback, true);
  assert.equal(fallbackRes.messageId, 'wamid.tpl.fallback');
  assert.equal(capturedPayloads.length, 2);
  assert.equal(capturedPayloads[1]?.type, 'template');
});

test('forwardStatusToN8n journals failed delivery statuses and replayPendingJournal delivers them later', async t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-st-'));
  const journalDir = path.join(tempDir, 'journal');
  let allowSuccess = false;
  const received: Array<Record<string, unknown>> = [];

  const n8nMock = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (!allowSuccess) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'db down' }));
      return;
    }
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const mockUrl = await startServer(n8nMock);

  t.after(() => {
    n8nMock.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const config = loadConfig({
    N8N_REPLY_WEBHOOK_URL: `${mockUrl}/webhook/cb-whatsapp-reply`,
    N8N_STATUS_WEBHOOK_URL: `${mockUrl}/webhook/cb-whatsapp-status`,
    N8N_MAX_RETRIES: '2',
    N8N_RETRY_DELAY_MS: '10',
    JOURNAL_DIR: journalDir,
  });

  const journal = new RecoveryJournal(journalDir);
  const okFirst = await forwardStatusToN8n(
    { wamid: 'wamid.fail.1', status: 'failed', recipient: '919876543210', timestamp: new Date().toISOString(), errorTitle: 'Undeliverable' },
    config,
    journal
  );
  assert.equal(okFirst, false);
  assert.equal(journal.getPendingStatusCount(), 1);

  allowSuccess = true;
  const replayRes = await replayPendingJournal(config, journal);
  assert.equal(replayRes.replayed, 1);
  assert.equal(replayRes.remaining, 0);
  assert.equal(journal.getPendingStatusCount(), 0);
  assert.equal(received.length, 1);
  assert.equal(received[0]?.wamid, 'wamid.fail.1');
});

test('Phase 1 endpoints: state-rules CRUD, concurrent async dispatch job, async export job, and journal API', async t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-p1-'));
  const journalDir = path.join(tempDir, 'journal');
  const authDir = path.join(tempDir, 'auth');

  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'simulator',
    JOURNAL_DIR: journalDir,
    AUTH_DIR: authDir,
    N8N_REPLY_WEBHOOK_URL: 'http://127.0.0.1:9/webhook/cb-whatsapp-reply',
    CONCURRENT_SEND_CONCURRENCY: '5',
    CONCURRENT_SEND_RATE_PER_SEC: '50',
  });

  const sentMarks: string[] = [];
  const failedMarks: string[] = [];
  const stateRules: StateRuleRow[] = [];
  let claimCall = 0;

  const mockDb = {
    isConfigured: () => true,
    ping: async () => true,
    claimDueFollowups: async (): Promise<DueFollowupRow[]> => {
      claimCall++;
      if (claimCall > 1) return [];
      return [
        {
          group_id: '00000000-0000-0000-0000-000000000101',
          tenant_id: 't1',
          rmf_code: 'RMF01',
          enterprise_name: 'Vendor One',
          whatsapp_no: '9876543210',
          billing_date: '14-12-2026',
          dispatch_nos: 'DOC-1',
          invoice_nos: 'INV-1',
          courier_names: 'DTDC',
          product_summary: '• 2 x Box',
          item_count: 1,
          total_amount: 500,
          target_stage: 'DAY_3',
          state: 'Maharashtra',
          city: 'Pune',
          language_code: 'mr',
          template_name: 'cb_confirm_mr_v1',
        },
        {
          group_id: '00000000-0000-0000-0000-000000000102',
          tenant_id: 't1',
          rmf_code: 'RMF02',
          enterprise_name: 'Vendor Bad Phone',
          whatsapp_no: '123',
          billing_date: '14-12-2026',
          dispatch_nos: 'DOC-2',
          invoice_nos: 'INV-2',
          courier_names: 'DTDC',
          product_summary: '• 1 x Box',
          item_count: 1,
          total_amount: 200,
          target_stage: 'DAY_3',
          state: 'Gujarat',
          city: 'Surat',
          language_code: 'gu',
          template_name: 'cb_confirm_gu_v1',
        },
      ];
    },
    markDispatchSent: async (gid: string) => {
      sentMarks.push(gid);
    },
    markDispatchFailed: async (gid: string) => {
      failedMarks.push(gid);
    },
    listStateRules: async () => [...stateRules],
    upsertStateRule: async (_slug: string, input: Partial<StateRuleRow>) => {
      const row: StateRuleRow = {
        id: '11111111-2222-3333-4444-555555555555',
        tenant_id: 't1',
        state_name: String(input.state_name || ''),
        language_code: String(input.language_code || 'en'),
        day3_template_name: String(input.day3_template_name || 'cb_delivery_confirm_v1'),
        day5_template_name: String(input.day5_template_name || 'cb_delivery_confirm_v1'),
        day3_wait_days: input.day3_wait_days ?? null,
        day5_wait_days: input.day5_wait_days ?? null,
        send_start_hour: input.send_start_hour ?? null,
        send_end_hour: input.send_end_hour ?? null,
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      stateRules.push(row);
      return row;
    },
    deleteStateRule: async (_slug: string, id: string) => {
      const idx = stateRules.findIndex(r => r.id === id);
      if (idx === -1) return false;
      stateRules.splice(idx, 1);
      return true;
    },
    fetchFilteredExportRows: async () => ({
      summaryVendors: [{ rmf_code: 'RMF01', enterprise_name: 'Vendor One', total_amount: 500 }],
      excelRows: [{ 'Invoice No.': 'INV-1', Qty: 2, Total: 500 }],
      tickets: [{ ticket_number: 'TKT-20261221-1001', department: 'WAREHOUSE' }],
      zeroOrders: [{ rmf_code: 'RMF99', enterprise_name: 'Dormant Store', days_since_last_order: 20 }],
    }),
  } as unknown as DatabasePool;

  const { sender } = createMockSender(false);
  const metrics = createMetrics();
  const journal = new RecoveryJournal(journalDir);
  const settingsStore = new SettingsStore(journalDir, config);
  const jobManager = new JobManager();
  const server = createHttpServer(config, sender, journal, metrics, settingsStore, mockDb, jobManager);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 1. State rules CRUD (including custom day3/day5 wait days and send window hours)
  const addRuleRes = await fetch(`${baseUrl}/api/system/state-rules`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tenant_slug: 'default-client',
      state_name: 'Assam',
      language_code: 'hi',
      day3_wait_days: 5,
      day5_wait_days: 8,
      send_start_hour: 9,
      send_end_hour: 20,
    }),
  });
  assert.equal(addRuleRes.status, 200);
  const listRuleRes = await (await fetch(`${baseUrl}/api/system/state-rules?tenant_slug=default-client`)).json() as { rules: StateRuleRow[] };
  assert.equal(listRuleRes.rules.length, 1);
  assert.equal(listRuleRes.rules[0]?.day3_wait_days, 5);
  assert.equal(listRuleRes.rules[0]?.day5_wait_days, 8);
  assert.equal(listRuleRes.rules[0]?.send_start_hour, 9);
  assert.equal(listRuleRes.rules[0]?.send_end_hour, 20);

  const delRuleRes = await fetch(`${baseUrl}/api/system/state-rules/11111111-2222-3333-4444-555555555555`, { method: 'DELETE' });
  assert.equal(delRuleRes.status, 200);

  // 2. Concurrent async dispatch job
  const dispStart = await fetch(`${baseUrl}/api/system/dispatch/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenant_slug: 'default-client', async: true, auto_drain: true }),
  });
  assert.equal(dispStart.status, 202);
  const dispStartJson = (await dispStart.json()) as { jobId: string };

  let dispJob: Record<string, unknown> | null = null;
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 25));
    const j = (await (await fetch(`${baseUrl}/api/system/jobs/${dispStartJson.jobId}`)).json()) as { job: Record<string, unknown> };
    if (j.job.status === 'completed') {
      dispJob = j.job;
      break;
    }
  }
  assert.ok(dispJob);
  const dispResult = dispJob.result as Record<string, unknown>;
  assert.equal(dispResult.sentCount, 1);
  assert.equal(dispResult.failedCount, 1);
  assert.equal(sentMarks.length, 1);
  assert.equal(failedMarks.length, 1);

  // 3. Async export job
  const expStart = await fetch(`${baseUrl}/api/system/report/export-job`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenant_slug: 'default-client', export_limit: 50000 }),
  });
  assert.equal(expStart.status, 202);
  const expJson = (await expStart.json()) as { jobId: string };
  let expJob: Record<string, unknown> | null = null;
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 25));
    const j = (await (await fetch(`${baseUrl}/api/system/jobs/${expJson.jobId}`)).json()) as { job: Record<string, unknown> };
    if (j.job.status === 'completed') {
      expJob = j.job;
      break;
    }
  }
  assert.ok(expJob);
  const expResult = expJob.result as { summaryVendors: unknown[]; excelRows: unknown[] };
  assert.equal(expResult.summaryVendors.length, 1);
  assert.equal(expResult.excelRows.length, 1);

  // 4. Journal inspect
  const jrRes = await fetch(`${baseUrl}/api/system/journal`);
  assert.equal(jrRes.status, 200);
});

test('Care Engine proxy & Zero-Order routes: /api/system/care/*, /api/system/analytics/zero-orders, and /api/system/health careEngine', async t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-care-'));
  const seenCareCalls: Array<{ method: string; url: string; body: string }> = [];

  const mockCare = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    const urlPath = req.url || '';

    if (req.method === 'GET' && urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'cb-care-engine', llmConfigured: false }));
      return;
    }

    seenCareCalls.push({ method: req.method || '', url: urlPath, body: bodyStr });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, proxiedUrl: urlPath, count: 1 }));
  });

  const careOrigin = await startServer(mockCare);
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'simulator',
    JOURNAL_DIR: tempDir,
    GATEWAY_API_KEY: 'care_key_123',
    CARE_ENGINE_URL: careOrigin,
  });

  const { sender } = createMockSender(true);
  const metrics = createMetrics();
  const journal = new RecoveryJournal(tempDir);
  const settingsStore = new SettingsStore(tempDir, config);
  const server = createHttpServer(config, sender, journal, metrics, settingsStore);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    mockCare.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const hRes = await fetch(`${baseUrl}/api/system/health`, { headers: { 'X-API-Key': 'care_key_123' } });
  assert.equal(hRes.status, 200);
  const hJson = (await hRes.json()) as { careEngine?: { configured: boolean; healthy: boolean } };
  assert.equal(hJson.careEngine?.configured, true);
  assert.equal(hJson.careEngine?.healthy, true);

  const tRes = await fetch(`${baseUrl}/api/system/care/tickets?department=WAREHOUSE`, {
    headers: { 'X-API-Key': 'care_key_123' },
  });
  assert.equal(tRes.status, 200);
  assert.equal(((await tRes.json()) as { proxiedUrl: string }).proxiedUrl, '/api/care/tickets?department=WAREHOUSE');

  const rRes = await fetch(`${baseUrl}/api/system/care/tickets/abc/reply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'care_key_123' },
    body: JSON.stringify({ message: 'Replacement shipped' }),
  });
  assert.equal(rRes.status, 200);

  const zRes = await fetch(`${baseUrl}/api/system/analytics/zero-orders?days_back=15`, {
    headers: { 'X-API-Key': 'care_key_123' },
  });
  assert.equal(zRes.status, 200);
  assert.equal(seenCareCalls.length, 3);
});

test('Callback RBAC login, /callback isolation, state scoping, and Meta context.id reply extraction', async t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-rbac-'));
  const pwHash = hashPassword('SecretPass123');
  assert.equal(verifyPasswordHash('SecretPass123', pwHash), true);
  assert.equal(verifyPasswordHash('WrongPass', pwHash), false);

  const mockDb = {
    isConfigured: () => true,
    ping: async () => true,
    hasActiveDbUsers: async () => true,
    findUserByUsername: async (u: string) =>
      u === 'cb_mh'
        ? {
            id: '11111111-1111-4111-8111-111111111111',
            tenant_id: '22222222-2222-4222-8222-222222222222',
            tenant_slug: 'default-client',
            username: 'cb_mh',
            full_name: 'Maharashtra Operator',
            password_hash: pwHash,
            role: 'CALLBACK_OPERATOR' as const,
            allowed_states: ['Maharashtra'],
            is_active: true,
            last_login_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }
        : null,
    touchUserLogin: async () => undefined,
    ensureSeedUser: async () => undefined,
    getVendorGroupDetail: async (_tenant: string, _gid: string, allowedStates: string[]) =>
      allowedStates.includes('Maharashtra')
        ? { group: { id: 'g1', state: 'Maharashtra' }, items: [], messages: [], calls: [], tickets: [] }
        : null,
  } as unknown as DatabasePool;

  const clientUiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client-ui');
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'simulator',
    JOURNAL_DIR: tempDir,
    DASHBOARD_PASSWORD: 'SuperAdminPassword!',
    SESSION_SIGNING_SECRET: 'test_signing_secret_xyz',
    CLIENT_UI_DIR: clientUiDir,
    CARE_ENGINE_URL: 'http://127.0.0.1:9',
  });

  const { sender } = createMockSender(true);
  const metrics = createMetrics();
  const journal = new RecoveryJournal(tempDir);
  const settingsStore = new SettingsStore(tempDir, config);
  const server = createHttpServer(config, sender, journal, metrics, settingsStore, mockDb);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 1. Login as CALLBACK_OPERATOR redirects cleanly to /callback
  const loginRes = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'cb_mh', password: 'SecretPass123' }).toString(),
  });
  assert.equal(loginRes.status, 302);
  assert.equal(loginRes.headers.get('location'), '/callback');
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0] || '';
  assert.ok(cookiePair.includes('v2.'));

  const tokenVal = decodeURIComponent(cookiePair.split('=').slice(1).join('='));
  const parsedToken = verifySignedSessionToken(tokenVal, 'test_signing_secret_xyz');
  assert.equal(parsedToken?.role, 'CALLBACK_OPERATOR');
  assert.deepEqual(parsedToken?.allowedStates, ['Maharashtra']);
  assert.equal(enforceStateFilter('Gujarat', parsedToken), 'Maharashtra');

  // 2. Callback user can access /callback and /api/auth/me, but is blocked from admin routes
  const cbPageRes = await fetch(`${baseUrl}/callback`, { headers: { Cookie: cookiePair } });
  assert.equal(cbPageRes.status, 200);
  const cbHtml = await cbPageRes.text();
  assert.match(cbHtml, /Callback Service Department/);

  const cpRedirect = await fetch(`${baseUrl}/control-plane`, { redirect: 'manual', headers: { Cookie: cookiePair } });
  assert.equal(cpRedirect.status, 302);
  assert.equal(cpRedirect.headers.get('location'), '/callback');

  const keysForbidden = await fetch(`${baseUrl}/api/keys`, { headers: { Cookie: cookiePair } });
  assert.equal(keysForbidden.status, 403);

  const usersForbidden = await fetch(`${baseUrl}/api/system/users`, { headers: { Cookie: cookiePair } });
  assert.equal(usersForbidden.status, 403);

  const zoForbidden = await fetch(`${baseUrl}/api/system/analytics/zero-orders`, { headers: { Cookie: cookiePair } });
  assert.equal(zoForbidden.status, 403);

  const detRes = await fetch(`${baseUrl}/api/system/groups/g1/detail`, { headers: { Cookie: cookiePair } });
  assert.equal(detRes.status, 200);

  // 3. Meta context.id quoted reply extraction
  const evt = extractCloudApiReplyEvent({
    entry: [{
      changes: [{
        value: {
          messages: [{
            id: 'wamid.in.1',
            from: '919822001122',
            timestamp: '1765000000',
            context: { id: 'wamid.out.original.99' },
            text: { body: '1' },
          }],
        },
      }],
    }],
  });
  assert.equal(evt?.replyToMessageId, 'wamid.out.original.99');

  // Suppress unused import warning check
  const sampleCookie = createUserAuthCookieHeader(parsedToken!, 'test_signing_secret_xyz');
  assert.ok(sampleCookie.includes('cb_wa_auth_session='));
});

test('MetaOutboundScheduler paces same-recipient sends and retries 131056 pair rate limit', async (t) => {
  const originalFetch = globalThis.fetch;
  const callTimestamps: number[] = [];
  let retryAttempt = 0;

  metaOutboundScheduler.configure({ ratePerSec: 100, perRecipientGapMs: 80 });
  t.after(() => {
    globalThis.fetch = originalFetch;
    metaOutboundScheduler.configure({ perRecipientGapMs: 1200 });
  });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!urlStr.includes('graph.facebook.com')) {
      return originalFetch(input, init);
    }
    callTimestamps.push(Date.now());
    if (callTimestamps.length === 3) {
      retryAttempt++;
      return new Response(
        JSON.stringify({ error: { code: 131056, message: 'Pair rate limit hit' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({ messages: [{ id: `wamid.ok.${callTimestamps.length}` }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const cfg = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'cloud_api',
    WA_PHONE_NUMBER_ID: '1234567890',
    WA_ACCESS_TOKEN: 'meta-token',
    CONCURRENT_SEND_RATE_PER_SEC: '100',
  });

  const [r1, r2] = await Promise.all([
    sendTextViaCloudApi(cfg, '919822001122', 'Msg 1'),
    sendTextViaCloudApi(cfg, '919822001122', 'Msg 2'),
  ]);
  assert.equal(r1.sent, true);
  assert.equal(r2.sent, true);
  assert.ok(callTimestamps[1] - callTimestamps[0] >= 60, `Expected >=60ms gap, got ${callTimestamps[1] - callTimestamps[0]}ms`);

  // Third send hits 131056 pair rate limit once, then succeeds on automatic retry
  const r3 = await sendTextViaCloudApi(cfg, '919822009999', 'Msg 3');
  assert.equal(r3.sent, true);
  assert.equal(retryAttempt, 1);
  assert.equal(r3.messageId, 'wamid.ok.4');
});

test('enqueueInboundReplyForward caps concurrent forwards to n8n at maxConcurrency', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-fwd-cap-'));
  let inFlight = 0;
  let maxInFlight = 0;
  let totalHandled = 0;

  const mockN8n = http.createServer((_req, res) => {
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    totalHandled++;
    setTimeout(() => {
      inFlight--;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    }, 35);
  });

  const origin = await startServer(mockN8n);
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'simulator',
    JOURNAL_DIR: tempDir,
    N8N_REPLY_WEBHOOK_URL: `${origin}/webhook/cb-whatsapp-reply`,
  });
  const journal = new RecoveryJournal(tempDir);

  t.after(() => {
    mockN8n.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const burst = Array.from({ length: 10 }, (_, idx) =>
    enqueueInboundReplyForward(
      {
        fromMe: false,
        messageId: `wamid.burst.${idx}`,
        from: `91980000000${idx}@c.us`,
        phone: `91980000000${idx}`,
        text: '1',
        timestamp: String(Math.floor(Date.now() / 1000)),
        provider: 'cloud_api',
      },
      config,
      journal,
      3
    )
  );

  const results = await Promise.all(burst);
  assert.equal(totalHandled, 10);
  assert.ok(results.every(r => r.success === true));
  assert.ok(maxInFlight <= 3, `Expected maxInFlight <= 3, got ${maxInFlight}`);
  assert.ok(maxInFlight >= 2, `Expected concurrent execution (>=2), got ${maxInFlight}`);
});

test('Dedicated /care portal serves care.html and CARE_MANAGER session preserves assignedDepartment', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-care-portal-'));
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'simulator',
    JOURNAL_DIR: tmpDir,
    CLIENT_UI_DIR: path.resolve(import.meta.dirname, '../../client-ui'),
  });
  const journal = new RecoveryJournal(tmpDir);
  const metrics = createMetrics();
  const { sender } = createMockSender(true);
  const server = createHttpServer(config, sender, journal, metrics);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const careRes = await fetch(`${baseUrl}/care`);
  assert.equal(careRes.status, 200);
  const careHtml = await careRes.text();
  assert.match(careHtml, /Customer Care Department/);
  assert.match(careHtml, /careAutoAssignBtn/);

  const session = {
    userId: 'usr-care-1',
    username: 'care_lead',
    fullName: 'Care Lead',
    role: 'CARE_MANAGER' as const,
    tenantSlug: 'default-client',
    allowedStates: ['Maharashtra'],
    assignedDepartment: 'WAREHOUSE',
  };
  const tok = createSignedSessionToken(session, 'test-secret');
  const parsed = verifySignedSessionToken(tok, 'test-secret');
  assert.ok(parsed);
  assert.equal(parsed.role, 'CARE_MANAGER');
  assert.equal(parsed.assignedDepartment, 'WAREHOUSE');
  assert.equal(isRoleAllowed(parsed, ['SUPER_ADMIN', 'CARE_MANAGER', 'CARE_AGENT']), true);
  assert.equal(isRoleAllowed(parsed, ['SUPER_ADMIN', 'CALLBACK_MANAGER']), false);
});

test('All portals (index.html, callback.html, care.html, payments.html) boot app.js with zero null-DOM crashes & working Dark Mode toggle', async () => {
  const uiDir = path.resolve(import.meta.dirname, '../../client-ui');
  const appJs = fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8');

  for (const pageFile of ['index.html', 'callback.html', 'care.html', 'payments.html']) {
    const html = fs.readFileSync(path.join(uiDir, pageFile), 'utf8');
    const idSet = new Set<string>();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
      if (m[1]) idSet.add(m[1]);
    }
    const tabMatches = [...html.matchAll(/class="tab[^"]*"[^>]*data-tab="([^"]+)"/g)].map(m => m[1] || '');

    const store = new Map<string, string>();
    const elements = new Map<string, Record<string, unknown>>();
    const makeEl = (id: string, tabName = '') => {
      const attrs = new Map<string, string>();
      if (tabName) attrs.set('data-tab', tabName);
      const classes = new Set<string>(id.includes('hidden') ? ['hidden'] : []);
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      const el: Record<string, unknown> = {
        id,
        value: '',
        textContent: '',
        innerHTML: '',
        checked: false,
        disabled: false,
        href: '',
        src: '',
        dataset: tabName ? { tab: tabName } : {},
        style: {},
        classList: {
          add: (...c: string[]) => c.forEach(x => classes.add(x)),
          remove: (...c: string[]) => c.forEach(x => classes.delete(x)),
          toggle: (c: string, force?: boolean) => {
            if (force === true) { classes.add(c); return true; }
            if (force === false) { classes.delete(c); return false; }
            if (classes.has(c)) { classes.delete(c); return false; }
            classes.add(c);
            return true;
          },
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        addEventListener: (ev: string, fn: (e: unknown) => void) => {
          const list = listeners.get(ev) || [];
          list.push(fn);
          listeners.set(ev, list);
        },
        querySelectorAll: () => [],
        removeAttribute: (k: string) => attrs.delete(k),
        click: () => {
          for (const fn of listeners.get('click') || []) {
            fn({ target: el, preventDefault: () => undefined });
          }
        },
      };
      return el;
    };

    for (const id of idSet) elements.set(id, makeEl(id));
    const docAttrs = new Map<string, string>([['data-theme', 'light']]);
    const tabEls = tabMatches.map(t => makeEl(`tab-btn-${t}`, t));

    const sandbox: Record<string, unknown> = {
      console,
      URLSearchParams,
      URL,
      Blob: class {},
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => undefined,
      encodeURIComponent,
      decodeURIComponent,
      TextEncoder,
      TextDecoder,
      Date,
      Math,
      JSON,
      Array,
      Object,
      Number,
      String,
      Boolean,
      Set,
      Map,
      Promise,
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => '{}',
        json: async () => ({ ok: true, connected: true, provider: 'simulator', vendors: [], metrics: {}, rules: [], tickets: [], faqs: [], macros: [], logs: [], zeroOrderVendors: [], callLogs: [], executive: {} }),
      }),
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
      window: {
        location: { protocol: 'https:', origin: 'https://cb-wa.191-215-48-107.sslip.io', port: '' },
        matchMedia: () => ({ matches: false }),
        CBXlsxExport: { buildXlsxBlob: () => ({}) },
      },
      document: {
        documentElement: {
          setAttribute: (k: string, v: string) => docAttrs.set(k, v),
          getAttribute: (k: string) => docAttrs.get(k) ?? null,
        },
        getElementById: (id: string) => elements.get(id) ?? null,
        querySelectorAll: (sel: string) => (sel === '.tab' ? tabEls : []),
        querySelector: () => null,
        createElement: () => makeEl('dyn'),
        body: { appendChild: () => undefined, removeChild: () => undefined },
      },
    };
    sandbox.window.document = sandbox.document;
    sandbox.globalThis = sandbox;

    assert.doesNotThrow(() => {
      vm.runInNewContext(appJs, sandbox, { filename: `${pageFile}:app.js` });
    }, `${pageFile} threw during app.js initialization`);

    // Verify Dark Mode button toggles data-theme cleanly on every portal
    const themeBtn = elements.get('themeToggleBtn') as { click: () => void } | undefined;
    const themeLabel = elements.get('themeToggleLabel') as { textContent: string } | undefined;
    assert.ok(themeBtn, `${pageFile} missing #themeToggleBtn`);
    assert.equal(docAttrs.get('data-theme'), 'light');
    themeBtn.click();
    assert.equal(docAttrs.get('data-theme'), 'dark', `${pageFile} dark mode failed to toggle to dark`);
    assert.equal(themeLabel?.textContent, 'Light Mode');
    themeBtn.click();
    assert.equal(docAttrs.get('data-theme'), 'light', `${pageFile} dark mode failed to toggle back to light`);
    assert.equal(themeLabel?.textContent, 'Dark Mode');

    // Verify clicking every sidebar tab on each portal triggers zero errors
    for (const tabEl of tabEls) {
      assert.doesNotThrow(() => (tabEl as { click: () => void }).click(), `${pageFile} tab click crashed`);
    }
  }
});

test('Meta Cloud API preserves captionless damaged-goods images/documents/audio with hasMedia metadata & CB-01 fixes Excel scientific phones', () => {
  const payload = {
    entry: [
      {
        changes: [
          {
            value: {
              contacts: [{ wa_id: '919822001122', profile: { name: 'Ramesh Medical' } }],
              messages: [
                { id: 'wamid.img.1', from: '919822001122', type: 'image', image: { id: 'media_img_1' }, timestamp: '1700000100' },
                { id: 'wamid.doc.1', from: '919822001122', type: 'document', document: { id: 'media_doc_1', filename: 'POD_Sign.pdf', caption: 'Shortage 2 boxes' }, timestamp: '1700000105' },
                { id: 'wamid.aud.1', from: '919822001122', type: 'audio', audio: { voice: true }, timestamp: '1700000110' },
              ],
            },
          },
        ],
      },
    ],
  };

  const events = extractCloudApiReplyEvents(payload, '91');
  assert.equal(events.length, 3);
  assert.equal(events[0].hasMedia, true);
  assert.equal(events[0].mediaType, 'image');
  assert.equal(events[0].mediaId, 'media_img_1');
  assert.match(events[0].text, /photo without caption/i);

  assert.equal(events[1].hasMedia, true);
  assert.equal(events[1].mediaType, 'document');
  assert.equal(events[1].mediaFilename, 'POD_Sign.pdf');
  assert.equal(events[1].text, 'Shortage 2 boxes');

  assert.equal(events[2].hasMedia, true);
  assert.equal(events[2].mediaType, 'audio');
  assert.match(events[2].text, /voice note/i);

  // Verify CB-01 Validator code handles Tally/Marg scientific & .00 phone numbers cleanly
  const cb01 = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, '../../workflows/CB-01-dispatch-upload.json'), 'utf8')
  ) as { nodes: Array<{ name: string; parameters?: { jsCode?: string } }> };
  const valNode = cb01.nodes.find(n => n.name === 'Code: Audited Validator & Vendor Consolidator');
  assert.ok(valNode?.parameters?.jsCode);
  const valFn = new Function('$', '$input', valNode.parameters.jsCode);
  const out = valFn(
    (name: string) => ({
      first: () => ({ json: name.includes('Inspect') ? { fileName: 't.csv', fileHash: 'h1', tenantSlug: 'default-client' } : { tenant_id: 't1', exclude_by_hand: true, phone_map: {} } }),
      all: () => [
        { json: { 'Franchisee Name': 'Test Store (RMF101)', 'Dispatch Doc No.': 'DSP-99', Date: '2026-12-20', Mobile: '9876543210.00', Qty: 2, Total: 500 } },
        { json: { 'Franchisee Name': 'Sci Store (RMF102)', 'Dispatch Doc No.': 'DSP-100', Date: '2026-12-20', Mobile: '9.87654321E+09', Qty: 1, Total: 200 } },
      ],
    }),
    { all: () => [] }
  );
  const groups = JSON.parse(out[0].json.groupsJson as string) as Array<{ rmf_code: string; whatsapp_no: string }>;
  assert.equal(groups.find(g => g.rmf_code === 'RMF101')?.whatsapp_no, '919876543210');
  assert.equal(groups.find(g => g.rmf_code === 'RMF102')?.whatsapp_no, '919876543210');
});

test('Module 3 Payments: RBAC role tokens + CB-07 Payment Excel parser PAID vs UNPAID classification', () => {
  const acctSession = createSignedSessionToken(
    {
      userId: 'u-acct-1',
      username: 'accounts_lead',
      fullName: 'Accounts Lead',
      role: 'ACCOUNTS_MANAGER',
      tenantSlug: 'default-client',
      allowedStates: ['Maharashtra'],
      assignedDepartment: 'ACCOUNTS',
    },
    'pay-secret'
  );
  const parsed = verifySignedSessionToken(acctSession, 'pay-secret');
  assert.ok(parsed);
  assert.equal(parsed.role, 'ACCOUNTS_MANAGER');
  assert.equal(isRoleAllowed(parsed, ['SUPER_ADMIN', 'ACCOUNTS_MANAGER', 'ACCOUNTS_EXEC']), true);
  assert.equal(isRoleAllowed(parsed, ['SUPER_ADMIN', 'CALLBACK_MANAGER']), false);

  const cb07 = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, '../../workflows/CB-07-payment-upload.json'), 'utf8')
  ) as { nodes: Array<{ name: string; parameters?: { jsCode?: string } }> };
  const valNode = cb07.nodes.find(n => n.name === 'Code: Validate & Classify Payment Rows');
  assert.ok(valNode?.parameters?.jsCode);
  const valFn = new Function('$', '$input', valNode.parameters.jsCode);
  const out = valFn(
    (name: string) => ({
      first: () => ({
        json: name.includes('Inspect')
          ? {
              fileName: 'payments.xlsx',
              fileHash: 'h_pay',
              tenantSlug: 'default-client',
              autoNotifyPaid: true,
              autoCallUnpaid: true,
              forceTemplate: false,
            }
          : { tenant_id: 't1', auto_wa_on_paid: true, auto_call_on_unpaid: true, phone_map: {}, state_map: {} },
      }),
      all: () => [
        {
          json: {
            'Invoice No': 'INV-101',
            'Vendor Name': 'Ganesh Stores (RMF101)',
            'WhatsApp No': '9822001122',
            State: 'Maharashtra',
            'Invoice Amount': 45000,
            'Payment Status': 'PAID',
          },
        },
        {
          json: {
            'Invoice No': 'INV-102',
            'Vendor Name': 'Patel Traders (RMF102)',
            'WhatsApp No': '9825003344',
            State: 'Gujarat',
            'Invoice Amount': 60000,
            'Payment Status': 'NOT PAID',
          },
        },
      ],
    }),
    { all: () => [] }
  );
  assert.equal(out[0].json.gatesPassed, true);
  assert.equal(out[0].json.paidRows, 1);
  assert.equal(out[0].json.unpaidRows, 1);
  const invs = JSON.parse(out[0].json.invoicesJson as string) as Array<{ invoice_no: string; current_status: string; pending_amount: number }>;
  assert.equal(invs.find(i => i.invoice_no === 'INV-101')?.current_status, 'PAID');
  assert.equal(invs.find(i => i.invoice_no === 'INV-101')?.pending_amount, 0);
  assert.equal(invs.find(i => i.invoice_no === 'INV-102')?.current_status, 'UNPAID');
  assert.equal(invs.find(i => i.invoice_no === 'INV-102')?.pending_amount, 60000);
});

test('Dedicated Care Admin & Payment Admin env logins isolate /care and /payments while Super Admin accesses all pages', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-dept-lock-'));
  const clientUiDir = path.resolve(import.meta.dirname, '../../client-ui');
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'simulator',
    JOURNAL_DIR: tmpDir,
    CLIENT_UI_DIR: clientUiDir,
    DASHBOARD_PASSWORD: 'super_secret_all',
    CALLBACK_ADMIN_USERNAME: 'callback_admin',
    CALLBACK_ADMIN_PASSWORD: 'cb_secret_only',
    CARE_ADMIN_USERNAME: 'care_admin',
    CARE_ADMIN_PASSWORD: 'care_secret_only',
    PAYMENT_ADMIN_USERNAME: 'payment_admin',
    PAYMENT_ADMIN_PASSWORD: 'pay_secret_only',
  });
  const journal = new RecoveryJournal(tmpDir);
  const metrics = createMetrics();
  const { sender } = createMockSender(true);
  const server = createHttpServer(config, sender, journal, metrics);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function loginAs(username: string, password: string): Promise<{ location: string; cookie: string }> {
    const res = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username, password }).toString(),
    });
    assert.equal(res.status, 302);
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0] || '';
    return { location: res.headers.get('location') || '', cookie };
  }

  // Care Admin: lands on /care, blocked (403) from /callback and /payments, / redirects to /care
  const care = await loginAs('care_admin', 'care_secret_only');
  assert.equal(care.location, '/care');
  assert.equal((await fetch(`${baseUrl}/care`, { headers: { Cookie: care.cookie } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/callback`, { headers: { Cookie: care.cookie } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/payments`, { headers: { Cookie: care.cookie } })).status, 403);
  const careRoot = await fetch(`${baseUrl}/`, { redirect: 'manual', headers: { Cookie: care.cookie } });
  assert.equal(careRoot.status, 302);
  assert.equal(careRoot.headers.get('location'), '/care');

  // Payment Admin: lands on /payments, blocked (403) from /callback and /care, / redirects to /payments
  const pay = await loginAs('payment_admin', 'pay_secret_only');
  assert.equal(pay.location, '/payments');
  assert.equal((await fetch(`${baseUrl}/payments`, { headers: { Cookie: pay.cookie } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/callback`, { headers: { Cookie: pay.cookie } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/care`, { headers: { Cookie: pay.cookie } })).status, 403);
  const payRoot = await fetch(`${baseUrl}/`, { redirect: 'manual', headers: { Cookie: pay.cookie } });
  assert.equal(payRoot.status, 302);
  assert.equal(payRoot.headers.get('location'), '/payments');

  // Super Admin: opens all portals cleanly
  const sup = await loginAs('admin', 'super_secret_all');
  assert.equal(sup.location, '/');
  assert.equal((await fetch(`${baseUrl}/`, { headers: { Cookie: sup.cookie } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/callback`, { headers: { Cookie: sup.cookie } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/care`, { headers: { Cookie: sup.cookie } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/payments`, { headers: { Cookie: sup.cookie } })).status, 200);
});

test('Production Upgrade: HTTPS Secure cookie flag, /api/system/readiness, /self-test, /branding, & Meta media proxy', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-prod-upgrade-'));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === 'string' ? input : input.toString();
    if (u.startsWith('https://graph.facebook.com/') && u.includes('media_img_99')) {
      return new Response(
        JSON.stringify({ url: 'https://cdn.example.invalid/media_img_99.jpg', mime_type: 'image/jpeg', file_size: 4 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u === 'https://cdn.example.invalid/media_img_99.jpg') {
      return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const mockN8n = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  const n8nOrigin = await startServer(mockN8n);
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'cloud_api',
    WA_CLOUD_ENABLED: 'true',
    WA_PHONE_NUMBER_ID: '12345',
    WA_ACCESS_TOKEN: 'EAA_PROD_TEST',
    DASHBOARD_PASSWORD: 'StrongPassword#2026',
    N8N_WEBHOOK_BASE: n8nOrigin,
    JOURNAL_DIR: tmpDir,
  });
  const server = createHttpServer(config, createMockSender(true).sender, new RecoveryJournal(tmpDir), createMetrics());
  const baseUrl = await startServer(server);

  t.after(() => {
    globalThis.fetch = originalFetch;
    server.close();
    mockN8n.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. HTTPS proxy header adds Secure attribute to session cookie
  const httpsLogin = await originalFetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Forwarded-Proto': 'https',
    },
    body: new URLSearchParams({ password: 'StrongPassword#2026' }).toString(),
  });
  assert.equal(httpsLogin.status, 302);
  const setCookie = httpsLogin.headers.get('set-cookie') || '';
  assert.match(setCookie, /; Secure/i);
  const cookie = setCookie.split(';')[0] || '';

  // 2. Readiness, Self-Test & Branding endpoints respond cleanly
  const rdyRes = await originalFetch(`${baseUrl}/api/system/readiness?tenant_slug=default-client`, { headers: { Cookie: cookie } });
  assert.equal(rdyRes.status, 200);
  const rdyJson = (await rdyRes.json()) as { ok: boolean; checks: Array<{ key: string }> };
  assert.equal(rdyJson.ok, true);
  assert.ok(rdyJson.checks.length >= 6);

  const stRes = await originalFetch(`${baseUrl}/api/system/self-test?tenant_slug=default-client`, {
    method: 'POST',
    headers: { Cookie: cookie },
  });
  assert.equal(stRes.status, 200);
  const stJson = (await stRes.json()) as { results: Array<{ suite: string }> };
  assert.equal(stJson.results.length, 6);

  const brRes = await originalFetch(`${baseUrl}/api/system/branding?tenant_slug=default-client`, { headers: { Cookie: cookie } });
  assert.equal(brRes.status, 200);
  const brJson = (await brRes.json()) as { branding: { brand_name: string } };
  assert.equal(brJson.branding.brand_name, 'CB Ops Suite');

  // 3. Meta Media Proxy streams evidence image without exposing WA_ACCESS_TOKEN
  const medRes = await originalFetch(`${baseUrl}/api/system/whatsapp/media/media_img_99`, { headers: { Cookie: cookie } });
  assert.equal(medRes.status, 200);
  assert.equal(medRes.headers.get('content-type'), 'image/jpeg');
  const medBytes = Buffer.from(await medRes.arrayBuffer());
  assert.equal(medBytes.length, 4);
});
