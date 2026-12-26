import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.ts';
import { RecoveryJournal } from '../src/journal.ts';
import { SettingsStore } from '../src/settings-store.ts';
import { createHttpServer } from '../src/server.ts';
import { forwardReplyToN8n, replayPendingJournal } from '../src/forwarder.ts';
import { extractCloudApiReplyEvents, extractCloudApiStatusEvents } from '../src/cloud-api.ts';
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
    qrCodeDataUrl: null,
    qrRawString: null,
    userJid: connected ? '919800000001@s.whatsapp.net' : null,
    userPhone: connected ? '919800000001' : null,
    userName: connected ? 'Scale Test Device' : null,
    async sendTextMessage(target: string, text: string) {
      if (!connected) throw new Error('Not connected');
      sentCalls.push({ target, text });
      return {
        sent: true,
        messageId: `baileys_scale_${sentCalls.length}`,
        to: target.replace(/\D/g, ''),
        chatId: `${target.replace(/\D/g, '')}@c.us`,
      };
    },
    getRecentActivity() {
      return [...activity];
    },
    recordActivity(item: ActivityItem) {
      activity.unshift(item);
      if (activity.length > 25) activity.pop();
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
  if (!addr || typeof addr === 'string') throw new Error('Unexpected address');
  return `http://127.0.0.1:${addr.port}`;
}

