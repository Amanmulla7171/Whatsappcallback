const SHARED_STYLES = `
  :root {
    color-scheme: light;
    --bg: #f8fafc;
    --card: #ffffff;
    --surface-2: #f1f5f9;
    --border: #e2e8f0;
    --border-strong: #cbd5e1;
    --text: #0f172a;
    --muted: #64748b;
    --green: #25d366;
    --green-text: #157b3b;
    --blue: #2563eb;
    --red: #dc2626;
    --amber: #d97706;
  }
  [data-theme='dark'] {
    color-scheme: dark;
    --bg: #0b1120;
    --card: #11192a;
    --surface-2: #172238;
    --border: #233046;
    --border-strong: #334155;
    --text: #f1f5f9;
    --muted: #94a3b8;
    --green: #25d366;
    --green-text: #4ade80;
    --blue: #60a5fa;
    --red: #f87171;
    --amber: #fbbf24;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: "Plus Jakarta Sans", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { background: var(--bg); color: var(--text); padding: 24px; line-height: 1.5; }
  .container { max-width: 1180px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding: 14px 18px; margin-bottom: 20px; border: 1px solid var(--border); background: var(--card); border-radius: 12px; box-shadow: 0 1px 3px rgba(15,23,42,0.06); }
  .brand-row { display: flex; align-items: center; gap: 12px; }
  .brand-mark { width: 36px; height: 36px; border-radius: 10px; background: linear-gradient(135deg, #25d366, #15803d); color: #fff; font-weight: 800; font-size: 13px; display: grid; place-items: center; }
  h1 { font-size: 18px; font-weight: 800; letter-spacing: -0.02em; }
  .sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .nav { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .nav-link { text-decoration: none; padding: 7px 12px; border-radius: 8px; font-size: 12.5px; font-weight: 600; color: var(--muted); border: 1px solid var(--border); background: var(--surface-2); }
  .nav-link:hover { color: var(--text); border-color: var(--border-strong); }
  .nav-link.active { background: rgba(37, 211, 102, 0.14); color: var(--green-text); border-color: rgba(37, 211, 102, 0.45); font-weight: 700; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; margin-bottom: 20px; }
  .two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 18px; margin-bottom: 20px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px; margin-bottom: 18px; box-shadow: 0 1px 2px rgba(15,23,42,0.04); }
  .stat-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin-bottom: 6px; font-weight: 700; }
  .stat-val { font-size: 16px; font-weight: 700; word-break: break-all; }
  .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .badge-ok { background: rgba(37, 211, 102, 0.16); color: var(--green-text); }
  .badge-warn { background: rgba(245, 158, 11, 0.16); color: var(--amber); }
  .badge-err { background: rgba(239, 68, 68, 0.16); color: var(--red); }
  .badge-info { background: rgba(37, 99, 235, 0.14); color: var(--blue); }
  label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 6px; font-weight: 600; }
  input, textarea { width: 100%; background: var(--card); border: 1px solid var(--border-strong); color: var(--text); padding: 9px 11px; border-radius: 8px; font-size: 13px; margin-bottom: 12px; outline: none; }
  input:focus, textarea:focus { border-color: var(--blue); }
  .btn { padding: 8px 14px; border: none; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
  .btn-sm { padding: 5px 10px; font-size: 12px; }
  .btn-primary { background: var(--blue); color: #fff; }
  .btn-green { background: var(--green); color: #052e16; font-weight: 700; }
  .btn-danger { background: rgba(220,38,38,0.14); color: var(--red); border: 1px solid rgba(220,38,38,0.4); }
  .btn-ghost { background: var(--card); color: var(--text); border: 1px solid var(--border-strong); }
  .btn-ghost:hover { background: var(--surface-2); }
  .result { margin-top: 10px; font-size: 12px; font-family: monospace; white-space: pre-wrap; color: var(--text); background: var(--surface-2); padding: 10px; border-radius: 8px; display: none; border: 1px solid var(--border); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; color: var(--muted); }
  .code-box { background: var(--surface-2) !important; border: 1px solid var(--border) !important; color: var(--text) !important; }
  .code-box { background: #090d16; border: 1px solid #1e293b; border-radius: 8px; padding: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: #e2e8f0; white-space: pre-wrap; word-break: break-all; margin-bottom: 10px; }
`;

const THEME_INIT_SCRIPT = `<script>(function(){try{var s=localStorage.getItem('cb_portal_theme_v1');var t=(s==='dark'||s==='light')?s:(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');document.documentElement.setAttribute('data-theme',t);}catch(e){}})();</script>`;

function renderHeader(
  activePath: '/' | '/control-plane' | '/api-keys',
  hasPassword: boolean,
  extraButtons = ''
): string {
  return `${THEME_INIT_SCRIPT}<header>
    <div class="brand-row">
      <div class="brand-mark">CB</div>
      <div>
        <h1>CB Ops &mdash; Gateway &amp; Control Plane</h1>
        <div class="sub">WhatsApp Cloud API + Baileys QR &bull; Callback &amp; Customer Care Infrastructure</div>
      </div>
    </div>
    <div class="nav">
      <a href="/portal" class="nav-link">Operations Portal</a>
      <a href="/gateway" class="nav-link ${activePath === '/' ? 'active' : ''}">QR &amp; Messaging</a>
      <a href="/control-plane" class="nav-link ${activePath === '/control-plane' ? 'active' : ''}">System Control Plane</a>
      <a href="/api-keys" class="nav-link ${activePath === '/api-keys' ? 'active' : ''}">API Keys &amp; n8n Setup</a>
      ${extraButtons}
      ${hasPassword ? '<form method="POST" action="/logout" style="margin:0;"><button class="btn btn-ghost" type="submit">Lock Panel</button></form>' : ''}
    </div>
  </header>`;
}

