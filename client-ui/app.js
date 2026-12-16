(() => {
  const CFG_KEY = 'cb_client_portal_config_v1';
  const CUST_KEY = 'cb_client_portal_customizations_v1';

  const DEFAULT_TEMPLATE = [
    '📦 *Delivery Confirmation — {{stage_label}}*',
    '',
    '🏢 *Franchise:* {{enterprise_name}} ({{rmf_code}})',
    '📋 *Total Orders:* {{item_count}} | *Total Value:* ₹{{total_amount}}',
    '📅 *Billing Date:* {{billing_date}}',
    '🚚 *Dispatch Docs:* {{dispatch_nos}}',
    '🧾 *Invoices:* {{invoice_nos}}',
    '🚛 *Courier:* {{courier_names}}',
    '',
    '📦 *Items Dispatched:*',
    '{{items}}',
    '',
    'Has your material arrived? Please reply:',
    '*1* — Yes, Arrived',
    '*2* — No, Not Arrived'
  ].join('\n');

  const state = {
    config: loadConfig(),
    vendors: [],
    excelRows: [],
    statusFilter: 'ALL',
    searchQuery: '',
    daysBack: 60,
    page: 1,
    pageSize: 50,
    totalMatching: 0,
    totalPages: 1,
    selectedFile: null,
    lastReportData: null
  };

  function defaultUrls() {
    if (typeof window !== 'undefined' && window.location && window.location.protocol !== 'file:') {
      return {
        n8nUrl: `${window.location.origin}/n8n`,
        gatewayUrl: `${window.location.origin}/gw`
      };
    }
    return {
      n8nUrl: 'http://localhost:5678',
      gatewayUrl: 'http://localhost:3000'
    };
  }

  function loadConfig() {
    const defs = defaultUrls();
    try {
      const saved = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
      return {
        mode: saved.mode || 'direct_n8n',
        n8nUrl: (saved.n8nUrl || defs.n8nUrl).replace(/\/+$/, ''),
        gatewayUrl: (saved.gatewayUrl || defs.gatewayUrl).replace(/\/+$/, ''),
        apiKey: saved.apiKey || '',
        tenantSlug: saved.tenantSlug || 'default-client'
      };
    } catch {
      return {
        mode: 'direct_n8n',
        n8nUrl: defs.n8nUrl,
        gatewayUrl: defs.gatewayUrl,
        apiKey: '',
        tenantSlug: 'default-client'
      };
    }
  }

  function saveConfig(next) {
    state.config = next;
    localStorage.setItem(CFG_KEY, JSON.stringify(next));
  }

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, m => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[m]);
  }

  function showToast(msg, type = 'info') {
    const el = document.getElementById('toastBanner');
    el.textContent = msg;
    el.className = `toast ${type}`;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.add('hidden'), 6000);
  }

  function gatewayHeaders(json = true) {
    const h = {};
    if (json) h['Content-Type'] = 'application/json';
    if (state.config.apiKey) h['X-API-Key'] = state.config.apiKey;
    return h;
  }

  function resolveEndpoint(kind) {
    const c = state.config;
    if (c.mode === 'gateway_proxy') {
      if (kind === 'upload') return { url: `${c.gatewayUrl}/api/system/upload`, headers: gatewayHeaders(false) };
      if (kind === 'followup') return { url: `${c.gatewayUrl}/api/system/followup/trigger`, headers: gatewayHeaders(true) };
      if (kind === 'report') return { url: `${c.gatewayUrl}/api/system/report/daily`, headers: gatewayHeaders(true) };
      if (kind === 'reply') return { url: `${c.gatewayUrl}/api/simulate-reply`, headers: gatewayHeaders(true) };
    }
    if (kind === 'upload') return { url: `${c.n8nUrl}/webhook/cb-dispatch-upload`, headers: {} };
    if (kind === 'followup') return { url: `${c.n8nUrl}/webhook/cb-trigger-followup`, headers: { 'Content-Type': 'application/json' } };
    if (kind === 'report') return { url: `${c.n8nUrl}/webhook/cb-daily-report`, headers: { 'Content-Type': 'application/json' } };
    if (kind === 'reply') return { url: `${c.n8nUrl}/webhook/cb-whatsapp-reply`, headers: { 'Content-Type': 'application/json' } };
    if (kind === 'settings') return { url: `${c.n8nUrl}/webhook/cb-client-settings`, headers: { 'Content-Type': 'application/json' } };
    throw new Error(`Unknown endpoint ${kind}`);
  }

  async function postEndpoint(kind, body, isFormData = false) {
    const target = resolveEndpoint(kind);
    const res = await fetch(target.url, {
      method: 'POST',
      headers: isFormData ? (state.config.mode === 'gateway_proxy' ? gatewayHeaders(false) : {}) : target.headers,
      body: isFormData ? body : JSON.stringify(body)
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { ok: res.ok, status: res.status, data, text };
  }

  // Fallback builder if CB-04 returns excelRows without vendors[]
  function deriveVendorsFromExcelRows(rows) {
    const map = new Map();
    for (const r of rows || []) {
      const name = String(r['Franchisee Name'] || r['Vendor Name'] || 'Unknown').trim();
      const date = String(r['Date'] || '').trim();
      const key = `${name}|${date}`;
      if (!map.has(key)) {
        map.set(key, {
          group_id: '',
          rmf_code: (name.match(/\((RMF[^)]+)\)/i) || [])[1] || '',
          enterprise_name: name,
          whatsapp_no: String(r['Franchisee Number'] || ''),
          billing_date: date,
          dispatch_nos: String(r['Dispatch Doc No.'] || ''),
          invoice_nos: String(r['Invoice No.'] || ''),
          item_count: 1,
          total_amount: Number(r['Total'] || 0),
          followup_stage: r['Followup1'] ? 'DAY_3_SENT' : 'UPLOADED',
          status: r['Live Status'] || 'PENDING',
          followup1_text: r['Followup1'] || '',
          followup2_text: r['Followup 2'] || ''
        });
      } else {
        const cur = map.get(key);
        cur.item_count += 1;
        cur.total_amount += Number(r['Total'] || 0);
        const doc = String(r['Dispatch Doc No.'] || '').trim();
        if (doc && !cur.dispatch_nos.includes(doc)) cur.dispatch_nos += `, ${doc}`;
      }
    }
    return Array.from(map.values());
  }

  // ---------- Status Checks ----------
  async function checkGatewayStatus() {
    const pill = document.getElementById('waStatusBtn');
    const txt = document.getElementById('waStatusText');
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/status`, { headers: gatewayHeaders(false) });
      const data = await res.json();
      if (data.connected) {
        pill.className = 'pill pill-ok';
        txt.textContent = `WhatsApp: +${data.userPhone || 'Connected'}`;
      } else {
        pill.className = 'pill pill-warn';
        txt.textContent = 'WhatsApp: Scan QR';
      }
    } catch {
      pill.className = 'pill pill-err';
      txt.textContent = 'WhatsApp: Gateway Offline';
    }
  }

  // ---------- Live Operations Dashboard (CB-04 dry_run + pagination) ----------
  async function refreshLiveDashboard() {
    const n8nPill = document.getElementById('n8nStatusPill');
    const n8nTxt = document.getElementById('n8nStatusText');

    try {
      const resp = await postEndpoint('report', {
        tenant_slug: state.config.tenantSlug,
        dry_run: true,
        days_back: state.daysBack,
        page: state.page,
        page_size: state.pageSize,
        status_filter: state.statusFilter,
        search: state.searchQuery,
        include_excel_rows: false
      });

      if (!resp.ok || !resp.data) {
        n8nPill.className = 'pill pill-err';
        n8nTxt.textContent = `n8n: HTTP ${resp.status}`;
        showToast(`Failed to fetch live report (HTTP ${resp.status})`, 'err');
        return;
      }

      n8nPill.className = 'pill pill-ok';
      n8nTxt.textContent = state.config.mode === 'direct_n8n' ? 'n8n: Connected Direct' : 'n8n: Connected via Gateway';

      const d = resp.data;
      state.lastReportData = d;
      if (Array.isArray(d.excelRows) && d.excelRows.length > 0) {
        state.excelRows = d.excelRows;
      }
      state.vendors = Array.isArray(d.vendors)
        ? d.vendors
        : deriveVendorsFromExcelRows(d.excelRows || []);

      if (d.pagination) {
        state.page = Number(d.pagination.page || 1);
        state.pageSize = Number(d.pagination.pageSize || state.pageSize);
        state.totalMatching = Number(d.pagination.totalMatchingVendors ?? state.vendors.length);
        state.totalPages = Number(d.pagination.totalPages || 1);
      } else {
        state.totalMatching = state.vendors.length;
        state.totalPages = 1;
      }

      renderKpis(d.metrics || {});
      renderVendorTable(Boolean(d.pagination));
      renderReportPreview(d);
      document.getElementById('dashDigestText').textContent = d.digestText || 'No report text.';
      document.getElementById('trackerMeta').textContent =
        `Last synced: ${new Date().toLocaleTimeString()} • ${(d.metrics?.totalBatches ?? state.totalMatching)} total batches in last ${state.daysBack} days`;
    } catch (err) {
      n8nPill.className = 'pill pill-err';
      n8nTxt.textContent = 'n8n: Unreachable';
      showToast(`Cannot reach n8n at ${state.config.n8nUrl}: ${err.message}`, 'err');
    }
  }

  function renderKpis(m) {
    document.getElementById('kpiMessagedToday').textContent = m.messagedToday ?? 0;
    document.getElementById('kpiReceivedToday').textContent = `${m.receivedTodayVendors ?? 0} Vendors`;
    document.getElementById('kpiReceivedAmount').textContent = `${m.receivedTodayOrders ?? 0} orders • ₹${Number(m.receivedTodayAmount || 0).toFixed(2)}`;
    document.getElementById('kpiYesTotal').textContent = m.totalYesVendors ?? 0;
    document.getElementById('kpiYesOrders').textContent = `${m.totalYesOrders ?? 0} orders`;
    document.getElementById('kpiNoTotal').textContent = m.totalNoVendors ?? 0;
    document.getElementById('kpiNoOrders').textContent = `${m.totalNoOrders ?? 0} orders`;
    document.getElementById('kpiNoReplyTotal').textContent = m.totalNoReplyVendors ?? 0;
    document.getElementById('kpiNoReplyOrders').textContent = `${m.totalNoReplyOrders ?? 0} orders`;
    document.getElementById('kpiPendingTotal').textContent = m.totalPendingVendors ?? 0;
    document.getElementById('kpiPendingOrders').textContent = `${m.totalPendingOrders ?? 0} orders`;
  }

  function statusBadge(st) {
    const s = String(st || 'PENDING').toUpperCase();
    if (s === 'YES') return '<span class="badge badge-yes">YES</span>';
    if (s === 'NO') return '<span class="badge badge-no">NO</span>';
    if (s === 'NO_REPLY') return '<span class="badge badge-noreply">NO REPLY</span>';
    return '<span class="badge badge-pending">PENDING</span>';
  }

  function renderVendorTable(serverPaginated = false) {
    const tbody = document.getElementById('vendorTableBody');
    const q = state.searchQuery.trim().toLowerCase();

    const filtered = serverPaginated
      ? state.vendors
      : state.vendors.filter(v => {
          const st = String(v.status || 'PENDING').toUpperCase();
          if (state.statusFilter !== 'ALL' && st !== state.statusFilter) return false;
          if (!q) return true;
          const hay = [v.enterprise_name, v.rmf_code, v.whatsapp_no, v.dispatch_nos, v.invoice_nos, v.billing_date]
            .join(' ')
            .toLowerCase();
          return hay.includes(q);
        });

    const total = serverPaginated ? state.totalMatching : filtered.length;
    const totalPages = serverPaginated ? state.totalPages : Math.max(1, Math.ceil(total / state.pageSize));
    const pageRows = serverPaginated
      ? filtered
      : filtered.slice((state.page - 1) * state.pageSize, state.page * state.pageSize);

    document.getElementById('paginationInfo').textContent = total === 0
      ? 'Showing 0 batches'
      : `Showing ${(state.page - 1) * state.pageSize + 1}–${Math.min(state.page * state.pageSize, total)} of ${total} batches`;
    document.getElementById('pageIndicator').textContent = `Page ${state.page} of ${totalPages}`;
    document.getElementById('prevPageBtn').disabled = state.page <= 1;
    document.getElementById('nextPageBtn').disabled = state.page >= totalPages;

    if (pageRows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No vendor batches match the current filter.</td></tr>';
      return;
    }

    tbody.innerHTML = pageRows.map(v => {
      const canTrigger = v.group_id && (v.status === 'PENDING' || v.status === 'NO');
      const notes = [v.followup1_text, v.followup2_text].filter(Boolean).join(' | ') || '-';
      const actionBtn = canTrigger
        ? `<button class="btn btn-primary btn-sm trigger-one-btn" data-gid="${esc(v.group_id)}" data-name="${esc(v.enterprise_name)}">Send Follow-Up</button>`
        : '<span class="muted">-</span>';
      return `<tr>
        <td>${esc(v.billing_date || '-')}</td>
        <td><strong>${esc(v.enterprise_name || '-')}</strong><div class="muted">${esc(v.rmf_code || '')}</div></td>
        <td>${esc(v.whatsapp_no ? '+' + v.whatsapp_no : 'Missing')}</td>
        <td><div>${esc(v.dispatch_nos || '-')}</div><div class="muted">${esc(v.invoice_nos || '')}</div></td>
        <td>${esc(v.item_count || 1)} orders<div class="muted">₹${Number(v.total_amount || 0).toFixed(2)}</div></td>
        <td>${esc(v.followup_stage || 'UPLOADED')}</td>
        <td class="muted">${esc(notes)}</td>
        <td>${statusBadge(v.status)}</td>
        <td>${actionBtn}</td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('.trigger-one-btn').forEach(btn => {
      btn.addEventListener('click', () => triggerSingleFollowUp(btn.dataset.gid, btn.dataset.name, btn));
    });
  }

  async function triggerSingleFollowUp(groupId, name, btn) {
    if (!confirm(`Send WhatsApp follow-up message now to "${name}"?`)) return;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      const custTpl = document.getElementById('custTemplate').value.trim();
      const resp = await postEndpoint('followup', {
        tenant_slug: state.config.tenantSlug,
        force_group_id: groupId,
        ...(custTpl ? { custom_template: custTpl } : {})
      });
      if (resp.ok && resp.data?.sentCount > 0) {
        showToast(`Follow-up sent to ${name}!`, 'ok');
      } else {
        showToast(`CB-02 completed (status ${resp.status}): ${resp.data?.reason || resp.text || '0 sent'}`, 'info');
      }
      await refreshLiveDashboard();
    } catch (err) {
      showToast(`Follow-up error: ${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  document.getElementById('runDueBatchBtn').addEventListener('click', async () => {
    if (!confirm('Trigger CB-02 to message all currently due Day +3 / Day +5 vendors?')) return;
    const btn = document.getElementById('runDueBatchBtn');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Running...';
    try {
      const custTpl = document.getElementById('custTemplate').value.trim();
      const resp = await postEndpoint('followup', {
        tenant_slug: state.config.tenantSlug,
        batch_limit: 50,
        ...(custTpl ? { custom_template: custTpl } : {})
      });
      if (resp.ok) {
        showToast(`CB-02 batch done: sent=${resp.data?.sentCount ?? 0}, failed=${resp.data?.failedCount ?? 0}`, 'ok');
        await refreshLiveDashboard();
      } else {
        showToast(`CB-02 aborted (HTTP ${resp.status}): ${resp.data?.reason || resp.text}`, 'err');
      }
    } catch (err) {
      showToast(`CB-02 request failed: ${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // ---------- CSV Export ----------
  function csvEscape(v) {
    const s = String(v === null || v === undefined ? '' : v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  async function downloadExcelCsv() {
    showToast('Preparing Excel CSV export...', 'info');
    try {
      const resp = await postEndpoint('report', {
        tenant_slug: state.config.tenantSlug,
        dry_run: true,
        days_back: state.daysBack,
        include_excel_rows: true
      });
      const rows = (resp.ok && Array.isArray(resp.data?.excelRows)) ? resp.data.excelRows : state.excelRows;
      if (!rows.length) {
        showToast('No Excel rows available to export in this window.', 'err');
        return;
      }
      state.excelRows = rows;
      const cols = Array.from(new Set(rows.flatMap(r => Object.keys(r || {}))));
      const lines = [cols.map(csvEscape).join(',')];
      for (const r of rows) {
        lines.push(cols.map(c => csvEscape(r[c])).join(','));
      }
      const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cb-dispatch-report-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast(`Downloaded ${rows.length} rows to CSV!`, 'ok');
    } catch (err) {
      showToast(`Export error: ${err.message}`, 'err');
    }
  }

  document.getElementById('exportCsvTopBtn').addEventListener('click', downloadExcelCsv);
  document.getElementById('repDownloadCsvBtn').addEventListener('click', downloadExcelCsv);

  // ---------- Upload Excel (CB-01) ----------
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('excelFileInput');

  function setSelectedFile(f) {
    state.selectedFile = f;
    document.getElementById('dropzoneTitle').textContent = f ? f.name : 'Drop Excel file here or click to browse';
    document.getElementById('dropzoneHint').textContent = f ? `${(f.size / 1024).toFixed(1)} KB ready to upload` : 'Expected field: file • Max 25 MB';
  }

  fileInput.addEventListener('change', () => setSelectedFile(fileInput.files[0] || null));
  dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', e => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files?.[0]) setSelectedFile(e.dataTransfer.files[0]);
  });

  document.getElementById('uploadSubmitBtn').addEventListener('click', async () => {
    if (!state.selectedFile) {
      showToast('Please choose an Excel/CSV file first.', 'err');
      return;
    }
    const fd = new FormData();
    fd.append('tenant_slug', document.getElementById('uploadTenantInput').value.trim() || state.config.tenantSlug);
    fd.append('file', state.selectedFile);

    const btn = document.getElementById('uploadSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Uploading & Validating...';
    const box = document.getElementById('uploadSummaryBox');
    const rawOut = document.getElementById('uploadRawOut');

    try {
      const resp = await postEndpoint('upload', fd, true);
      rawOut.classList.remove('hidden');
      rawOut.textContent = JSON.stringify(resp.data || resp.text, null, 2);

      if (resp.status === 200 && resp.data?.status === 'COMMITTED') {
        const s = resp.data.summary || {};
        const warns = (resp.data.warnings || []).map(w => `<li>${esc(w)}</li>`).join('');
        box.innerHTML = `<div style="color:#4ade80;font-weight:700;margin-bottom:8px;">Committed Successfully!</div>
          <div>Consolidated Vendors: <strong>${s.consolidatedVendorsToMessage}</strong> | New Items: <strong>${s.newlyInsertedItems}</strong> | Deduplicated: <strong>${s.deduplicatedSkippedItems ?? 0}</strong> | Skipped: <strong>${s.skippedRows}</strong></div>
          ${warns ? `<ul style="margin-top:8px;padding-left:18px;color:#fbbf24;">${warns}</ul>` : ''}`;
        showToast('Dispatch Excel uploaded & committed!', 'ok');
        await refreshLiveDashboard();
      } else if (resp.status === 409) {
        box.innerHTML = `<div style="color:#fbbf24;font-weight:700;">Duplicate File Rejected (409)</div><div class="muted">This exact file was already uploaded (${esc(resp.data?.existing_upload_id || '')}).</div>`;
        showToast('Duplicate file rejected (already uploaded).', 'info');
      } else {
        box.innerHTML = `<div style="color:#f87171;font-weight:700;">Upload Failed (HTTP ${resp.status})</div>`;
        showToast(`Upload failed: HTTP ${resp.status}`, 'err');
      }
    } catch (err) {
      showToast(`Upload error: ${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Upload & Process Sheet';
    }
  });

  // ---------- Reports & Delivery Channels (CB-04) ----------
  function renderReportPreview(d) {
    document.getElementById('repDigestPreview').textContent = d.digestText || 'No report text.';
    const hasRows = (Array.isArray(d.excelRows) && d.excelRows.length > 0) || Number(d.metrics?.totalBatches || state.totalMatching || 0) > 0;
    document.getElementById('repDownloadCsvBtn').disabled = !hasRows;
    document.getElementById('repChannelStatus').textContent = d.dryRun
      ? 'Preview mode (no messages sent).'
      : `WhatsApp sent: ${d.sendWhatsappDigest ? 'Yes (' + d.supportChatId + ')' : 'Skipped'} • Email sent: ${d.sendEmailDigest ? 'Yes (' + d.reportEmailTo + ')' : 'Skipped'}`;
  }

  async function runReportAction(dryRun) {
    const payload = {
      tenant_slug: document.getElementById('repTenantSlug').value.trim() || state.config.tenantSlug,
      dry_run: dryRun,
      send_whatsapp: !dryRun && document.getElementById('repSendWhatsapp').checked,
      send_email: !dryRun && document.getElementById('repSendEmail').checked,
      days_back: Number(document.getElementById('repDaysBack').value || 60),
      include_excel_rows: false
    };
    const waOv = document.getElementById('repWaOverride').value.trim();
    const emTo = document.getElementById('repEmailTo').value.trim();
    const emSub = document.getElementById('repEmailSubject').value.trim();
    if (waOv) payload.support_whatsapp_no = waOv;
    if (emTo) payload.report_email_to = emTo;
    if (emSub) payload.email_subject = emSub;

    try {
      const resp = await postEndpoint('report', payload);
      if (resp.ok && resp.data) {
        state.lastReportData = resp.data;
        if (Array.isArray(resp.data.excelRows) && resp.data.excelRows.length > 0) {
          state.excelRows = resp.data.excelRows;
        }
        renderReportPreview(resp.data);
        renderKpis(resp.data.metrics || {});
        showToast(dryRun ? 'Report preview updated.' : 'Daily report triggered!', 'ok');
      } else {
        showToast(`Report error (HTTP ${resp.status}): ${resp.text}`, 'err');
      }
    } catch (err) {
      showToast(`Report request failed: ${err.message}`, 'err');
    }
  }

  document.getElementById('repPreviewBtn').addEventListener('click', () => runReportAction(true));
  document.getElementById('repSendNowBtn').addEventListener('click', () => runReportAction(false));

  // ---------- Customizations & Template Preview ----------
  function renderTemplatePreview() {
    const raw = document.getElementById('custTemplate').value.trim() || DEFAULT_TEMPLATE;
    const sampleVars = {
      stage_label: '1st Follow-Up (Day +3)',
      enterprise_name: 'Sunrise Realty Hub',
      rmf_code: 'RMF900301',
      item_count: '2',
      total_amount: '9765.00',
      billing_date: '01-12-2026',
      dispatch_nos: 'MDOC-3001, MDOC-3002',
      invoice_nos: 'MINV-2026-301',
      courier_names: 'DTDC Priority',
      items: '• 4 x Exterior Branding Standee\n• 10 x Client Welcome Kit Box'
    };
    const rendered = raw.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}?\}/g, (_, k) =>
      sampleVars[k] !== undefined ? sampleVars[k] : `{{${k}}}`
    );
    document.getElementById('custTemplatePreview').textContent = rendered;
  }

  document.getElementById('custTemplate').addEventListener('input', renderTemplatePreview);
  document.querySelectorAll('#templateTokens .token-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const ta = document.getElementById('custTemplate');
      const start = ta.selectionStart || ta.value.length;
      const tok = chip.dataset.token;
      ta.value = ta.value.slice(0, start) + tok + ta.value.slice(start);
      ta.focus();
      renderTemplatePreview();
    });
  });

  document.getElementById('resetTemplateBtn').addEventListener('click', () => {
    document.getElementById('custTemplate').value = DEFAULT_TEMPLATE;
    renderTemplatePreview();
  });

  function applySettingsToUi(s) {
    if (!s) return;
    if (s.support_whatsapp_no) document.getElementById('custSupportWa').value = s.support_whatsapp_no;
    if (s.report_email_to) {
      document.getElementById('custReportEmail').value = s.report_email_to;
      document.getElementById('repEmailTo').value = s.report_email_to;
    }
    if (s.exclude_by_hand !== undefined) document.getElementById('custExcludeByHand').checked = Boolean(s.exclude_by_hand);
    if (s.send_report_whatsapp !== undefined) {
      document.getElementById('custDefaultWa').checked = Boolean(s.send_report_whatsapp);
      document.getElementById('repSendWhatsapp').checked = Boolean(s.send_report_whatsapp);
    }
    if (s.send_report_email !== undefined) {
      document.getElementById('custDefaultEmail').checked = Boolean(s.send_report_email);
      document.getElementById('repSendEmail').checked = Boolean(s.send_report_email);
    }
    if (s.custom_followup_template) {
      document.getElementById('custTemplate').value = s.custom_followup_template;
    }
    renderTemplatePreview();
  }

  async function loadClientSettings() {
    try {
      const local = JSON.parse(localStorage.getItem(CUST_KEY) || 'null');
      if (local) applySettingsToUi(local);
      const resp = await postEndpoint('settings', { action: 'get', tenant_slug: state.config.tenantSlug });
      if (resp.ok && resp.data?.ok && resp.data.settings) {
        applySettingsToUi(resp.data.settings);
        localStorage.setItem(CUST_KEY, JSON.stringify(resp.data.settings));
        showToast('Loaded tenant settings from n8n.', 'ok');
      }
    } catch {
      // CB-05 webhook optional; local customizations still apply
    }
  }

  document.getElementById('loadSettingsBtn').addEventListener('click', loadClientSettings);

  document.getElementById('saveSettingsBtn').addEventListener('click', async () => {
    const payload = {
      action: 'save',
      tenant_slug: state.config.tenantSlug,
      support_whatsapp_no: document.getElementById('custSupportWa').value.trim(),
      report_email_to: document.getElementById('custReportEmail').value.trim(),
      exclude_by_hand: document.getElementById('custExcludeByHand').checked,
      send_report_whatsapp: document.getElementById('custDefaultWa').checked,
      send_report_email: document.getElementById('custDefaultEmail').checked,
      custom_followup_template: document.getElementById('custTemplate').value.trim()
    };
    localStorage.setItem(CUST_KEY, JSON.stringify(payload));
    applySettingsToUi(payload);

    try {
      const resp = await postEndpoint('settings', payload);
      if (resp.ok && resp.data?.ok) {
        showToast('Customizations saved to PostgreSQL via n8n!', 'ok');
      } else {
        showToast('Saved locally in browser (import CB-05 in n8n to persist in DB).', 'info');
      }
    } catch {
      showToast('Saved locally in browser (import CB-05 in n8n to persist in DB).', 'info');
    }
  });

  // ---------- CB-03 Simulator ----------
  document.querySelectorAll('.sim-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('simText').value = btn.dataset.val;
    });
  });

  document.getElementById('simSendBtn').addEventListener('click', async () => {
    const from = document.getElementById('simPhone').value.trim();
    const text = document.getElementById('simText').value.trim();
    if (!from || !text) {
      showToast('Enter both phone and reply text.', 'err');
      return;
    }
    const out = document.getElementById('simOut');
    out.classList.remove('hidden');
    out.textContent = 'Sending simulated reply to CB-03...';

    const body = state.config.mode === 'gateway_proxy'
      ? { from, text }
      : { fromMe: false, from: `${from.replace(/\D/g, '')}@c.us`, phone: from, text, messageId: `sim_${Date.now()}` };

    try {
      const resp = await postEndpoint('reply', body);
      out.textContent = JSON.stringify(resp.data || resp.text, null, 2);
      if (resp.ok) {
        showToast('CB-03 processed simulated reply!', 'ok');
        await refreshLiveDashboard();
      } else {
        showToast(`Simulator HTTP ${resp.status}`, 'err');
      }
    } catch (err) {
      out.textContent = `Request error: ${err.message}`;
      showToast(`Simulator error: ${err.message}`, 'err');
    }
  });

  // ---------- Tabs, Search, Filters & Modals ----------
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      switchToTab(tab.dataset.tab);
    });
  });

  let searchTimer = null;
  document.getElementById('vendorSearch').addEventListener('input', e => {
    state.searchQuery = e.target.value;
    state.page = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(refreshLiveDashboard, 350);
  });

  document.getElementById('dashDaysBack').addEventListener('change', e => {
    state.daysBack = Number(e.target.value || 60);
    document.getElementById('repDaysBack').value = String(state.daysBack);
    state.page = 1;
    refreshLiveDashboard();
  });

  document.getElementById('dashPageSize').addEventListener('change', e => {
    state.pageSize = Number(e.target.value || 50);
    state.page = 1;
    refreshLiveDashboard();
  });

  document.getElementById('prevPageBtn').addEventListener('click', () => {
    if (state.page > 1) {
      state.page -= 1;
      refreshLiveDashboard();
    }
  });

  document.getElementById('nextPageBtn').addEventListener('click', () => {
    if (state.page < state.totalPages) {
      state.page += 1;
      refreshLiveDashboard();
    }
  });

  document.getElementById('dashDigestToggleBtn').addEventListener('click', e => {
    const panel = document.getElementById('dashDigestPanel');
    const hidden = panel.classList.toggle('hidden');
    e.target.textContent = hidden ? 'Show Daily Summary' : 'Hide Daily Summary';
  });

  document.querySelectorAll('.filter-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      state.statusFilter = pill.dataset.status;
      state.page = 1;
      refreshLiveDashboard();
    });
  });

  const connModal = document.getElementById('connModal');
  document.getElementById('openConnModalBtn').addEventListener('click', () => {
    document.getElementById('cfgMode').value = state.config.mode;
    document.getElementById('cfgN8nUrl').value = state.config.n8nUrl;
    document.getElementById('cfgGatewayUrl').value = state.config.gatewayUrl;
    document.getElementById('cfgApiKey').value = state.config.apiKey;
    document.getElementById('cfgTenantSlug').value = state.config.tenantSlug;
    connModal.classList.remove('hidden');
  });
  document.getElementById('closeConnModalBtn').addEventListener('click', () => connModal.classList.add('hidden'));
  document.getElementById('cancelConnBtn').addEventListener('click', () => connModal.classList.add('hidden'));
  document.getElementById('saveConnBtn').addEventListener('click', () => {
    saveConfig({
      mode: document.getElementById('cfgMode').value,
      n8nUrl: document.getElementById('cfgN8nUrl').value.trim().replace(/\/+$/, ''),
      gatewayUrl: document.getElementById('cfgGatewayUrl').value.trim().replace(/\/+$/, ''),
      apiKey: document.getElementById('cfgApiKey').value.trim(),
      tenantSlug: document.getElementById('cfgTenantSlug').value.trim() || 'default-client'
    });
    document.getElementById('uploadTenantInput').value = state.config.tenantSlug;
    document.getElementById('repTenantSlug').value = state.config.tenantSlug;
    document.getElementById('openGatewayLink').href = state.config.gatewayUrl;
    connModal.classList.add('hidden');
    showToast('Connection settings updated.', 'ok');
    checkGatewayStatus();
    refreshLiveDashboard();
  });

  const qrModal = document.getElementById('qrModal');
  async function loadQrModal() {
    const body = document.getElementById('qrModalBody');
    body.textContent = 'Checking gateway QR status...';
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/qr`, { headers: gatewayHeaders(false) });
      const data = await res.json();
      if (data.connected) {
        body.innerHTML = '<div style="color:#4ade80;font-weight:700;">WhatsApp is connected and ready!</div>';
      } else if (data.qrDataUrl) {
        body.innerHTML = `<img src="${data.qrDataUrl}" alt="WhatsApp QR" class="qr-preview-img" /><div>Scan with WhatsApp &rarr; Linked Devices</div>`;
      } else {
        body.textContent = 'QR code is initializing — click Refresh QR in a few seconds.';
      }
    } catch {
      body.textContent = `Could not reach gateway at ${state.config.gatewayUrl}`;
    }
  }

  // ---------- WhatsApp Signup / Onboarding Tab ----------
  let waQrTimer = null;

  function switchToTab(tabName) {
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tabName));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tabName}`));
    if (tabName === 'whatsapp') {
      refreshWhatsAppSignupState();
    }
  }

  async function refreshWhatsAppSignupState() {
    const badge = document.getElementById('waSignupBadge');
    const summary = document.getElementById('waSignupSummary');
    const qrBox = document.getElementById('waSignupQrBox');
    const discBtn = document.getElementById('waDisconnectBtn');

    try {
      const statusRes = await fetch(`${state.config.gatewayUrl}/api/status`, { headers: gatewayHeaders(false) });
      const st = await statusRes.json();

      if (st.connected) {
        badge.className = 'badge badge-yes';
        badge.textContent = `Connected (+${st.userPhone || 'QR'})`;
        summary.textContent = `Linked as +${st.userPhone || ''} ${st.userName ? '(' + st.userName + ')' : ''} • Ready to send & receive`;
        discBtn.classList.remove('hidden');
        qrBox.innerHTML = `<div style="color:#4ade80;font-weight:700;margin-bottom:4px;">WhatsApp Connected!</div><div class="muted">+${esc(st.userPhone || '')} is linked via QR session.</div>`;
        if (st.userPhone && !document.getElementById('waTestPhone').value) {
          document.getElementById('waTestPhone').value = st.userPhone;
        }
      } else {
        badge.className = 'badge badge-noreply';
        badge.textContent = 'Waiting for QR Scan';
        summary.textContent = 'Scan the QR code below with your dedicated WhatsApp / WhatsApp Business phone.';
        discBtn.classList.add('hidden');
        const qrRes = await fetch(`${state.config.gatewayUrl}/api/qr`, { headers: gatewayHeaders(false) });
        const qrData = await qrRes.json();
        if (qrData.qrDataUrl) {
          qrBox.innerHTML = `<img src="${qrData.qrDataUrl}" alt="WhatsApp QR Code" class="qr-preview-img" /><div class="muted">Auto-refreshes every 4s while on this page</div>`;
        } else {
          qrBox.innerHTML = '<div class="muted">Generating QR code... click <strong>Refresh QR</strong> or <strong>Generate New QR</strong>.</div>';
        }
      }
    } catch (err) {
      badge.className = 'badge badge-no';
      badge.textContent = 'Gateway Unreachable';
      summary.textContent = `Cannot reach gateway at ${state.config.gatewayUrl}`;
      qrBox.innerHTML = `<div class="muted">${esc(err.message)}</div>`;
    }
  }

  document.getElementById('waStatusBtn').addEventListener('click', () => switchToTab('whatsapp'));
  document.getElementById('waRefreshStateBtn').addEventListener('click', refreshWhatsAppSignupState);
  document.getElementById('waRefreshQrBtn').addEventListener('click', refreshWhatsAppSignupState);

  document.getElementById('waResetQrBtn').addEventListener('click', async () => {
    try {
      await fetch(`${state.config.gatewayUrl}/api/session/logout`, {
        method: 'POST',
        headers: gatewayHeaders(false)
      });
      showToast('Resetting WhatsApp session and generating fresh QR...', 'info');
      setTimeout(refreshWhatsAppSignupState, 1500);
    } catch (err) {
      showToast(`QR reset failed: ${err.message}`, 'err');
    }
  });

  document.getElementById('waDisconnectBtn').addEventListener('click', async () => {
    if (!confirm('Disconnect the current WhatsApp number and generate a new QR code?')) return;
    try {
      await fetch(`${state.config.gatewayUrl}/api/session/logout`, {
        method: 'POST',
        headers: gatewayHeaders(false)
      });
      showToast('Disconnected. Scan the new QR code to link another number.', 'info');
      setTimeout(() => { checkGatewayStatus(); refreshWhatsAppSignupState(); }, 1500);
    } catch (err) {
      showToast(`Disconnect failed: ${err.message}`, 'err');
    }
  });

  document.getElementById('waSendTestBtn').addEventListener('click', async () => {
    const phone = document.getElementById('waTestPhone').value.trim();
    const text = document.getElementById('waTestMsg').value.trim();
    const out = document.getElementById('waTestOut');
    if (!phone || !text) {
      showToast('Enter recipient phone and test message.', 'err');
      return;
    }
    out.classList.remove('hidden');
    out.textContent = 'Sending verification WhatsApp message...';
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/messages/send`, {
        method: 'POST',
        headers: gatewayHeaders(true),
        body: JSON.stringify({ phone, text })
      });
      const data = await res.json();
      out.textContent = JSON.stringify(data, null, 2);
      if (res.ok && data.sent) {
        showToast('Verification WhatsApp message sent!', 'ok');
      } else {
        showToast(data.error || 'Failed to send test message', 'err');
      }
    } catch (err) {
      out.textContent = `Request error: ${err.message}`;
      showToast(`Test send failed: ${err.message}`, 'err');
    }
  });

  if (!waQrTimer) {
    waQrTimer = setInterval(() => {
      const panel = document.getElementById('tab-whatsapp');
      if (panel && panel.classList.contains('active') && !appShell.classList.contains('hidden')) {
        refreshWhatsAppSignupState();
      }
    }, 4500);
  }

  document.getElementById('closeQrModalBtn').addEventListener('click', () => qrModal.classList.add('hidden'));
  document.getElementById('refreshQrModalBtn').addEventListener('click', loadQrModal);
  document.getElementById('refreshAllBtn').addEventListener('click', () => {
    checkGatewayStatus();
    refreshLiveDashboard();
  });

  // ---------- Built-in Single-Password Gate ----------
  const loginGate = document.getElementById('loginGate');
  const appShell = document.getElementById('appShell');
  const loginForm = document.getElementById('loginForm');
  const loginPasswordInput = document.getElementById('loginPasswordInput');
  const loginError = document.getElementById('loginError');
  const loginSubmitBtn = document.getElementById('loginSubmitBtn');
  const lockPortalBtn = document.getElementById('lockPortalBtn');

  function showLoginGate(errMsg = '') {
    appShell.classList.add('hidden');
    loginGate.classList.remove('hidden');
    if (errMsg) {
      loginError.textContent = errMsg;
      loginError.classList.remove('hidden');
    } else {
      loginError.classList.add('hidden');
      loginError.textContent = '';
    }
    setTimeout(() => loginPasswordInput && loginPasswordInput.focus(), 50);
  }

  function unlockDashboardUi(passwordRequired) {
    loginGate.classList.add('hidden');
    appShell.classList.remove('hidden');
    lockPortalBtn.classList.toggle('hidden', !passwordRequired);
    document.getElementById('uploadTenantInput').value = state.config.tenantSlug;
    document.getElementById('repTenantSlug').value = state.config.tenantSlug;
    document.getElementById('openGatewayLink').href = state.config.gatewayUrl;
    renderTemplatePreview();
    checkGatewayStatus();
    refreshLiveDashboard();
  }

  async function initPortalSession() {
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/auth/check`, {
        credentials: 'include'
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.authenticated) {
        unlockDashboardUi(Boolean(data.passwordRequired));
        return;
      }
      showLoginGate();
    } catch {
      showLoginGate('Gateway unreachable right now. Enter password or wait a few seconds and retry.');
    }
  }

  loginForm.addEventListener('submit', async e => {
    e.preventDefault();
    const password = loginPasswordInput.value;
    loginSubmitBtn.disabled = true;
    loginSubmitBtn.textContent = 'Checking...';
    loginError.classList.add('hidden');

    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ password })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.authenticated) {
        loginPasswordInput.value = '';
        unlockDashboardUi(Boolean(data.passwordRequired));
      } else {
        showLoginGate(data.error || 'Incorrect password.');
        loginPasswordInput.select();
      }
    } catch (err) {
      showLoginGate(`Could not reach gateway: ${err.message}`);
    } finally {
      loginSubmitBtn.disabled = false;
      loginSubmitBtn.textContent = 'Unlock Dashboard';
    }
  });

  lockPortalBtn.addEventListener('click', async () => {
    try {
      await fetch(`${state.config.gatewayUrl}/api/auth/logout`, {
        method: 'POST',
        credentials: 'include'
      });
    } catch {}
    showLoginGate();
  });

  initPortalSession();
})();