test('E2E Full Lifecycle & Scale Burst: Auth -> Upload -> Cloud Buttons -> Batch Webhooks -> Statuses -> Report -> Settings -> Logout', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-e2e-scale-'));
  const clientUiDir = path.resolve(import.meta.dirname, '../../client-ui');
  const appSecret = 'scale_meta_secret_2026';

  const capturedReplies: Array<Record<string, unknown>> = [];
  const capturedStatuses: Array<Record<string, unknown>> = [];
  const proxiedPaths: string[] = [];
  const metaPayloads: Array<Record<string, unknown>> = [];

  // Mock Meta Graph API so Cloud API template sends work end-to-end without live tokens hitting Facebook
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.startsWith('https://graph.facebook.com/')) {
      const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      metaPayloads.push(parsed);
      return new Response(
        JSON.stringify({ messages: [{ id: `wamid.mock.${metaPayloads.length}` }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const mockN8n = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const urlPath = req.url || '/';

    if (req.method === 'GET' && urlPath === '/healthz') {
      res.writeHead(200);
      res.end('ok');
      return;
    }

    if (req.method === 'GET' && urlPath.startsWith('/webhook/')) {
      res.writeHead(404);
      res.end('The requested webhook is not registered for GET.');
      return;
    }

    proxiedPaths.push(urlPath);
    if (urlPath === '/webhook/cb-whatsapp-reply') {
      capturedReplies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (urlPath === '/webhook/cb-whatsapp-status') {
      capturedStatuses.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: urlPath }));
  });

  const n8nOrigin = await startServer(mockN8n);
  const config = loadConfig({
    PORT: '0',
    PROVIDER_MODE: 'cloud_api',
    WA_CLOUD_ENABLED: 'true',
    WA_PHONE_NUMBER_ID: '100200300',
    WA_ACCESS_TOKEN: 'EAA_MOCK_TOKEN',
    WA_VERIFY_TOKEN: 'verify_scale_tok',
    WA_APP_SECRET: appSecret,
    DASHBOARD_PASSWORD: 'e2e_password_2026',
    GATEWAY_API_KEY: 'cbwa_scale_api_key_999',
    CLIENT_UI_DIR: clientUiDir,
    N8N_WEBHOOK_BASE: n8nOrigin,
    N8N_REPLY_WEBHOOK_URL: `${n8nOrigin}/webhook/cb-whatsapp-reply`,
    N8N_STATUS_WEBHOOK_URL: `${n8nOrigin}/webhook/cb-whatsapp-status`,
    JOURNAL_DIR: tmpDir,
  });

  const journal = new RecoveryJournal(tmpDir);
  const settingsStore = new SettingsStore(tmpDir, config);
  const metrics = createMetrics();
  const { sender } = createMockSender(true);
  const server = createHttpServer(config, sender, journal, metrics, settingsStore);
  const baseUrl = await startServer(server);

  t.after(() => {
    globalThis.fetch = originalFetch;
    server.close();
    mockN8n.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Login gate + static assets protection
  const unauthJs = await originalFetch(`${baseUrl}/riyansh-app.js`, { redirect: 'manual' });
  assert.equal(unauthJs.status, 302);

  const loginRes = await originalFetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'password=e2e_password_2026',
  });
  assert.equal(loginRes.status, 302);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0] || '';
  assert.match(cookie, /^cb_wa_auth_session=/);

  // Authenticated portal assets load cleanly & retired /ops-classic redirects to /
  const [htmlRes, jsRes, careJsRes, classicRes] = await Promise.all([
    originalFetch(`${baseUrl}/`, { headers: { Cookie: cookie } }),
    originalFetch(`${baseUrl}/riyansh-app.js`, { headers: { Cookie: cookie } }),
    originalFetch(`${baseUrl}/care-app.js`, { headers: { Cookie: cookie } }),
    originalFetch(`${baseUrl}/ops-classic`, { headers: { Cookie: cookie }, redirect: 'manual' }),
  ]);
  assert.equal(htmlRes.status, 200);
  assert.equal(jsRes.status, 200);
  assert.equal(careJsRes.status, 200);
  assert.equal(classicRes.status, 302);
  assert.equal(classicRes.headers.get('location'), '/');

  // 2. Upload, Followup, Report, and Settings proxy endpoints work via cookie
  const form = new FormData();
  form.append('tenant_slug', 'default-client');
  form.append('file', new Blob(['col\nval\n'], { type: 'text/csv' }), 'scale.csv');
  const uploadRes = await originalFetch(`${baseUrl}/api/system/upload`, {
    method: 'POST',
    headers: { Cookie: cookie },
    body: form,
  });
  assert.equal(uploadRes.status, 200);

  const settingsRes = await originalFetch(`${baseUrl}/api/system/settings`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'get', tenant_slug: 'default-client' }),
  });
  assert.equal(settingsRes.status, 200);

  const reportRes = await originalFetch(`${baseUrl}/api/system/report/daily`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dry_run: true, state_filter: 'Maharashtra', wa_status_filter: 'DELIVERED' }),
  });
  assert.equal(reportRes.status, 200);
  assert.ok(proxiedPaths.includes('/webhook/cb-dispatch-upload'));
  assert.ok(proxiedPaths.includes('/webhook/cb-client-settings'));
  assert.ok(proxiedPaths.includes('/webhook/cb-daily-report'));

  // 3. Outbound template send with quick-reply buttons builds valid Meta Graph payload
  const sendTplRes = await originalFetch(`${baseUrl}/api/messages/send-template`, {
    method: 'POST',
    headers: { 'X-API-Key': 'cbwa_scale_api_key_999', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phone: '9876543210',
      templateName: 'cb_delivery_confirm_v1',
      languageCode: 'en',
      params: ['1st Follow-Up', 'Vendor A'],
      buttons: [
        { index: 0, payload: 'CB_YES:11111111-1111-1111-1111-111111111111' },
        { index: 1, payload: 'CB_NO:11111111-1111-1111-1111-111111111111' },
      ],
    }),
  });
  assert.equal(sendTplRes.status, 200);
  const sendTplJson = (await sendTplRes.json()) as { sent: boolean; messageId: string };
  assert.equal(sendTplJson.sent, true);
  assert.equal(metaPayloads.length, 1);

  // 4. Multi-entry + multi-message Meta webhook burst (20 replies + 20 statuses in 1 payload)
  const burstPayload = {
    entry: [
      {
        changes: [
          {
            value: {
              messages: Array.from({ length: 10 }, (_, idx) => ({
                id: `wamid.burst.msg.a.${idx}`,
                from: `9198000000${String(idx).padStart(2, '0')}`,
                timestamp: '1760000200',
                type: 'button',
                button: {
                  text: idx % 2 === 0 ? 'Yes, Received' : 'No, Not Arrived',
                  payload: `${idx % 2 === 0 ? 'CB_YES' : 'CB_NO'}:11111111-1111-1111-1111-1111111111${String(idx).padStart(2, '0')}`,
                },
              })),
              statuses: Array.from({ length: 10 }, (_, idx) => ({
                id: `wamid.burst.st.a.${idx}`,
                status: idx % 2 === 0 ? 'delivered' : 'read',
                recipient_id: `9198000000${String(idx).padStart(2, '0')}`,
                timestamp: '1760000205',
              })),
            },
          },
        ],
      },
      {
        changes: [
          {
            value: {
              messages: Array.from({ length: 10 }, (_, idx) => ({
                id: `wamid.burst.msg.b.${idx}`,
                from: `9198111111${String(idx).padStart(2, '0')}`,
                timestamp: '1760000210',
                interactive: { button_reply: { id: `CB_YES:22222222-2222-2222-2222-2222222222${String(idx).padStart(2, '0')}`, title: 'Yes' } },
              })),
              statuses: Array.from({ length: 10 }, (_, idx) => ({
                id: `wamid.burst.st.b.${idx}`,
                status: 'sent',
                recipient_id: `9198111111${String(idx).padStart(2, '0')}`,
                timestamp: '1760000215',
              })),
            },
          },
        ],
      },
    ],
  };

  assert.equal(extractCloudApiReplyEvents(burstPayload).length, 20);
  assert.equal(extractCloudApiStatusEvents(burstPayload).length, 20);

  const rawBurst = Buffer.from(JSON.stringify(burstPayload), 'utf8');
  const burstSig = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBurst).digest('hex');
  const burstRes = await originalFetch(`${baseUrl}/webhook/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': burstSig },
    body: rawBurst,
  });
  assert.equal(burstRes.status, 200);

  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(capturedReplies.length, 20);
  assert.equal(capturedStatuses.length, 20);

  // 5. Concurrent flood (200 parallel API requests) -> 0 crashes, 100% 200 OK
  const floodReqs = Array.from({ length: 200 }, (_, i) => {
    if (i % 4 === 0) {
      return originalFetch(`${baseUrl}/api/status`);
    }
    if (i % 4 === 1) {
      return originalFetch(`${baseUrl}/api/system/health`, {
        headers: { 'X-API-Key': 'cbwa_scale_api_key_999' },
      });
    }
    if (i % 4 === 2) {
      return originalFetch(`${baseUrl}/api/messages/send-template`, {
        method: 'POST',
        headers: { 'X-API-Key': 'cbwa_scale_api_key_999', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: `980000${String(i).padStart(4, '0')}`,
          templateName: 'cb_delivery_confirm_v1',
          params: ['1st Follow-Up', `Vendor ${i}`],
        }),
      });
    }
    return originalFetch(`${baseUrl}/api/system/report/daily`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dry_run: true, page: 1, page_size: 50 }),
    });
  });

  const floodResponses = await Promise.all(floodReqs);
  for (const r of floodResponses) {
    assert.equal(r.status, 200);
  }

  // 6. Malformed JSON & oversized payload (>5MB) do not crash server
  const badJsonRes = await originalFetch(`${baseUrl}/api/messages/send`, {
    method: 'POST',
    headers: { 'X-API-Key': 'cbwa_scale_api_key_999', 'Content-Type': 'application/json' },
    body: '{broken-json',
  });
  assert.ok(badJsonRes.status >= 400 && badJsonRes.status < 600);

  const oversizedRes = await originalFetch(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'x=' + 'a'.repeat(5 * 1024 * 1024 + 1024),
  }).catch(() => null);
  if (oversizedRes) {
    assert.equal(oversizedRes.status, 413);
  }

  // Server remains healthy after bad & oversized payloads
  const postStressStatus = await originalFetch(`${baseUrl}/health/live`);
  assert.equal(postStressStatus.status, 200);
});

test('Scale RecoveryJournal: 150 concurrent failed events + single-flight atomic replay drops 0 events', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-journal-scale-'));
  let rejectWebhook = true;
  const replayedIds = new Set<string>();

  const mockN8n = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (rejectWebhook) {
      res.writeHead(503);
      res.end('down');
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messageId: string };
    replayedIds.add(body.messageId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  const n8nOrigin = await startServer(mockN8n);
  const config = loadConfig({
    PORT: '0',
    JOURNAL_DIR: tmpDir,
    N8N_REPLY_WEBHOOK_URL: `${n8nOrigin}/webhook/cb-whatsapp-reply`,
    N8N_MAX_RETRIES: '1',
    N8N_RETRY_DELAY_MS: '1',
    N8N_TIMEOUT_MS: '3000',
  });
  const journal = new RecoveryJournal(tmpDir);

  t.after(() => {
    mockN8n.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 150 concurrent webhook forwards while n8n is down
  await Promise.all(
    Array.from({ length: 150 }, (_, idx) =>
      forwardReplyToN8n(
        {
          fromMe: false,
          messageId: `j_scale_${idx}`,
          from: `91980000${String(idx).padStart(4, '0')}@c.us`,
          phone: `91980000${String(idx).padStart(4, '0')}`,
          text: '1',
          timestamp: new Date().toISOString(),
          provider: 'simulator',
        },
        config,
        journal
      )
    )
  );

  assert.equal(journal.getPendingCount(), 150);

  // Re-initialize from disk to confirm persistence
  const reloadedJournal = new RecoveryJournal(tmpDir);
  assert.equal(reloadedJournal.getPendingCount(), 150);

  // Restore n8n and invoke two concurrent replay cycles -> single-flight prevents duplicates
  rejectWebhook = false;
  const [repA, repB] = await Promise.all([
    replayPendingJournal(config, reloadedJournal),
    replayPendingJournal(config, reloadedJournal),
  ]);

  assert.equal(repA.replayed, 150);
  assert.equal(repB.replayed, 150); // shared in-flight promise
  assert.equal(replayedIds.size, 150);
  assert.equal(reloadedJournal.getPendingCount(), 0);
});

test('Scale Benchmark: CB-01 validator/consolidator handles 5,000 dispatch rows across 500 vendors cleanly', () => {
  const cb01Path = path.resolve(import.meta.dirname, '../../workflows/CB-01-dispatch-upload.json');
  const cb01 = JSON.parse(fs.readFileSync(cb01Path, 'utf8')) as {
    nodes: Array<{ name: string; parameters?: { jsCode?: string } }>;
  };
  const node = cb01.nodes.find(n => n.name === 'Code: Audited Validator & Vendor Consolidator');
  assert.ok(node?.parameters?.jsCode);

  const syntheticRows = Array.from({ length: 5000 }, (_, i) => {
    const vIdx = i % 500;
    return {
      'Sr. No.': i + 1,
      Date: '10-12-2026',
      'Invoice No.': `INV-${10000 + i}`,
      'Franchisee Name': `Vendor Franchise ${vIdx} (RMF${String(vIdx).padStart(4, '0')})`,
      'Franchisee Number': `98${String(10000000 + vIdx).padStart(8, '0')}`,
      State: vIdx % 2 === 0 ? 'Maharashtra' : 'Gujarat',
      'Franchisee Location': vIdx % 2 === 0 ? 'Pune' : 'Ahmedabad',
      Distributor: 'National Dist',
      'Product Name': `SKU-${i % 20}`,
      Qty: 2,
      Total: 500,
      'Dispatch Doc No.': `DSP-${Math.floor(i / 2)}`,
      'Delivery Mode': i === 4999 ? 'By Hand' : 'By Courier',
      'Courier Name': 'DTDC',
    };
  });

  const fn = new Function('$', node.parameters.jsCode);
  const fakeDollar = (name: string) => ({
    first: () => ({
      json:
        name === 'Code: Inspect File & SHA-256'
          ? { fileName: '5k_scale.xlsx', fileHash: 'abc123' }
          : { tenant_id: '11111111-1111-1111-1111-111111111111', exclude_by_hand: true, phone_map: {} },
    }),
    all: () => syntheticRows.map(r => ({ json: r })),
  });

  const start = Date.now();
  const res = fn(fakeDollar) as Array<{ json: { gatesPassed: boolean; groupedVendors: number; validItemRows: number; skippedRows: number } }>;
  const elapsedMs = Date.now() - start;

  assert.equal(res[0]?.json.gatesPassed, true);
  assert.equal(res[0]?.json.groupedVendors, 500);
  assert.equal(res[0]?.json.validItemRows, 4999);
  assert.equal(res[0]?.json.skippedRows, 1);
  assert.ok(elapsedMs < 3000, `5,000 rows consolidation took ${elapsedMs}ms`);
});

test('All 9 n8n Workflows (CB-00..CB-08): valid JSON, syntax-valid Code nodes, env API keys, Cloud API fast pacing, & CB-03/CB-04 logic', () => {
  const wfDir = path.resolve(import.meta.dirname, '../../workflows');
  const files = fs.readdirSync(wfDir).filter(f => f.endsWith('.json')).sort();
  assert.equal(files.length, 9);

  let codeCount = 0;
  let pgCount = 0;

  for (const file of files) {
    const raw = fs.readFileSync(path.join(wfDir, file), 'utf8');
    assert.ok(!raw.includes('cbwa_f51639ffb3230a9faa1ad8bdec34a3b0ef3dbd1c0236d3b7'), `${file} still contains hardcoded API key`);
    const wf = JSON.parse(raw) as {
      id?: string;
      settings?: { errorWorkflow?: string };
      nodes: Array<{
        name: string;
        type: string;
        onError?: string;
        retryOnFail?: boolean;
        parameters?: { jsCode?: string; query?: string; options?: { queryReplacement?: string; timeout?: number } };
      }>;
    };
    assert.ok(wf.id && wf.id.trim().length > 0, `${file} must have a fixed top-level id`);
    if (!file.startsWith('CB-00')) {
      assert.equal(wf.settings?.errorWorkflow, 'cb00GlobalErr001', `${file} must bind global errorWorkflow cb00GlobalErr001`);
    }
    for (const node of wf.nodes) {
      assert.notEqual(node.type, 'n8n-nodes-base.emailSend', `${file}: SMTP/emailSend node ${node.name} must not exist so workflow publishes cleanly`);
      if (node.type === 'n8n-nodes-base.code' && node.parameters?.jsCode) {
        new Function('$', '$input', `return (async () => { ${node.parameters.jsCode} })`);
        codeCount++;
      }
      if (node.type === 'n8n-nodes-base.postgres' && node.parameters?.query) {
        pgCount++;
        const matches = [...node.parameters.query.matchAll(/\$(\d+)/g)];
        if (matches.length > 0) {
          assert.ok(node.parameters.options?.queryReplacement, `${file}: missing queryReplacement in ${node.name}`);
        }
        if (file.startsWith('CB-02') && (node.name.includes('Update Stage') || node.name.includes('Unlock'))) {
          assert.equal(node.onError, 'continueRegularOutput', `${file}: loop PG node ${node.name} must not halt batch on single-item error`);
        }
      }
      if (file.startsWith('CB-03') && node.name === 'HTTP: Triage Care Issue') {
        assert.ok((node.parameters?.options?.timeout ?? 0) >= 25000, 'CB-03 Triage timeout must be >= 25s');
        assert.equal(node.retryOnFail, true, 'CB-03 Triage must retry transient LLM failures');
      }
      if ((file.startsWith('CB-07') || file.startsWith('CB-08')) && node.type === 'n8n-nodes-base.httpRequest') {
        assert.equal(node.retryOnFail, true, `${file}: HTTP node ${node.name} must enable retryOnFail`);
      }
    }
  }
  assert.ok(codeCount >= 10 && pgCount >= 6);

  // Verify Fast-Path SQL only claims WAMID when handled, never blocking CB-03 fallback
  const dbTs = fs.readFileSync(path.resolve(import.meta.dirname, '../src/db.ts'), 'utf8');
  assert.ok(dbTs.includes('should_handle AS') && dbTs.includes('existing_wamid AS'), 'applyFastPathReply must guard claim_wamid with should_handle & existing_wamid');

  // Verify CB-02 Cloud API fast pacing (0.2s) vs Baileys anti-ban pacing (4-9s)
  const cb02 = JSON.parse(fs.readFileSync(path.join(wfDir, 'CB-02-consolidated-followup.json'), 'utf8')) as {
    nodes: Array<{ name: string; parameters?: { jsCode?: string } }>;
  };
  const cb02Fmt = cb02.nodes.find(n => n.name === 'Code: Format Consolidated 2-Option Msg');
  assert.ok(cb02Fmt?.parameters?.jsCode);
  const fmtFn = new Function('$', '$input', cb02Fmt.parameters.jsCode);
  const sampleRow = {
    group_id: '11111111-1111-1111-1111-111111111111',
    rmf_code: 'RMF01',
    enterprise_name: 'Vendor One',
    whatsapp_no: '9876543210',
    target_stage: 'DAY_3',
    billing_date: '10-12-2026',
    dispatch_nos: 'DSP-1',
    invoice_nos: 'INV-1',
    courier_names: 'DTDC',
    item_count: 2,
    total_amount: 1000,
    product_summary: '2 x Item',
  };
  const cloudRes = fmtFn(
    (name: string) => ({ first: () => ({ json: name.includes('Gateway') ? { cloudApiEnabled: true } : {} }) }),
    { first: () => ({ json: sampleRow }) }
  ) as Array<{ json: { delay_seconds: number; template_buttons: Array<{ payload: string }> } }>;
  assert.equal(cloudRes[0]?.json.delay_seconds, 0.2);
  assert.equal(cloudRes[0]?.json.template_buttons[0]?.payload, 'CB_YES:11111111-1111-1111-1111-111111111111');

  const baileysRes = fmtFn(
    (name: string) => ({ first: () => ({ json: name.includes('Gateway') ? { cloudApiEnabled: false } : {} }) }),
    { first: () => ({ json: sampleRow }) }
  ) as Array<{ json: { delay_seconds: number } }>;
  assert.ok((baileysRes[0]?.json.delay_seconds ?? 0) >= 4 && (baileysRes[0]?.json.delay_seconds ?? 0) <= 9);

  // Verify CB-03 clickable button & text classification
  const cb03 = JSON.parse(fs.readFileSync(path.join(wfDir, 'CB-03-reply-handler.json'), 'utf8')) as {
    nodes: Array<{ name: string; parameters?: { jsCode?: string } }>;
  };
  const cb03Cls = cb03.nodes.find(n => n.name === 'Code: Classify 1 / 2 / Custom Message');
  assert.ok(cb03Cls?.parameters?.jsCode);
  const clsFn = new Function('$json', cb03Cls.parameters.jsCode);
  const btnYes = clsFn({ body: { phone: '9876543210', text: 'Yes, Received', buttonPayload: 'CB_YES:11111111-1111-1111-1111-111111111111' } }) as Array<{ json: { intent: string; targetGroupId: string } }>;
  assert.equal(btnYes[0]?.json.intent, 'YES');
  assert.equal(btnYes[0]?.json.targetGroupId, '11111111-1111-1111-1111-111111111111');
  const btnNo = clsFn({ body: { phone: '9876543210', text: '2', buttonPayload: 'CB_NO:22222222-2222-2222-2222-222222222222' } }) as Array<{ json: { intent: string; targetGroupId: string } }>;
  assert.equal(btnNo[0]?.json.intent, 'NO');
  assert.equal(btnNo[0]?.json.targetGroupId, '22222222-2222-2222-2222-222222222222');
  const escMsg = clsFn({ body: { phone: '9876543210', text: '2 boxes damaged in transit' } }) as Array<{ json: { intent: string } }>;
  assert.equal(escMsg[0]?.json.intent, 'CUSTOM_MESSAGE');

  // Verify CB-04 multi-filter clamping
  const cb04 = JSON.parse(fs.readFileSync(path.join(wfDir, 'CB-04-daily-report.json'), 'utf8')) as {
    nodes: Array<{ name: string; parameters?: { jsCode?: string } }>;
  };
  const cb04Norm = cb04.nodes.find(n => n.name === 'Code: Normalize Report Params');
  assert.ok(cb04Norm?.parameters?.jsCode);
  const normFn = new Function('$json', cb04Norm.parameters.jsCode);
  const normRes = normFn({
    headers: {},
    body: {
      state_filter: 'Maharashtra',
      city_filter: 'Pune',
      wa_status_filter: 'delivered',
      page_size: 99999,
      days_back: 9999,
      date_from: '2026-12-01',
      date_to: '2026-12-16',
    },
  }) as Array<{ json: { page_size: number; days_back: number; wa_status_filter: string; state_filter: string; city_filter: string } }>;
  assert.equal(normRes[0]?.json.page_size, 500);
  assert.equal(normRes[0]?.json.days_back, 365);
  assert.equal(normRes[0]?.json.wa_status_filter, 'DELIVERED');
  assert.equal(normRes[0]?.json.state_filter, 'Maharashtra');
  assert.equal(normRes[0]?.json.city_filter, 'Pune');
});