export function renderLoginPage(isError = false): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign In &mdash; CB Ops Dispatch &amp; Care Suite</title>
  ${THEME_INIT_SCRIPT}
  <style>
    :root { --bg:#f8fafc; --card:#ffffff; --border:#e2e8f0; --text:#0f172a; --muted:#64748b; --input-bg:#ffffff; --input-bd:#cbd5e1; }
    [data-theme='dark'] { --bg:#0b1120; --card:#11192a; --border:#233046; --text:#f1f5f9; --muted:#94a3b8; --input-bg:#0b1120; --input-bd:#334155; }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: "Plus Jakarta Sans", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: var(--bg); display: flex; align-items: center; justify-content: center; min-height: 100vh; color: var(--text); padding: 20px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 36px; width: 100%; max-width: 410px; box-shadow: 0 16px 36px -8px rgba(15,23,42,0.12); }
    .mark { width: 48px; height: 48px; border-radius: 12px; background: linear-gradient(135deg, #25d366, #15803d); color: #ffffff; font-weight: 800; font-size: 16px; display: grid; place-items: center; margin: 0 auto 14px; box-shadow: 0 4px 12px rgba(37,211,102,0.28); }
    h1 { font-size: 20px; font-weight: 800; margin-bottom: 6px; text-align: center; letter-spacing: -0.02em; }
    p { font-size: 13px; color: var(--muted); margin-bottom: 22px; text-align: center; }
    .err { background: rgba(220,38,38,0.12); border: 1px solid rgba(220,38,38,0.45); color: #dc2626; font-size: 13px; padding: 10px; border-radius: 8px; margin-bottom: 14px; text-align: center; font-weight: 600; }
    label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 6px; }
    input { width: 100%; padding: 11px 12px; background: var(--input-bg); border: 1px solid var(--input-bd); border-radius: 8px; color: var(--text); margin-bottom: 16px; outline: none; font-size: 14px; }
    input:focus { border-color: #2563eb; box-shadow: 0 0 0 3px rgba(37,99,235,0.14); }
    button { width: 100%; padding: 11px; background: #25d366; color: #052e16; border: none; border-radius: 8px; font-weight: 700; cursor: pointer; font-size: 14px; }
    button:hover { filter: brightness(0.96); }
  </style>
</head>
<body>
  <div class="card">
    <div class="mark">CB</div>
    <h1>CB Ops &mdash; Dispatch Confirmation Portal</h1>
    <p>Sign in to manage Callback Service, Calling Agent QA, Customer Care &amp; WhatsApp channels</p>
    ${isError ? '<div class="err">Invalid login ID or password. Please try again.</div>' : ''}
    <form method="POST" action="/login">
      <label for="username">Login ID / Username <span style="font-weight:400;opacity:0.8;">(leave blank for Super Admin)</span></label>
      <input id="username" type="text" name="username" placeholder="e.g. callback_admin, care_admin, payment_admin" autocomplete="username" autofocus />
      <label for="password">Password</label>
      <input id="password" type="password" name="password" placeholder="Enter password" autocomplete="current-password" required />
      <button type="submit">Sign In to Portal</button>
    </form>
  </div>
</body>
</html>`;
}

export function renderDashboardHtml(hasPassword: boolean): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CB WhatsApp Gateway (QR + n8n)</title>
  <style>
    ${SHARED_STYLES}
    .qr-box { text-align: center; padding: 12px; }
    .qr-box img { width: 240px; height: 240px; border-radius: 10px; background: #fff; padding: 8px; margin: 14px auto; display: block; }
    .feed-row { display: flex; justify-content: space-between; gap: 12px; padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.05); font-size: 13px; }
    .feed-row:last-child { border-bottom: none; }
  </style>
</head>
<body>
  <div class="container">
    ${renderHeader('/', hasPassword, '<button id="logoutWaBtn" class="btn btn-danger" style="display:none;">Disconnect / New QR</button>')}

    <div class="grid">
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">WhatsApp Connection</div>
        <div class="stat-val" id="connStatus"><span class="badge badge-warn">Checking...</span></div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">Connected Number</div>
        <div class="stat-val" id="phoneVal">-</div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">n8n CB-03 Reply Webhook</div>
        <div class="stat-val mono" id="n8nUrlVal">-</div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">API Auth &amp; Counters</div>
        <div class="stat-val" id="countsVal">0 sent / 0 replies</div>
        <div id="apiAuthBadge" style="margin-top:6px;"></div>
      </div>
    </div>

    <div id="qrCard" class="card qr-box" style="display:none;">
      <h2 style="font-size:18px; margin-bottom:4px;">Scan WhatsApp QR Code</h2>
      <p class="sub">On your dedicated WhatsApp phone: <strong>Settings &rarr; Linked Devices &rarr; Link a Device</strong></p>
      <div id="qrWrap"><p class="sub" style="padding:24px 0;">Generating QR code...</p></div>
      <p class="sub" style="margin-bottom:10px;">Auto-refreshes every 4 seconds</p>
      <button id="resetQrBtn" class="btn btn-ghost btn-sm" type="button">Reset Session / Generate New QR</button>
    </div>

    <div class="two-col">
      <div class="card" style="margin-bottom:0;">
        <h2 style="font-size:16px; margin-bottom:14px;">Test Outbound Message (CB-02 / CB-04)</h2>
        <label>Recipient Phone or Chat ID (e.g. 9198XXXXXXXX or 98XXXXXXXX)</label>
        <input id="testPhone" type="text" placeholder="9198XXXXXXXX" />
        <label>Message Text</label>
        <textarea id="testText" rows="3" placeholder="Reminder: Please reply 1 for YES or 2 for NO."></textarea>
        <label style="display:flex;align-items:center;gap:8px;text-transform:none;font-size:13px;color:#e2e8f0;margin-bottom:12px;">
          <input id="testClickableButtons" type="checkbox" checked style="width:auto;margin:0;" />
          Include clickable 1 (Yes) / 2 (No) buttons (Cloud API)
        </label>
        <div id="localKeyNotice" style="display:none; margin-bottom:12px;">
          <label>Gateway API Key (for browser test calls)</label>
          <input id="browserApiKey" type="password" placeholder="Paste API key from API Keys & n8n Setup page" style="margin-bottom:4px;" />
        </div>
        <button id="sendTestBtn" class="btn btn-green">Send WhatsApp Message</button>
        <div id="sendResult" class="result"></div>
      </div>

      <div class="card" style="margin-bottom:0;">
        <h2 style="font-size:16px; margin-bottom:14px;">Simulate Vendor Reply to n8n (CB-03)</h2>
        <label>Simulated Sender Phone</label>
        <input id="simPhone" type="text" placeholder="9198XXXXXXXX" />
        <label>Reply Text (1 = YES, 2 = NO, or free text)</label>
        <input id="simText" type="text" value="1" />
        <button id="simReplyBtn" class="btn btn-primary">Send Simulated Reply to CB-03</button>
        <div id="simResult" class="result"></div>
      </div>
    </div>

    <div class="card">
      <h2 style="font-size:16px; margin-bottom:12px;">Live Message Activity (Last 25)</h2>
      <div id="activityFeed"><p class="sub">No messages yet in this session.</p></div>
    </div>
  </div>

  <script>
    const LS_KEY = 'cb_gateway_api_key';

    function esc(s) {
      return String(s || '').replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' })[m]);
    }

    function getApiHeaders() {
      const headers = { 'Content-Type': 'application/json' };
      const inputEl = document.getElementById('browserApiKey');
      const typed = inputEl ? inputEl.value.trim() : '';
      const stored = localStorage.getItem(LS_KEY) || '';
      const key = typed || stored;
      if (typed) localStorage.setItem(LS_KEY, typed);
      if (key) headers['X-API-Key'] = key;
      return headers;
    }

    async function refreshStatus() {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();

        const connEl = document.getElementById('connStatus');
        const logoutBtn = document.getElementById('logoutWaBtn');
        const qrCard = document.getElementById('qrCard');

        if (data.connected) {
          connEl.innerHTML = '<span class="badge badge-ok">Connected (' + esc(data.provider) + ')</span>';
          logoutBtn.style.display = data.provider === 'baileys' ? 'inline-block' : 'none';
          qrCard.style.display = 'none';
        } else {
          connEl.innerHTML = '<span class="badge badge-warn">Waiting for QR Scan</span>';
          logoutBtn.style.display = 'none';
          qrCard.style.display = data.provider === 'baileys' ? 'block' : 'none';
          if (data.provider === 'baileys') refreshQr();
        }

        document.getElementById('phoneVal').textContent = data.userPhone ? ('+' + data.userPhone + (data.userName ? ' (' + data.userName + ')' : '')) : 'Not linked';
        document.getElementById('n8nUrlVal').textContent = data.n8nReplyWebhook || '-';
        const m = data.metrics || {};
        document.getElementById('countsVal').textContent = (m.outboundSent || 0) + ' sent / ' + (m.inboundForwarded || 0) + ' replies';

        const authBadge = document.getElementById('apiAuthBadge');
        const keyNotice = document.getElementById('localKeyNotice');
        if (data.apiKeyRequired) {
          authBadge.innerHTML = '<span class="badge badge-ok">API Key Protected</span>';
          const saved = localStorage.getItem(LS_KEY);
          if (!saved) {
            keyNotice.style.display = 'block';
          }
        } else {
          authBadge.innerHTML = '<a href="/api-keys" style="text-decoration:none;"><span class="badge badge-warn">No API Key Set (Setup &rarr;)</span></a>';
          keyNotice.style.display = 'none';
        }
      } catch (err) {
        console.error(err);
      }
    }

    async function refreshQr() {
      try {
        const res = await fetch('/api/qr');
        const data = await res.json();
        const wrap = document.getElementById('qrWrap');
        if (data.connected) {
          document.getElementById('qrCard').style.display = 'none';
        } else if (data.qrDataUrl) {
          wrap.innerHTML = '<img src="' + data.qrDataUrl + '" alt="WhatsApp QR Code" />';
        } else {
          wrap.innerHTML = '<p class="sub" style="padding:24px 0;">Waiting for Baileys QR code...</p>';
        }
      } catch (err) {
        console.error(err);
      }
    }

    async function refreshActivity() {
      try {
        const res = await fetch('/api/activity');
        const data = await res.json();
        const items = data.activity || [];
        const feed = document.getElementById('activityFeed');
        if (!items.length) {
          feed.innerHTML = '<p class="sub">No messages yet in this session.</p>';
          return;
        }
        feed.innerHTML = items.map(item => {
          const dirBadge = item.direction === 'outbound'
            ? '<span class="badge badge-ok">OUT</span>'
            : '<span class="badge badge-info">IN</span>';
          return '<div class="feed-row">' +
            '<div>' + dirBadge + ' <strong>' + esc(item.peer) + '</strong>: ' + esc(item.preview) + '</div>' +
            '<div class="mono">' + new Date(item.timestamp).toLocaleTimeString() + ' &bull; ' + esc(item.status) + '</div>' +
          '</div>';
        }).join('');
      } catch (err) {
        console.error(err);
      }
    }

    document.getElementById('sendTestBtn').addEventListener('click', async () => {
      const phone = document.getElementById('testPhone').value.trim();
      const text = document.getElementById('testText').value.trim();
      const useBtns = document.getElementById('testClickableButtons')?.checked;
      const out = document.getElementById('sendResult');
      out.style.display = 'block';
      out.textContent = 'Sending...';
      const payload = { phone, text };
      if (useBtns) {
        payload.buttons = [
          { id: 'CB_YES', title: '1 - Yes, Arrived' },
          { id: 'CB_NO', title: '2 - No, Not Arrived' }
        ];
      }
      const res = await fetch('/api/messages/send', {
        method: 'POST',
        headers: getApiHeaders(),
        body: JSON.stringify(payload)
      });
      if (res.status === 401) {
        document.getElementById('localKeyNotice').style.display = 'block';
      }
      out.textContent = JSON.stringify(await res.json(), null, 2);
      refreshStatus();
      refreshActivity();
    });

    document.getElementById('simReplyBtn').addEventListener('click', async () => {
      const from = document.getElementById('simPhone').value.trim();
      const text = document.getElementById('simText').value.trim();
      const out = document.getElementById('simResult');
      out.style.display = 'block';
      out.textContent = 'Forwarding to n8n...';
      const res = await fetch('/api/simulate-reply', {
        method: 'POST',
        headers: getApiHeaders(),
        body: JSON.stringify({ from, text })
      });
      if (res.status === 401) {
        document.getElementById('localKeyNotice').style.display = 'block';
      }
      out.textContent = JSON.stringify(await res.json(), null, 2);
      refreshStatus();
      refreshActivity();
    });

    document.getElementById('logoutWaBtn').addEventListener('click', async () => {
      if (!confirm('Disconnect this WhatsApp device and generate a new QR code?')) return;
      await fetch('/api/session/logout', { method: 'POST' });
      refreshStatus();
    });

    document.getElementById('resetQrBtn').addEventListener('click', async () => {
      const wrap = document.getElementById('qrWrap');
      wrap.innerHTML = '<p class="sub" style="padding:24px 0;">Resetting session and generating fresh QR...</p>';
      await fetch('/api/session/logout', { method: 'POST' });
      setTimeout(refreshStatus, 1500);
    });

    const savedKey = localStorage.getItem(LS_KEY);
    if (savedKey) {
      document.getElementById('browserApiKey').value = savedKey;
    }

    refreshStatus();
    refreshActivity();
    setInterval(refreshStatus, 4000);
    setInterval(refreshActivity, 5000);
  </script>
</body>
</html>`;
}

export function renderApiKeysPageHtml(hasPassword: boolean): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>API Keys &amp; n8n Setup - CB WhatsApp Gateway</title>
  <style>
    ${SHARED_STYLES}
    .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .preset-row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .key-reveal { background: rgba(37, 211, 102, 0.1); border: 1px solid rgba(37, 211, 102, 0.5); border-radius: 10px; padding: 14px; margin-top: 14px; display: none; }
    .key-table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; }
    .key-table th, .key-table td { text-align: left; padding: 10px 8px; border-bottom: 1px solid rgba(255,255,255,0.06); }
    .key-table th { font-size: 11px; text-transform: uppercase; color: var(--muted); letter-spacing: 0.5px; }
    .check-row { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; font-size: 13px; color: var(--muted); }
    .check-row input { width: auto; margin: 0; }
    .section-title { font-size: 16px; font-weight: 700; margin-bottom: 4px; }
    .section-desc { font-size: 13px; color: var(--muted); margin-bottom: 14px; }
  </style>
</head>
<body>
  <div class="container">
    ${renderHeader('/api-keys', hasPassword)}

    <div class="grid">
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">Gateway API Protection</div>
        <div class="stat-val" id="authStateBadge"><span class="badge badge-warn">Loading...</span></div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">Active API Keys</div>
        <div class="stat-val" id="activeKeysCount">-</div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">n8n Reply Webhook Target</div>
        <div class="stat-val mono" id="n8nTargetSummary">-</div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">Webhook Secret Header</div>
        <div class="stat-val" id="webhookSecretState">-</div>
      </div>
    </div>

    <div class="two-col">
      <!-- Left: API Key Creation -->
      <div class="card" style="margin-bottom:0;">
        <div class="section-title">1. Create Gateway API Key (for n8n &rarr; WhatsApp)</div>
        <div class="section-desc">Use this API key inside n8n HTTP Request nodes (CB-02 &amp; CB-04) via the <code>X-API-Key</code> header.</div>

        <label for="keyNameInput">Key Name / Label</label>
        <input id="keyNameInput" type="text" placeholder="n8n CB-02 / CB-04 Production" value="n8n CB-02 / CB-04" />

        <label class="check-row">
          <input id="saveBrowserCheck" type="checkbox" checked />
          <span>Save key in this browser so Dashboard &ldquo;Test Send&rdquo; works automatically</span>
        </label>

        <button id="createKeyBtn" class="btn btn-green">Generate New API Key</button>

        <div id="newKeyBox" class="key-reveal">
          <div style="font-size:13px; font-weight:700; color:#4ade80; margin-bottom:6px;">
            API Key Created &mdash; Copy it now (it won&rsquo;t be shown again)
          </div>
          <div id="newKeyValue" class="code-box" style="margin-bottom:10px; font-size:13px; color:#fff;"></div>
          <div class="row">
            <button id="copyKeyBtn" class="btn btn-primary btn-sm">Copy API Key</button>
            <button id="copyCurlBtn" class="btn btn-ghost btn-sm">Copy cURL Test</button>
          </div>
        </div>
      </div>

      <!-- Right: n8n Webhook Connection -->
      <div class="card" style="margin-bottom:0;">
        <div class="section-title">2. Connect n8n Reply Webhook (WhatsApp &rarr; CB-03)</div>
        <div class="section-desc">Configure where incoming 1:1 WhatsApp replies are forwarded. Saved immediately without restarting Docker.</div>

        <div class="preset-row">
          <button type="button" class="btn btn-ghost btn-sm preset-btn" data-url="http://n8n:5678/webhook/cb-whatsapp-reply">Docker Compose (n8n:5678)</button>
          <button type="button" class="btn btn-ghost btn-sm preset-btn" data-url="http://host.docker.internal:5678/webhook/cb-whatsapp-reply">Host n8n (host.docker.internal)</button>
          <button type="button" class="btn btn-ghost btn-sm preset-btn" data-url="http://localhost:5678/webhook/cb-whatsapp-reply">Localhost (127.0.0.1:5678)</button>
        </div>

        <label for="n8nWebhookInput">n8n CB-03 Webhook URL</label>
        <input id="n8nWebhookInput" type="url" placeholder="http://n8n:5678/webhook/cb-whatsapp-reply" />

        <label for="n8nSecretInput">Optional X-Webhook-Secret (leave blank to keep existing or omit)</label>
        <input id="n8nSecretInput" type="password" placeholder="Leave blank to keep current secret" />

        <label class="check-row">
          <input id="clearSecretCheck" type="checkbox" />
          <span>Clear existing webhook secret</span>
        </label>

        <div class="row">
          <button id="saveN8nBtn" class="btn btn-green">Save n8n Connection</button>
          <button id="pingN8nBtn" class="btn btn-primary">Check n8n Reachability</button>
          <button id="testWebhookBtn" class="btn btn-ghost">Send Test Ping to Webhook</button>
        </div>
        <div id="n8nActionResult" class="result"></div>
      </div>
    </div>

    <!-- Key Management Table -->
    <div class="card">
      <div class="section-title">Active &amp; Revoked API Keys</div>
      <div class="section-desc" id="envKeyHint">Checking environment key status...</div>
      <div style="overflow-x:auto;">
        <table class="key-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Key Prefix</th>
              <th>Created</th>
              <th>Last Used</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody id="keysTableBody">
            <tr><td colspan="6" class="sub">Loading keys...</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- n8n Integration Snippets -->
    <div class="card">
      <div class="section-title">3. Ready-to-Use n8n Node Configuration</div>
      <div class="section-desc">Copy these settings directly into your n8n <strong>CB-02</strong>, <strong>CB-03</strong>, and <strong>CB-04</strong> workflows.</div>

      <label>CB-02 / CB-04 HTTP Request Node &mdash; Send WhatsApp Text</label>
      <div id="snippetSend" class="code-box"></div>
      <div class="row" style="margin-bottom:16px;">
        <button id="copySnippetSendBtn" class="btn btn-ghost btn-sm">Copy Send Config</button>
      </div>

      <label>CB-02 HTTP Request Node &mdash; Send Template (Cloud API / Baileys Fallback)</label>
      <div id="snippetTemplate" class="code-box"></div>
      <div class="row" style="margin-bottom:16px;">
        <button id="copySnippetTplBtn" class="btn btn-ghost btn-sm">Copy Template Config</button>
      </div>

      <label>CB-03 Webhook Trigger Node &mdash; Incoming WhatsApp Reply Payload</label>
      <div id="snippetCb03" class="code-box"></div>
    </div>
  </div>

  <script>
    const LS_KEY = 'cb_gateway_api_key';
    let lastPlainKey = localStorage.getItem(LS_KEY) || '';

    function esc(s) {
      return String(s || '').replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' })[m]);
    }

    async function copyText(text, btn) {
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = orig; }, 1500);
      } catch {
        alert('Copy failed — please select and copy manually.');
      }
    }

    function renderSnippets(n8nUrl, hasSecret) {
      const apiKeyPlaceholder = lastPlainKey || '<YOUR_GATEWAY_API_KEY>';
      const port = window.location.port || '3002';
      const dockerGwUrl = 'http://whatsapp-gateway:3000';
      const hostDockerGwUrl = 'http://host.docker.internal:' + port;
      const browserGwUrl = window.location.origin;

      document.getElementById('snippetSend').textContent =
        'Method: POST\\n' +
        'URL (Separate n8n container -> this gateway): ' + hostDockerGwUrl + '/api/messages/send\\n' +
        'URL (Same Docker Compose n8n): ' + dockerGwUrl + '/api/messages/send\\n' +
        'URL (Localhost): ' + browserGwUrl + '/api/messages/send\\n' +
        'Headers:\\n  X-API-Key: ' + apiKeyPlaceholder + '\\n  Content-Type: application/json\\n' +
        'JSON Body Expression (n8n):\\n' +
        '  {{ JSON.stringify({ chatId: $json.chat_id, text: $json.message_body }) }}\\n' +
        'Or static JSON:\\n' +
        JSON.stringify({ chatId: '9198XXXXXXXX@c.us', text: 'Hello from n8n' }, null, 2);

      document.getElementById('snippetTemplate').textContent =
        'Method: POST\\n' +
        'URL (Docker Compose n8n): ' + dockerGwUrl + '/api/messages/send-template\\n' +
        'Headers:\\n  X-API-Key: ' + apiKeyPlaceholder + '\\n  Content-Type: application/json\\n' +
        'JSON Body:\\n' +
        JSON.stringify({
          phone: '{{ $json.phone }}',
          templateName: 'delivery_confirm_v1',
          params: ['{{ $json.vendor_name }}', '{{ $json.dispatch_id }}'],
          fallbackText: 'Hi {{ $json.vendor_name }}, please reply 1 for YES or 2 for NO.'
        }, null, 2);

      document.getElementById('snippetCb03').textContent =
        'n8n Webhook Node Path: cb-whatsapp-reply (Method: POST)\\n' +
        'Gateway forwards replies to: ' + (n8nUrl || 'http://n8n:5678/webhook/cb-whatsapp-reply') + '\\n' +
        (hasSecret ? 'Header included: X-Webhook-Secret: <your configured secret>\\n' : '') +
        'Payload delivered to n8n:\\n' +
        JSON.stringify({
          fromMe: false,
          messageId: '3EB0...',
          from: '9198XXXXXXXX@c.us',
          phone: '9198XXXXXXXX',
          text: '1',
          timestamp: '2026-12-03T12:00:00.000Z',
          provider: 'baileys'
        }, null, 2);
    }

    async function loadData() {
      const res = await fetch('/api/keys');
      const data = await res.json();

      const keys = data.keys || [];
      const activeCount = keys.filter(k => !k.revoked).length + (data.envKeyConfigured ? 1 : 0);

      document.getElementById('authStateBadge').innerHTML = data.apiKeyRequired
        ? (activeCount > 0
            ? '<span class="badge badge-ok">Protected (API Key Required)</span>'
            : '<span class="badge badge-err">Locked (All Keys Revoked)</span>')
        : '<span class="badge badge-warn">Open Local Mode (No Key Yet)</span>';
      document.getElementById('activeKeysCount').textContent = String(activeCount);
      document.getElementById('n8nTargetSummary').textContent = data.n8nReplyWebhookUrl || 'Not configured';
      document.getElementById('webhookSecretState').innerHTML = data.hasWebhookSecret
        ? '<span class="badge badge-ok">Configured</span>'
        : '<span class="badge badge-info">None (Open Webhook)</span>';

      const urlInput = document.getElementById('n8nWebhookInput');
      if (!urlInput.value) {
        urlInput.value = data.n8nReplyWebhookUrl || '';
      }

      document.getElementById('envKeyHint').textContent = data.envKeyConfigured
        ? 'Note: GATEWAY_API_KEY from .env is also active in addition to the keys listed below.'
        : 'Create at least one API key above to require X-API-Key authentication on /api/messages/send.';

      const tbody = document.getElementById('keysTableBody');
      if (!keys.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="sub">No UI-generated API keys yet.</td></tr>';
      } else {
        tbody.innerHTML = keys.map(k => {
          const badge = k.revoked
            ? '<span class="badge badge-err">Revoked</span>'
            : '<span class="badge badge-ok">Active</span>';
          const created = new Date(k.createdAt).toLocaleString();
          const lastUsed = k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : 'Never';
          const actions = k.revoked
            ? '<button class="btn btn-danger btn-sm" onclick="deleteKey(\\'' + esc(k.id) + '\\')">Delete</button>'
            : '<button class="btn btn-ghost btn-sm" onclick="revokeKey(\\'' + esc(k.id) + '\\')">Revoke</button> ' +
              '<button class="btn btn-danger btn-sm" onclick="deleteKey(\\'' + esc(k.id) + '\\')">Delete</button>';
          return '<tr>' +
            '<td><strong>' + esc(k.name) + '</strong></td>' +
            '<td class="mono">' + esc(k.prefix) + '</td>' +
            '<td class="sub">' + esc(created) + '</td>' +
            '<td class="sub">' + esc(lastUsed) + '</td>' +
            '<td>' + badge + '</td>' +
            '<td>' + actions + '</td>' +
          '</tr>';
        }).join('');
      }

      renderSnippets(data.n8nReplyWebhookUrl, data.hasWebhookSecret);
    }

    async function revokeKey(id) {
      if (!confirm('Revoke this API key? n8n workflows using it will immediately receive 401 Unauthorized.')) return;
      await fetch('/api/keys/' + encodeURIComponent(id) + '/revoke', { method: 'POST' });
      loadData();
    }

    async function deleteKey(id) {
      if (!confirm('Permanently delete this key record?')) return;
      await fetch('/api/keys/' + encodeURIComponent(id), { method: 'DELETE' });
      loadData();
    }

    window.revokeKey = revokeKey;
    window.deleteKey = deleteKey;

    document.getElementById('createKeyBtn').addEventListener('click', async () => {
      const name = document.getElementById('keyNameInput').value.trim() || 'n8n Key';
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const data = await res.json();
      if (data.plainKey) {
        lastPlainKey = data.plainKey;
        if (document.getElementById('saveBrowserCheck').checked) {
          localStorage.setItem(LS_KEY, data.plainKey);
        }
        document.getElementById('newKeyValue').textContent = data.plainKey;
        document.getElementById('newKeyBox').style.display = 'block';
        await loadData();
      }
    });

    document.getElementById('copyKeyBtn').addEventListener('click', (e) => {
      copyText(document.getElementById('newKeyValue').textContent, e.target);
    });

    document.getElementById('copyCurlBtn').addEventListener('click', (e) => {
      const key = document.getElementById('newKeyValue').textContent;
      const cmd = 'curl -X POST ' + window.location.origin + '/api/messages/send ' +
        '-H "Content-Type: application/json" ' +
        '-H "X-API-Key: ' + key + '" ' +
        '-d \'{"phone":"9198XXXXXXXX","text":"Test from n8n gateway"}\'';
      copyText(cmd, e.target);
    });

    document.querySelectorAll('.preset-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.getElementById('n8nWebhookInput').value = btn.getAttribute('data-url') || '';
      });
    });

    document.getElementById('saveN8nBtn').addEventListener('click', async () => {
      const url = document.getElementById('n8nWebhookInput').value.trim();
      const secret = document.getElementById('n8nSecretInput').value;
      const clearSecret = document.getElementById('clearSecretCheck').checked;
      const out = document.getElementById('n8nActionResult');
      out.style.display = 'block';
      out.textContent = 'Saving n8n connection...';

      const res = await fetch('/api/n8n/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ n8nReplyWebhookUrl: url, n8nWebhookSecret: secret, clearSecret })
      });
      const data = await res.json();
      out.textContent = JSON.stringify(data, null, 2);
      if (res.ok) {
        document.getElementById('n8nSecretInput').value = '';
        document.getElementById('clearSecretCheck').checked = false;
        await loadData();
      }
    });

    async function runN8nTest(mode) {
      const url = document.getElementById('n8nWebhookInput').value.trim();
      const out = document.getElementById('n8nActionResult');
      out.style.display = 'block';
      out.textContent = mode === 'ping' ? 'Checking n8n server reachability...' : 'Sending test webhook event to n8n...';

      const res = await fetch('/api/n8n/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, n8nReplyWebhookUrl: url })
      });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    }

    document.getElementById('pingN8nBtn').addEventListener('click', () => runN8nTest('ping'));
    document.getElementById('testWebhookBtn').addEventListener('click', () => runN8nTest('webhook'));
    document.getElementById('copySnippetSendBtn').addEventListener('click', (e) => {
      copyText(document.getElementById('snippetSend').textContent, e.target);
    });
    document.getElementById('copySnippetTplBtn').addEventListener('click', (e) => {
      copyText(document.getElementById('snippetTemplate').textContent, e.target);
    });

    loadData();
  </script>
