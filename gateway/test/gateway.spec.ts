import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
import { extractCloudApiReplyEvent } from '../src/cloud-api.ts';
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
});

test('JSON dashboard auth flow (/api/auth/check, /api/auth/login, /api/auth/logout) protects QR & routes', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-auth-'));
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'baileys',
    JOURNAL_DIR: tmpDir,
    DASHBOARD_PASSWORD: 'simple123',
  });
  const journal = new RecoveryJournal(tmpDir);
  const settingsStore = new SettingsStore(tmpDir, config);
  const metrics = createMetrics();
  const { sender } = createMockSender(false);
  const server = createHttpServer(config, sender, journal, metrics, settingsStore);
  const baseUrl = await startServer(server);

  t.after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Unauthenticated check & /api/qr are blocked
  const check0 = await fetch(`${baseUrl}/api/auth/check`);
  assert.equal(check0.status, 401);
  const qr0 = await fetch(`${baseUrl}/api/qr`);
  assert.equal(qr0.status, 401);

  // Wrong password fails cleanly
  const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);

  // Valid password sets session cookie
  const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'simple123' }),
  });
  assert.equal(goodLogin.status, 200);
  const rawCookie = goodLogin.headers.get('set-cookie') || '';
  const cookiePair = rawCookie.split(';')[0] || '';
  assert.match(cookiePair, /^cb_wa_auth_session=/);

  // Authenticated check & /api/qr succeed with cookie
  const check1 = await fetch(`${baseUrl}/api/auth/check`, { headers: { Cookie: cookiePair } });
  assert.equal(check1.status, 200);
  const checkJson = (await check1.json()) as { authenticated: boolean; passwordRequired: boolean };
  assert.equal(checkJson.authenticated, true);
  assert.equal(checkJson.passwordRequired, true);

  const qr1 = await fetch(`${baseUrl}/api/qr`, { headers: { Cookie: cookiePair } });
  assert.equal(qr1.status, 200);

  // Logout clears cookie
  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookiePair },
  });
  assert.equal(logoutRes.status, 200);
  assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/);
});