</body>
</html>`;
}

export function renderControlPlanePageHtml(hasPassword: boolean): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>System Control Plane - CB WhatsApp Gateway</title>
  <style>
    ${SHARED_STYLES}
    .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .wh-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-top: 12px; }
    .wh-card { background: #090d16; border: 1px solid #1e293b; border-radius: 10px; padding: 12px; }
    .section-title { font-size: 16px; font-weight: 700; margin-bottom: 4px; }
    .section-desc { font-size: 13px; color: var(--muted); margin-bottom: 14px; }
  </style>
</head>
<body>
  <div class="container">
    ${renderHeader('/control-plane', hasPassword)}

    <div class="card">
      <div class="row" style="justify-content:space-between; margin-bottom:12px;">
        <div>
          <div class="section-title">Unified System Health (Gateway + n8n Webhooks)</div>
          <div class="section-desc" style="margin-bottom:0;">Checks WhatsApp connection, n8n <code>/healthz</code>, and CB-01..CB-04 webhook registration safely without triggering workflows.</div>
        </div>
        <button id="checkHealthBtn" class="btn btn-green">Check All / Health</button>
      </div>

      <div class="row" style="margin-bottom:8px;">
        <div style="flex:1; min-width:260px;">
          <label for="cpApiKey">Gateway X-API-Key (saved in browser localStorage)</label>
          <input id="cpApiKey" type="password" placeholder="Paste API key from API Keys & n8n Setup (if API key protection is active)" style="margin-bottom:0;" />
        </div>
      </div>

      <div id="healthSummary" class="wh-grid"></div>
      <div id="healthRaw" class="result"></div>
    </div>

    <div class="two-col">
      <!-- CB-01 Upload -->
      <div class="card" style="margin-bottom:0;">
        <div class="section-title">CB-01 &mdash; Excel Dispatch Upload</div>
        <div class="section-desc">Forwards multipart upload to <code>/api/system/upload</code> &rarr; <code>/webhook/cb-dispatch-upload</code>.</div>
        <label for="cb01File">Excel / CSV File (.xlsx / .csv)</label>
        <input id="cb01File" type="file" accept=".xlsx,.csv" />
        <label for="cb01Tenant">Tenant Slug (optional)</label>
        <input id="cb01Tenant" type="text" placeholder="default-client" />
        <button id="cb01UploadBtn" class="btn btn-primary">Upload to CB-01</button>
        <div id="cb01Result" class="result"></div>
      </div>

      <!-- CB-02 Trigger -->
      <div class="card" style="margin-bottom:0;">
        <div class="section-title">CB-02 &mdash; Trigger Follow-Up</div>
        <div class="section-desc">Calls <code>POST /api/system/followup/trigger</code> &rarr; <code>/webhook/cb-trigger-followup</code>.</div>
        <label for="cb02GroupId">force_group_id (optional UUID)</label>
        <input id="cb02GroupId" type="text" placeholder="d755f604-7550-4f6e-977c-22d6dee76414" />
        <div class="row">
          <div style="flex:1;">
            <label for="cb02Tenant">tenant_slug (optional)</label>
            <input id="cb02Tenant" type="text" placeholder="default-client" />
          </div>
          <div style="width:130px;">
            <label for="cb02Limit">batch_limit</label>
            <input id="cb02Limit" type="number" min="1" max="500" placeholder="50" />
          </div>
        </div>
        <button id="cb02TriggerBtn" class="btn btn-green">Trigger CB-02 Follow-Up</button>
        <div id="cb02Result" class="result"></div>
      </div>
    </div>

    <div class="two-col">
      <!-- CB-03 Reply Simulator -->
      <div class="card" style="margin-bottom:0;">
        <div class="section-title">CB-03 &mdash; Simulate Vendor Reply</div>
        <div class="section-desc">Calls <code>POST /api/simulate-reply</code> &rarr; <code>/webhook/cb-whatsapp-reply</code>.</div>
        <label for="cb03Phone">Vendor Phone</label>
        <input id="cb03Phone" type="text" placeholder="9198XXXXXXXX" />
        <label for="cb03Text">Reply Text (1 = YES, 2 = NO, or custom text)</label>
        <input id="cb03Text" type="text" value="1" />
        <button id="cb03SimBtn" class="btn btn-primary">Send Simulated Reply</button>
        <div id="cb03Result" class="result"></div>
      </div>

      <!-- CB-04 Daily Report -->
      <div class="card" style="margin-bottom:0;">
        <div class="section-title">CB-04 &mdash; Daily Report &amp; Escalation</div>
        <div class="section-desc">Calls <code>POST /api/system/report/daily</code> &rarr; <code>/webhook/cb-daily-report</code>.</div>
        <label for="cb04Tenant">tenant_slug (optional)</label>
        <input id="cb04Tenant" type="text" placeholder="default-client" />
        <label style="display:flex; align-items:center; gap:8px; margin-bottom:12px; font-size:13px; color:var(--muted);">
          <input id="cb04DryRun" type="checkbox" checked style="width:auto; margin:0;" />
          <span>Preview only (dry_run: true &mdash; don&rsquo;t send WhatsApp digest)</span>
        </label>
        <div class="row">
          <button id="cb04ReportBtn" class="btn btn-green">Run CB-04 Report</button>
          <button id="cb04CsvBtn" class="btn btn-ghost" style="display:none;" type="button">Download Excel CSV</button>
        </div>
        <div id="cb04Kpis" class="wh-grid" style="display:none;"></div>
        <div id="cb04Result" class="result"></div>
      </div>
    </div>
  </div>

  <script>
    const LS_KEY = 'cb_gateway_api_key';
    const keyInput = document.getElementById('cpApiKey');
    keyInput.value = localStorage.getItem(LS_KEY) || '';
    keyInput.addEventListener('input', () => {
      localStorage.setItem(LS_KEY, keyInput.value.trim());
    });

    function esc(s) {
      return String(s || '').replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' })[m]);
    }

    function getHeaders(includeJson = true) {
      const headers = {};
      if (includeJson) headers['Content-Type'] = 'application/json';
      const k = keyInput.value.trim();
      if (k) headers['X-API-Key'] = k;
      return headers;
    }

    async function readResponsePretty(res) {
      const txt = await res.text();
      try {
        return JSON.stringify(JSON.parse(txt), null, 2);
      } catch {
        return 'HTTP ' + res.status + '\\n' + txt;
      }
    }

    async function runHealthCheck() {
      const summaryEl = document.getElementById('healthSummary');
      const rawEl = document.getElementById('healthRaw');
      rawEl.style.display = 'block';
      rawEl.textContent = 'Checking gateway & n8n webhooks...';

      const res = await fetch('/api/system/health', { headers: getHeaders(false) });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch {}

      if (!res.ok || !data || !data.ok) {
        summaryEl.innerHTML = '<div class="wh-card"><span class="badge badge-err">Error ' + res.status + '</span><div class="sub" style="margin-top:6px;">Check API key above if 401.</div></div>';
        rawEl.textContent = data ? JSON.stringify(data, null, 2) : text;
        return;
      }

      const gw = data.gateway || {};
      const cards = [];
      cards.push(
        '<div class="wh-card">' +
          '<div class="stat-label">WhatsApp Gateway</div>' +
          (gw.connected ? '<span class="badge badge-ok">Connected</span>' : '<span class="badge badge-warn">Waiting QR</span>') +
          '<div class="sub" style="margin-top:6px;">' + esc(gw.userPhone ? ('+' + gw.userPhone) : 'Not linked') + '</div>' +
        '</div>'
      );
      cards.push(
        '<div class="wh-card">' +
          '<div class="stat-label">n8n Engine</div>' +
          (data.n8nHealthy ? '<span class="badge badge-ok">Healthy</span>' : '<span class="badge badge-err">Unreachable</span>') +
          '<div class="mono" style="margin-top:6px;">' + esc(data.n8nBase) + '</div>' +
        '</div>'
      );
      for (const wh of (data.webhooks || [])) {
        const badge = wh.registered
          ? '<span class="badge badge-ok">Active</span>'
          : (wh.reachable ? '<span class="badge badge-warn">Inactive</span>' : '<span class="badge badge-err">Offline</span>');
        cards.push(
          '<div class="wh-card">' +
            '<div class="stat-label">' + esc(wh.workflow) + '</div>' +
            badge +
            '<div class="mono" style="margin-top:6px;">' + esc(wh.path) + '</div>' +
          '</div>'
        );
      }
      summaryEl.innerHTML = cards.join('');
      rawEl.textContent = JSON.stringify(data, null, 2);
    }

    document.getElementById('checkHealthBtn').addEventListener('click', runHealthCheck);

    document.getElementById('cb01UploadBtn').addEventListener('click', async () => {
      const fileEl = document.getElementById('cb01File');
      const out = document.getElementById('cb01Result');
      out.style.display = 'block';
      if (!fileEl.files || !fileEl.files[0]) {
        out.textContent = 'Please select an Excel or CSV file first.';
        return;
      }
      const fd = new FormData();
      fd.append('file', fileEl.files[0]);
      const tenant = document.getElementById('cb01Tenant').value.trim();
      if (tenant) fd.append('tenant_slug', tenant);

      out.textContent = 'Uploading to CB-01...';
      const res = await fetch('/api/system/upload', {
        method: 'POST',
        headers: getHeaders(false),
        body: fd
      });
      out.textContent = await readResponsePretty(res);
    });

    document.getElementById('cb02TriggerBtn').addEventListener('click', async () => {
      const out = document.getElementById('cb02Result');
      out.style.display = 'block';
      out.textContent = 'Triggering CB-02...';
      const payload = {};
      const gid = document.getElementById('cb02GroupId').value.trim();
      const tenant = document.getElementById('cb02Tenant').value.trim();
      const limit = document.getElementById('cb02Limit').value.trim();
      if (gid) payload.force_group_id = gid;
      if (tenant) payload.tenant_slug = tenant;
      if (limit) payload.batch_limit = Number(limit);

      const res = await fetch('/api/system/followup/trigger', {
        method: 'POST',
        headers: getHeaders(true),
        body: JSON.stringify(payload)
      });
      out.textContent = await readResponsePretty(res);
    });

    document.getElementById('cb03SimBtn').addEventListener('click', async () => {
      const out = document.getElementById('cb03Result');
      out.style.display = 'block';
      out.textContent = 'Forwarding reply to CB-03...';
      const from = document.getElementById('cb03Phone').value.trim();
      const text = document.getElementById('cb03Text').value.trim();
      const res = await fetch('/api/simulate-reply', {
        method: 'POST',
        headers: getHeaders(true),
        body: JSON.stringify({ from, text })
      });
      out.textContent = await readResponsePretty(res);
    });

    let lastExcelRows = [];

    function csvEscape(v) {
      const s = String(v === null || v === undefined ? '' : v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }

    document.getElementById('cb04CsvBtn').addEventListener('click', () => {
      if (!lastExcelRows.length) return;
      const colSet = new Set();
      for (const r of lastExcelRows) {
        Object.keys(r || {}).forEach(k => colSet.add(k));
      }
      const cols = Array.from(colSet);
      const lines = [cols.map(csvEscape).join(',')];
      for (const r of lastExcelRows) {
        lines.push(cols.map(c => csvEscape(r[c])).join(','));
      }
      const blob = new Blob(['\\uFEFF' + lines.join('\\r\\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'cb-dispatch-report-' + new Date().toISOString().slice(0, 10) + '.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });

    document.getElementById('cb04ReportBtn').addEventListener('click', async () => {
      const out = document.getElementById('cb04Result');
      const kpiEl = document.getElementById('cb04Kpis');
      const csvBtn = document.getElementById('cb04CsvBtn');
      out.style.display = 'block';
      out.textContent = 'Running CB-04 daily report...';
      kpiEl.style.display = 'none';
      csvBtn.style.display = 'none';

      const payload = { dry_run: document.getElementById('cb04DryRun').checked };
      const tenant = document.getElementById('cb04Tenant').value.trim();
      if (tenant) payload.tenant_slug = tenant;

      const res = await fetch('/api/system/report/daily', {
        method: 'POST',
        headers: getHeaders(true),
        body: JSON.stringify(payload)
      });
      const txt = await res.text();
      let data = null;
      try { data = JSON.parse(txt); } catch {}

      if (data && data.metrics) {
        const m = data.metrics;
        kpiEl.style.display = 'grid';
        kpiEl.innerHTML = [
          ['Messaged Today', m.messagedToday || 0, 'badge-info'],
          ['Received Today', (m.receivedTodayVendors || 0) + ' (' + (m.receivedTodayOrders || 0) + ')', 'badge-ok'],
          ['YES Total', (m.totalYesVendors || 0) + ' (' + (m.totalYesOrders || 0) + ')', 'badge-ok'],
          ['NO Total', (m.totalNoVendors || 0) + ' (' + (m.totalNoOrders || 0) + ')', 'badge-err'],
          ['No Reply', (m.totalNoReplyVendors || 0) + ' (' + (m.totalNoReplyOrders || 0) + ')', 'badge-warn'],
          ['Pending', (m.totalPendingVendors || 0) + ' (' + (m.totalPendingOrders || 0) + ')', 'badge-info']
        ].map(([lbl, val, cls]) =>
          '<div class="wh-card"><div class="stat-label">' + esc(lbl) + '</div><span class="badge ' + cls + '">' + esc(val) + '</span></div>'
        ).join('');

        lastExcelRows = Array.isArray(data.excelRows) ? data.excelRows : [];
        if (lastExcelRows.length > 0) {
          csvBtn.style.display = 'inline-flex';
          csvBtn.textContent = 'Download CSV (' + lastExcelRows.length + ' rows)';
        }
        out.textContent = data.digestText ? (data.digestText + '\\n\\n--- Metrics ---\\n' + JSON.stringify(m, null, 2)) : JSON.stringify(data, null, 2);
      } else {
        out.textContent = data ? JSON.stringify(data, null, 2) : ('HTTP ' + res.status + '\\n' + txt);
      }
    });

    runHealthCheck();
  </script>
</body>
</html>`;
}
