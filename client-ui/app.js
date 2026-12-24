(() => {
  const CFG_KEY = 'cb_client_portal_config_v1';
  const CUST_KEY = 'cb_client_portal_customizations_v1';
  const THEME_KEY = 'cb_portal_theme_v1';
  const DOGRAH_KEY = 'cb_dograh_config_v1';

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
    stateFilter: 'ALL',
    cityFilter: 'ALL',
    courierFilter: 'ALL',
    stageFilter: 'ALL',
    waStatusFilter: 'ALL',
    dispatchCallFilter: 'ALL',
    escalationCallFilter: 'ALL',
    dateFrom: '',
    dateTo: '',
    searchQuery: '',
    daysBack: 60,
    page: 1,
    pageSize: 50,
    totalMatching: 0,
    totalPages: 1,
    selectedFile: null,
    lastReportData: null,
    stateRules: [],
    callQaMap: {},
    activeCallGroupId: null,
    activeDrawerGroupId: null,
    currentUser: null,
    paymentInvoices: [],
    paymentKpis: {},
    paymentUploads: [],
    activePaymentInvoice: null,
    paySelectedFile: null,
    paymentReportData: null
  };

  function isServedFromHttp() {
    return window.location.protocol === 'http:' || window.location.protocol === 'https:';
  }

  function loadConfig() {
    const httpHosted = isServedFromHttp();
    const defaultMode = httpHosted ? 'gateway_proxy' : 'direct_n8n';
    const defaultGateway = httpHosted ? window.location.origin : 'http://localhost:3002';
    try {
      const saved = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
      return {
        mode: saved.mode || defaultMode,
        n8nUrl: (saved.n8nUrl || 'http://localhost:5678').replace(/\/+$/, ''),
        gatewayUrl: (saved.gatewayUrl || defaultGateway).replace(/\/+$/, ''),
        apiKey: saved.apiKey || '',
        tenantSlug: saved.tenantSlug || 'default-client'
      };
    } catch {
      return {
        mode: defaultMode,
        n8nUrl: 'http://localhost:5678',
        gatewayUrl: defaultGateway,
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
    const el = document.getElementById('toastBanner') || document.getElementById('toast');
    if (!el) return;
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
      if (kind === 'settings') return { url: `${c.gatewayUrl}/api/system/settings`, headers: gatewayHeaders(true) };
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
      credentials: 'same-origin',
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
  async function checkSessionGateStatus() {
    if (!isServedFromHttp()) return;
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/auth/me`, { credentials: 'same-origin' });
      const data = await res.json();
      if (res.ok && data.passwordRequired) {
        document.getElementById('portalLogoutForm')?.classList.remove('hidden');
      }
      if (res.ok && data.user) {
        state.currentUser = data.user;
        const bar = document.getElementById('userIdentityBar');
        const nameEl = document.getElementById('userDisplayName');
        const roleEl = document.getElementById('userRoleBadge');
        const scopeEl = document.getElementById('userStateScopeBadge');
        if (bar) bar.classList.remove('hidden');
        if (nameEl) nameEl.textContent = data.user.fullName || data.user.username || 'User';
        if (roleEl) roleEl.textContent = data.user.role || 'OPERATOR';
        const states = Array.isArray(data.user.allowedStates) ? data.user.allowedStates : [];
        if (scopeEl) scopeEl.textContent = states.length ? `• ${states.join(', ')}` : '• ALL States';
        if (data.user.role === 'SUPER_ADMIN') {
          document.getElementById('superAdminLinksWrap')?.classList.remove('hidden');
          if (typeof loadUsers === 'function') loadUsers();
        } else {
          document.getElementById('teamUsersCard')?.classList.add('hidden');
        }
        if (data.user.role === 'CALLBACK_OPERATOR') {
          document.getElementById('saveSettingsBtn')?.classList.add('hidden');
          document.getElementById('srSaveBtn')?.classList.add('hidden');
        }
      }
    } catch {
      // Ignore if running standalone against older gateway
    }
  }

  async function checkGatewayStatus() {
    const pill = document.getElementById('waStatusBtn');
    const txt = document.getElementById('waStatusText');
    if (!pill || !txt) return;
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/status`, { credentials: 'same-origin' });
      const data = await res.json();
      if (data.connected) {
        pill.className = 'pill pill-ok';
        txt.textContent = data.provider === 'cloud_api'
          ? 'WhatsApp: Cloud API Ready'
          : data.provider === 'simulator'
            ? 'WhatsApp: Simulator Ready'
            : `WhatsApp: +${data.userPhone || 'Connected'}`;
      } else {
        pill.className = 'pill pill-warn';
        txt.textContent = data.provider === 'cloud_api'
          ? 'WhatsApp: Set Cloud API Key'
          : 'WhatsApp: Scan QR';
      }
    } catch {
      pill.className = 'pill pill-err';
      txt.textContent = 'WhatsApp: Gateway Offline';
    }
  }

  function activeReportFilters() {
    return {
      status_filter: state.statusFilter,
      state_filter: state.stateFilter,
      city_filter: state.cityFilter,
      courier_filter: state.courierFilter,
      stage_filter: state.stageFilter,
      wa_status_filter: state.waStatusFilter,
      dispatch_call_filter: state.dispatchCallFilter,
      escalation_call_filter: state.escalationCallFilter,
      date_from: state.dateFrom || null,
      date_to: state.dateTo || null,
      search: state.searchQuery
    };
  }

  function populateFilterDropdown(selectId, values, currentVal, allLabel) {
    const el = document.getElementById(selectId);
    if (!el) return;
    const opts = [`<option value="ALL">${allLabel}</option>`].concat(
      (values || []).map(v => `<option value="${esc(v)}">${esc(v)}</option>`)
    );
    el.innerHTML = opts.join('');
    el.value = (values || []).includes(currentVal) ? currentVal : 'ALL';
  }

  // ---------- Live Operations Dashboard (CB-04 dry_run + pagination + multi-filters) ----------
  async function refreshLiveDashboard() {
    const n8nPill = document.getElementById('n8nStatusPill');
    const n8nTxt = document.getElementById('n8nStatusText');
    if (!n8nPill && !document.getElementById('vendorTableBody')) return;

    try {
      const resp = await postEndpoint('report', {
        tenant_slug: state.config.tenantSlug,
        dry_run: true,
        days_back: state.daysBack,
        page: state.page,
        page_size: state.pageSize,
        ...activeReportFilters(),
        include_excel_rows: false
      });

      if (!resp.ok || !resp.data) {
        if (n8nPill) n8nPill.className = 'pill pill-err';
        if (n8nTxt) n8nTxt.textContent = `n8n: HTTP ${resp.status}`;
        showToast(`Failed to fetch live report (HTTP ${resp.status})`, 'err');
        return;
      }

      if (n8nPill) n8nPill.className = 'pill pill-ok';
      if (n8nTxt) n8nTxt.textContent = state.config.mode === 'direct_n8n' ? 'n8n: Connected Direct' : 'n8n: Connected via Gateway';

      const d = resp.data;
      state.lastReportData = d;
      if (Array.isArray(d.excelRows) && d.excelRows.length > 0) {
        state.excelRows = d.excelRows;
      }
      state.vendors = Array.isArray(d.vendors)
        ? d.vendors
        : deriveVendorsFromExcelRows(d.excelRows || []);

      if (d.filterOptions) {
        populateFilterDropdown('filterState', d.filterOptions.states, state.stateFilter, 'All States');
        populateFilterDropdown('filterCity', d.filterOptions.cities, state.cityFilter, 'All Locations');
        populateFilterDropdown('filterCourier', d.filterOptions.couriers, state.courierFilter, 'All Couriers');
        populateFilterDropdown('repStateFilter', d.filterOptions.states, state.stateFilter, 'All States');
        populateFilterDropdown('repCityFilter', d.filterOptions.cities, state.cityFilter, 'All Locations');
        populateFilterDropdown('repCourierFilter', d.filterOptions.couriers, state.courierFilter, 'All Couriers');
      }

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
      updateCallbackPipelineSummary(d.metrics || {}, state.vendors);
      renderCallingDashboard();
      const dashDigestEl = document.getElementById('dashDigestText');
      if (dashDigestEl) dashDigestEl.textContent = d.digestText || 'No report text.';
      const trackerMetaEl = document.getElementById('trackerMeta');
      if (trackerMetaEl) {
        trackerMetaEl.textContent =
          `Last synced: ${new Date().toLocaleTimeString()} • ${(d.metrics?.totalBatches ?? state.totalMatching)} total batches in last ${state.daysBack} days`;
      }
    } catch (err) {
      if (n8nPill) n8nPill.className = 'pill pill-err';
      if (n8nTxt) n8nTxt.textContent = 'n8n: Unreachable';
      showToast(`Cannot reach n8n at ${state.config.n8nUrl}: ${err.message}`, 'err');
    }
  }

  function renderKpis(m) {
    const setK = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setK('kpiMessagedToday', m.messagedToday ?? 0);
    setK('kpiReceivedToday', `${m.receivedTodayVendors ?? 0} Vendors`);
    setK('kpiReceivedAmount', `${m.receivedTodayOrders ?? 0} orders • ₹${Number(m.receivedTodayAmount || 0).toFixed(2)}`);
    setK('kpiYesTotal', m.totalYesVendors ?? 0);
    setK('kpiYesOrders', `${m.totalYesOrders ?? 0} orders`);
    setK('kpiNoTotal', m.totalNoVendors ?? 0);
    setK('kpiNoOrders', `${m.totalNoOrders ?? 0} orders`);
    setK('kpiNoReplyTotal', m.totalNoReplyVendors ?? 0);
    setK('kpiNoReplyOrders', `${m.totalNoReplyOrders ?? 0} orders`);
    setK('kpiPendingTotal', m.totalPendingVendors ?? 0);
    setK('kpiPendingOrders', `${m.totalPendingOrders ?? 0} orders`);
  }

  function statusBadge(st) {
    const s = String(st || 'PENDING').toUpperCase();
    if (s === 'YES') return '<span class="badge badge-yes">YES</span>';
    if (s === 'NO') return '<span class="badge badge-no">NO</span>';
    if (s === 'PARTIAL_ISSUE') return '<span class="badge badge-partial">PARTIAL ISSUE</span>';
    if (s === 'NO_REPLY') return '<span class="badge badge-noreply">NO REPLY</span>';
    return '<span class="badge badge-pending">PENDING</span>';
  }

  function renderVendorTable(serverPaginated = false) {
    const tbody = document.getElementById('vendorTableBody');
    if (!tbody) return;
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

    const pagInfo = document.getElementById('paginationInfo');
    if (pagInfo) {
      pagInfo.textContent = total === 0
        ? 'Showing 0 batches'
        : `Showing ${(state.page - 1) * state.pageSize + 1}–${Math.min(state.page * state.pageSize, total)} of ${total} batches`;
    }
    const pageInd = document.getElementById('pageIndicator');
    if (pageInd) pageInd.textContent = `Page ${state.page} of ${totalPages}`;
    const prevBtn = document.getElementById('prevPageBtn');
    if (prevBtn) prevBtn.disabled = state.page <= 1;
    const nextBtn = document.getElementById('nextPageBtn');
    if (nextBtn) nextBtn.disabled = state.page >= totalPages;

    if (pageRows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="10" class="empty-cell">No vendor batches match the current filter.</td></tr>';
      return;
    }

    tbody.innerHTML = pageRows.map(v => {
      const canTrigger = v.group_id && (v.status === 'PENDING' || v.status === 'NO' || v.status === 'PARTIAL_ISSUE');
      const notes = [v.followup1_text, v.followup2_text].filter(Boolean).join(' | ') || '-';
      const quotedHtml = v.quoted_status_note ? `<blockquote class="quote-box">${esc(v.quoted_status_note)}</blockquote>` : '';
      const waDeliv = String(v.wa_delivery_status || 'PENDING').toUpperCase();
      const waClass = waDeliv === 'READ' ? 'wa-read'
        : waDeliv === 'DELIVERED' ? 'wa-delivered'
        : waDeliv === 'SENT' ? 'wa-sent'
        : waDeliv === 'FAILED' ? 'wa-failed'
        : 'wa-pending';
      const locLine = [v.city, v.state].filter(Boolean).join(', ') || '-';
      const d0 = String(v.dispatch_call_status || 'PENDING').toUpperCase();
      const escCall = String(v.escalation_call_status || 'NONE').toUpperCase();
      const callLine = `<div class="muted" style="font-size:11px;">D0 Call: <strong>${esc(d0)}</strong>${escCall !== 'NONE' ? ' • Esc: <strong>' + esc(escCall) + '</strong>' : ''}</div>`;
      const actionBtn = canTrigger
        ? `<button class="btn btn-primary btn-sm trigger-one-btn" data-gid="${esc(v.group_id)}" data-name="${esc(v.enterprise_name)}">Send Follow-Up</button>`
        : `<button class="btn btn-ghost btn-sm inspect-one-btn" data-gid="${esc(v.group_id)}">Inspect</button>`;
      return `<tr class="clickable-row" data-gid="${esc(v.group_id || '')}">
        <td>${esc(v.billing_date || '-')}</td>
        <td><strong>${esc(v.enterprise_name || '-')}</strong><div class="muted">${esc(v.rmf_code || '')}</div></td>
        <td>${esc(locLine)}</td>
        <td>${esc(v.whatsapp_no ? '+' + v.whatsapp_no : 'Missing')}</td>
        <td><div>${esc(v.dispatch_nos || '-')}</div><div class="muted">${esc(v.invoice_nos || '')}</div></td>
        <td>${esc(v.item_count || 1)} orders<div class="muted">₹${Number(v.total_amount || 0).toFixed(2)}</div></td>
        <td><div>${esc(v.followup_stage || 'UPLOADED')}</div><span class="wa-badge ${waClass}" title="${esc(v.wa_delivery_error || '')}">${esc(waDeliv)}</span>${callLine}</td>
        <td class="muted">${esc(notes)}${quotedHtml}</td>
        <td>${statusBadge(v.status)}</td>
        <td>${actionBtn}</td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('.trigger-one-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        triggerSingleFollowUp(btn.dataset.gid, btn.dataset.name, btn);
      });
    });
    tbody.querySelectorAll('.inspect-one-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        if (btn.dataset.gid) openVendorDrawer(btn.dataset.gid);
      });
    });
    tbody.querySelectorAll('tr.clickable-row').forEach(tr => {
      tr.addEventListener('click', () => {
        if (tr.dataset.gid) openVendorDrawer(tr.dataset.gid);
      });
    });
  }

  async function triggerSingleFollowUp(groupId, name, btn) {
    if (!confirm(`Send WhatsApp follow-up message now to "${name}"?`)) return;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      const custTpl = (document.getElementById('custTemplate')?.value || '').trim();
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

  async function pollBackgroundJob(jobId, onProgress) {
    for (let i = 0; i < 180; i++) {
      await new Promise(r => setTimeout(r, 1000));
      const res = await fetch(`${state.config.gatewayUrl}/api/system/jobs/${encodeURIComponent(jobId)}`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (!res.ok) throw new Error(`Job poll HTTP ${res.status}`);
      const data = await res.json();
      const job = data.job;
      if (!job) throw new Error('Missing job status');
      if (onProgress) onProgress(job);
      if (job.status === 'completed') return job.result;
      if (job.status === 'failed') throw new Error(job.error || 'Background job failed');
    }
    throw new Error('Background job timed out after 3 minutes');
  }

  async function isGatewayDbReady() {
    if (state.config.mode !== 'gateway_proxy') return false;
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/health`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (!res.ok) return false;
      const h = await res.json();
      return Boolean(h?.database?.connected);
    } catch {
      return false;
    }
  }

  document.getElementById('runDueBatchBtn')?.addEventListener('click', async () => {
    if (!confirm('Trigger follow-up dispatch for all currently due Day +3 / Day +5 vendors?')) return;
    const btn = document.getElementById('runDueBatchBtn');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Running...';
    try {
      const custTpl = (document.getElementById('custTemplate')?.value || '').trim();
      const dbReady = await isGatewayDbReady();
      if (dbReady) {
        const res = await fetch(`${state.config.gatewayUrl}/api/system/dispatch/run`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: gatewayHeaders(true),
          body: JSON.stringify({
            tenant_slug: state.config.tenantSlug,
            async: true,
            auto_drain: true,
            batch_limit: 100,
            ...(custTpl ? { custom_template: custTpl } : {})
          })
        });
        const data = await res.json();
        if (res.ok && data.jobId) {
          const result = await pollBackgroundJob(data.jobId, job => {
            const p = job.progress || {};
            btn.textContent = `Sending ${p.processedCount || 0}/${p.claimedTotal || '?'}...`;
          });
          showToast(`Concurrent dispatch complete: sent=${result?.sentCount ?? 0}, failed=${result?.failedCount ?? 0}`, 'ok');
          await refreshLiveDashboard();
          return;
        }
      }

      const resp = await postEndpoint('followup', {
        tenant_slug: state.config.tenantSlug,
        batch_limit: 100,
        ...(custTpl ? { custom_template: custTpl } : {})
      });
      if (resp.ok) {
        showToast(`CB-02 batch done: sent=${resp.data?.sentCount ?? 0}, failed=${resp.data?.failedCount ?? 0}`, 'ok');
        await refreshLiveDashboard();
      } else {
        showToast(`CB-02 aborted (HTTP ${resp.status}): ${resp.data?.reason || resp.text}`, 'err');
      }
    } catch (err) {
      showToast(`Follow-up batch failed: ${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // ---------- Excel (.xlsx) & CSV Export (Multi-Filtered) ----------
  function csvEscape(v) {
    let s = String(v === null || v === undefined ? '' : v);
    if (/^[=+\-@\t\r]/.test(s) && typeof v !== 'number') {
      s = `'${s}`;
    }
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function fetchFilteredExportData() {
    const tenantSlug = (document.getElementById('repTenantSlug')?.value || state.config.tenantSlug || 'default-client').trim();
    const dbReady = await isGatewayDbReady();
    if (dbReady) {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/report/export-job`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: tenantSlug,
          days_back: state.daysBack,
          ...activeReportFilters(),
          export_limit: 50000
        })
      });
      if (res.ok) {
        const jobData = await res.json();
        if (jobData.jobId) {
          const result = await pollBackgroundJob(jobData.jobId);
          const summaryVendors = Array.isArray(result?.summaryVendors) ? result.summaryVendors : [];
          const excelRows = Array.isArray(result?.excelRows) ? result.excelRows : [];
          const tickets = Array.isArray(result?.tickets) ? result.tickets : [];
          const zeroOrders = Array.isArray(result?.zeroOrders) ? result.zeroOrders : [];
          const callLogs = Array.isArray(result?.callLogs) ? result.callLogs : [];
          const conversationLogs = Array.isArray(result?.conversationLogs) ? result.conversationLogs : [];
          state.excelRows = excelRows;
          return { summaryVendors, excelRows, tickets, zeroOrders, callLogs, conversationLogs };
        }
      }
    }

    const resp = await postEndpoint('report', {
      tenant_slug: tenantSlug,
      dry_run: true,
      days_back: state.daysBack,
      ...activeReportFilters(),
      include_excel_rows: true,
      export_limit: 25000
    });
    if (!resp.ok || !resp.data) {
      throw new Error(`Report API HTTP ${resp.status}`);
    }
    const summaryVendors = Array.isArray(resp.data.summaryVendors) && resp.data.summaryVendors.length
      ? resp.data.summaryVendors
      : (Array.isArray(resp.data.vendors) ? resp.data.vendors : []);
    const excelRows = Array.isArray(resp.data.excelRows) ? resp.data.excelRows : [];
    state.excelRows = excelRows;
    return { summaryVendors, excelRows, tickets: [], zeroOrders: [], callLogs: [], conversationLogs: [] };
  }

  let latestAnalyticsData = null;
  let activeAnaSubTab = document.querySelector('.ana-sub-btn.active')?.dataset.ana || 'courier';

  function renderAnalyticsSubTable() {
    const thead = document.getElementById('anaTableHead');
    const tbody = document.getElementById('anaTableBody');
    if (!thead || !tbody) return;
    if (!latestAnalyticsData) {
      tbody.innerHTML = '<tr><td class="empty-cell">No analytics loaded yet.</td></tr>';
      return;
    }

    if (activeAnaSubTab === 'courier') {
      const rows = Array.isArray(latestAnalyticsData.courierScorecard) ? latestAnalyticsData.courierScorecard : [];
      thead.innerHTML = '<tr><th>Courier</th><th>Batches</th><th>Orders</th><th>Confirmed (YES)</th><th>Day +5 Delayed</th><th>No Reply</th><th>Issues</th><th>Avg Confirm Days</th><th>Order Value</th></tr>';
      tbody.innerHTML = rows.length ? rows.map(r => {
        const pct = r.total_batches ? Math.round((Number(r.yes_count || 0) / Number(r.total_batches)) * 100) : 0;
        return `<tr><td><strong>${esc(r.courier_name)}</strong></td><td class="tabular">${esc(r.total_batches)}</td><td class="tabular">${esc(r.total_orders)}</td><td class="tabular">${esc(r.yes_count)} (${pct}%)</td><td class="tabular">${esc(r.delayed_day5_count)}</td><td class="tabular">${esc(r.no_reply_count)}</td><td class="tabular">${esc(r.issue_count)}</td><td class="tabular">${esc(r.avg_confirm_days ?? '-')}</td><td class="tabular">Rs.${Number(r.total_value || 0).toLocaleString('en-IN')}</td></tr>`;
      }).join('') : '<tr><td colspan="9" class="empty-cell">No courier batches in selected filters.</td></tr>';
    } else if (activeAnaSubTab === 'state') {
      const rows = Array.isArray(latestAnalyticsData.stateScorecard) ? latestAnalyticsData.stateScorecard : [];
      thead.innerHTML = '<tr><th>State</th><th>Batches</th><th>YES</th><th>NO</th><th>No Reply</th><th>Partial Issue</th><th>Total Value</th><th>Value At Risk</th></tr>';
      tbody.innerHTML = rows.length ? rows.map(r => `<tr><td><strong>${esc(r.state_name)}</strong></td><td class="tabular">${esc(r.total_batches)}</td><td class="tabular">${esc(r.yes_count)}</td><td class="tabular">${esc(r.no_count)}</td><td class="tabular">${esc(r.no_reply_count)}</td><td class="tabular">${esc(r.partial_count)}</td><td class="tabular">Rs.${Number(r.total_value || 0).toLocaleString('en-IN')}</td><td class="tabular">Rs.${Number(r.value_at_risk || 0).toLocaleString('en-IN')}</td></tr>`).join('')
        : '<tr><td colspan="8" class="empty-cell">No state records in selected filters.</td></tr>';
    } else if (activeAnaSubTab === 'care') {
      const rows = Array.isArray(latestAnalyticsData.careSla) ? latestAnalyticsData.careSla : [];
      thead.innerHTML = '<tr><th>Department</th><th>Total Tickets</th><th>Open</th><th>Resolved</th><th>SLA Breached</th><th>Avg FRT (min)</th><th>Avg MTTR (h)</th><th>CSAT</th><th>Reopened</th></tr>';
      tbody.innerHTML = rows.length ? rows.map(r => `<tr><td><strong>${esc(r.department)}</strong></td><td class="tabular">${esc(r.total_tickets)}</td><td class="tabular">${esc(r.open_tickets)}</td><td class="tabular">${esc(r.resolved_tickets)}</td><td class="tabular">${esc(r.sla_breached_count)}</td><td class="tabular">${esc(r.avg_frt_min ?? '-')}</td><td class="tabular">${esc(r.avg_mttr_hours ?? '-')}</td><td class="tabular">${r.csat_avg != null ? `${esc(r.csat_avg)}/5 (${esc(r.csat_count)})` : '-'}</td><td class="tabular">${esc(r.reopened_total ?? 0)}</td></tr>`).join('')
        : '<tr><td colspan="9" class="empty-cell">No Customer Care tickets recorded yet.</td></tr>';
    } else if (activeAnaSubTab === 'faq') {
      const rows = Array.isArray(latestAnalyticsData.botAnalytics?.topFaqs) ? latestAnalyticsData.botAnalytics.topFaqs : [];
      thead.innerHTML = '<tr><th>Category</th><th>Lang</th><th>FAQ Question</th><th>Hits</th><th>Updated</th></tr>';
      tbody.innerHTML = rows.length ? rows.map(r => `<tr><td><span class="badge badge-yes">${esc(r.category)}</span></td><td>${esc(r.language_code)}</td><td>${esc(r.question)}</td><td class="tabular"><strong>${esc(r.hit_count)}</strong></td><td class="muted">${esc(String(r.updated_at || '').slice(0, 10))}</td></tr>`).join('')
        : '<tr><td colspan="5" class="empty-cell">No FAQ entries configured yet.</td></tr>';
    } else if (activeAnaSubTab === 'unmatched') {
      const rows = Array.isArray(latestAnalyticsData.botAnalytics?.unmatchedQueries) ? latestAnalyticsData.botAnalytics.unmatchedQueries : [];
      thead.innerHTML = '<tr><th>Phone</th><th>Bot Intent</th><th>Resolved By</th><th>Vendor Question / Message</th><th>Time</th></tr>';
      tbody.innerHTML = rows.length ? rows.map(r => `<tr><td>+${esc(r.whatsapp_no || '-')}</td><td>${esc(r.bot_intent || r.parsed_intent || '-')}</td><td>${esc(r.resolved_by || '-')}</td><td>${esc(String(r.message_body || '').slice(0, 140))}</td><td class="muted">${esc(String(r.created_at || '').replace('T', ' ').slice(0, 16))}</td></tr>`).join('')
        : '<tr><td colspan="5" class="empty-cell">No unmatched queries recorded!</td></tr>';
    } else if (activeAnaSubTab === 'calling') {
      const rows = Array.isArray(latestAnalyticsData.callingSummary) ? latestAnalyticsData.callingSummary : [];
      thead.innerHTML = '<tr><th>Trigger Reason</th><th>Language</th><th>Total Calls</th><th>Completed</th><th>No Answer</th><th>Failed</th><th>Avg Duration (s)</th></tr>';
      tbody.innerHTML = rows.length ? rows.map(r => `<tr><td><strong>${esc(r.trigger_reason)}</strong></td><td>${esc(r.language_label || '-')}</td><td class="tabular">${esc(r.total_calls)}</td><td class="tabular">${esc(r.completed_calls)}</td><td class="tabular">${esc(r.no_answer_calls)}</td><td class="tabular">${esc(r.failed_calls)}</td><td class="tabular">${esc(r.avg_duration_sec ?? '-')}</td></tr>`).join('')
        : '<tr><td colspan="7" class="empty-cell">No voice calls logged yet.</td></tr>';
    }
  }

  async function fetchIndustryReportAnalytics() {
    if (!document.getElementById('anaTableBody')) return null;
    try {
      const tenantSlug = (document.getElementById('repTenantSlug')?.value || state.config.tenantSlug || 'default-client').trim();
      const filters = activeReportFilters();
      const qs = new URLSearchParams({
        tenant_slug: tenantSlug,
        days_back: String(state.daysBack || 60),
        status: filters.status_filter,
        state: filters.state_filter,
        city: filters.city_filter,
        courier: filters.courier_filter,
        stage: filters.stage_filter,
        wa_status: filters.wa_status_filter,
        dispatch_call: filters.dispatch_call_filter,
        escalation_call: filters.escalation_call_filter,
        ...(filters.date_from ? { date_from: filters.date_from } : {}),
        ...(filters.date_to ? { date_to: filters.date_to } : {}),
        search: filters.search || ''
      });
      const res = await fetch(`${state.config.gatewayUrl}/api/system/reports/analytics?${qs.toString()}`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (!res.ok) return null;
      const data = await res.json();
      latestAnalyticsData = data;
      const ex = data.executive || {};
      const bot = data.botAnalytics || {};
      const careRows = Array.isArray(data.careSla) ? data.careSla : [];

      const totalB = Number(ex.total_batches || 0);
      const yesC = Number(ex.yes_count || 0);
      const confPct = totalB ? `${Math.round((yesC / totalB) * 100)}%` : '0%';
      const botIn = Number(bot.total_inbound || 0);
      const botRes = Number(bot.resolved_by_bot || 0);
      const botPct = botIn ? `${Math.min(100, Math.round((botRes / botIn) * 100))}%` : '0%';
      const frts = careRows.map(r => Number(r.avg_frt_min)).filter(n => Number.isFinite(n) && n > 0);
      const avgFrt = frts.length ? `${Math.round(frts.reduce((a, b) => a + b, 0) / frts.length)}m` : '-';
      const csats = careRows.map(r => Number(r.csat_avg)).filter(n => Number.isFinite(n) && n > 0);
      const avgCsat = csats.length ? `${(csats.reduce((a, b) => a + b, 0) / csats.length).toFixed(1)}/5` : '-';

      const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
      setTxt('anaTotalBatches', String(totalB));
      setTxt('anaConfirmRate', confPct);
      setTxt('anaValueAtRisk', `Rs.${Number(ex.value_at_risk || 0).toLocaleString('en-IN')}`);
      setTxt('anaBotDeflectRate', `${botPct} (${botRes})`);
      setTxt('anaCareAvgFrt', avgFrt);
      setTxt('anaCareCsat', avgCsat);
      renderAnalyticsSubTable();
      return data;
    } catch {
      return null;
    }
  }

  document.querySelectorAll('.ana-sub-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      activeAnaSubTab = btn.dataset.ana || 'courier';
      document.querySelectorAll('.ana-sub-btn').forEach(b => {
        const match = b === btn;
        b.classList.toggle('active', match);
        b.classList.toggle('btn-primary', match);
        b.classList.toggle('btn-ghost', !match);
      });
      renderAnalyticsSubTable();
    });
  });
  document.getElementById('repRefreshAnalyticsBtn')?.addEventListener('click', fetchIndustryReportAnalytics);

  async function downloadExcelWorkbook() {
    showToast('Generating multi-sheet Industry MIS (.xlsx) workbook...', 'info');
    try {
      const [{ summaryVendors, excelRows, tickets, zeroOrders, callLogs, conversationLogs }, analytics] = await Promise.all([
        fetchFilteredExportData(),
        fetchIndustryReportAnalytics()
      ]);
      if (!summaryVendors.length && !excelRows.length && !tickets.length && !conversationLogs.length) {
        showToast('No records match your current filters.', 'err');
        return;
      }

      const sheets = [];
      if (analytics && analytics.executive) {
        const ex = analytics.executive;
        const bot = analytics.botAnalytics || {};
        const totalB = Number(ex.total_batches || 0);
        const execHeaders = ['MIS Metric', 'Value', 'Category'];
        const execRows = [
          ['Total Dispatch Batches', Number(ex.total_batches || 0), 'Dispatch Funnel'],
          ['Total Order Line Items', Number(ex.total_orders || 0), 'Dispatch Funnel'],
          ['Total Dispatch Value (INR)', Number(ex.total_value || 0), 'Financial'],
          ['Value At Risk (NO / NO_REPLY / PARTIAL)', Number(ex.value_at_risk || 0), 'Financial'],
          ['Confirmed YES Count', Number(ex.yes_count || 0), 'Confirmation'],
          ['Confirmation Rate (%)', totalB ? Math.round((Number(ex.yes_count || 0) / totalB) * 100) : 0, 'Confirmation'],
          ['NO (Not Arrived) Count', Number(ex.no_count || 0), 'Exceptions'],
          ['NO_REPLY Escalated Count', Number(ex.no_reply_count || 0), 'Exceptions'],
          ['Partial / Damaged Issue Count', Number(ex.partial_count || 0), 'Exceptions'],
          ['Average Days To Confirm (billing -> reply)', Number(ex.avg_confirm_days || 0), 'SLA'],
          ['Bot Inbound Messages', Number(bot.total_inbound || 0), 'WhatsApp Chatbot'],
          ['Self-Served by Bot / FAQ', Number(bot.resolved_by_bot || 0), 'WhatsApp Chatbot'],
          ['FAQ Knowledge Base Hits', Number(bot.faq_hits || 0), 'WhatsApp Chatbot'],
          ['Escalated to Customer Care', Number(bot.escalated_to_care || 0), 'WhatsApp Chatbot'],
          ['WA Messages Delivered / Read', `${Number(bot.wa_delivered || 0)} / ${Number(bot.wa_read || 0)}`, 'Meta Delivery'],
          ['WA Messages Failed', Number(bot.wa_failed || 0), 'Meta Delivery']
        ];
        sheets.push({ name: 'Executive Summary', headers: execHeaders, rows: execRows });
      }

      const summaryHeaders = [
        'Billing Date', 'RMF Code', 'Franchisee / Vendor', 'State', 'Location / City',
        'Distributor', 'WhatsApp No', 'Dispatch Docs', 'Invoices', 'Courier',
        'Orders', 'Total Amount', 'Stage', 'WA Delivery', 'Day 0 Call', 'Escalation Call', 'Live Status', 'Quoted Reply', 'Follow-Up 1', 'Follow-Up 2'
      ];
      const summaryRows = summaryVendors.map(v => [
        v.billing_date || '',
        v.rmf_code || '',
        v.enterprise_name || '',
        v.state || '',
        v.city || '',
        v.distributor_name || '',
        v.whatsapp_no || '',
        v.dispatch_nos || '',
        v.invoice_nos || '',
        v.courier_names || '',
        Number(v.item_count || 0),
        Number(v.total_amount || 0),
        v.followup_stage || 'UPLOADED',
        v.wa_delivery_status || 'PENDING',
        v.dispatch_call_status || 'PENDING',
        v.escalation_call_status || 'NONE',
        v.status || 'PENDING',
        v.quoted_status_note || '',
        v.followup1_text || '',
        v.followup2_text || ''
      ]);

      if (summaryRows.length > 0) {
        sheets.push({ name: 'Vendor Summary', headers: summaryHeaders, rows: summaryRows });
      }

      if (excelRows.length > 0) {
        const detailCols = Array.from(new Set(excelRows.flatMap(r => Object.keys(r || {}))));
        const detailRows = excelRows.map(r => detailCols.map(c => r[c] ?? ''));
        sheets.push({ name: 'Detailed Dispatch Items', headers: detailCols, rows: detailRows });
      }

      if (analytics && Array.isArray(analytics.courierScorecard) && analytics.courierScorecard.length > 0) {
        sheets.push({
          name: 'Courier Scorecard',
          headers: ['Courier', 'Batches', 'Orders', 'YES', 'Day+5 Delayed', 'No Reply', 'Issues', 'Avg Confirm Days', 'Order Value'],
          rows: analytics.courierScorecard.map(c => [
            c.courier_name || '', Number(c.total_batches || 0), Number(c.total_orders || 0),
            Number(c.yes_count || 0), Number(c.delayed_day5_count || 0), Number(c.no_reply_count || 0),
            Number(c.issue_count || 0), Number(c.avg_confirm_days || 0), Number(c.total_value || 0)
          ])
        });
      }

      if (tickets && tickets.length > 0) {
        const tHeaders = [
          'Ticket #', 'RMF Code', 'Franchisee', 'State', 'City', 'WhatsApp',
          'Channel', 'Category', 'Department', 'Priority', 'Status', 'Assigned Agent', 'Resolution',
          'SLA Breached', 'AI Summary', 'Original Message'
        ];
        const tRows = tickets.map(t => [
          t.ticket_number || '', t.rmf_code || '', t.enterprise_name || '', t.state || '', t.city || '', t.whatsapp_no || '',
          t.source_channel || '', t.issue_category || '', t.department || '', t.priority || '', t.status || '',
          t.assigned_agent || '', t.resolution_code || '', t.sla_breached ? 'YES' : 'NO', t.ai_summary || '', t.original_message || ''
        ]);
        sheets.push({ name: 'Customer Care Tickets', headers: tHeaders, rows: tRows });
      }

      if (analytics && Array.isArray(analytics.careSla) && analytics.careSla.length > 0) {
        sheets.push({
          name: 'Care SLA & CSAT',
          headers: ['Department', 'Total Tickets', 'Open', 'Resolved', 'SLA Breached', 'Avg FRT (min)', 'Avg MTTR (hrs)', 'CSAT Avg', 'CSAT Responses', 'Reopened'],
          rows: analytics.careSla.map(c => [
            c.department || '', Number(c.total_tickets || 0), Number(c.open_tickets || 0),
            Number(c.resolved_tickets || 0), Number(c.sla_breached_count || 0), Number(c.avg_frt_min || 0),
            Number(c.avg_mttr_hours || 0), Number(c.csat_avg || 0), Number(c.csat_count || 0), Number(c.reopened_total || 0)
          ])
        });
      }

      if (conversationLogs && conversationLogs.length > 0) {
        sheets.push({
          name: 'Conversation Transcripts',
          headers: ['Timestamp', 'Direction', 'WhatsApp', 'RMF Code', 'Vendor', 'State', 'City', 'Dispatch Docs', 'Stage', 'Intent', 'Resolved By', 'Delivery', 'Message'],
          rows: conversationLogs.map(m => [
            m.created_at || '', m.direction || '', m.whatsapp_no || '', m.rmf_code || '',
            m.enterprise_name || '', m.state || '', m.city || '', m.dispatch_nos || '',
            m.stage || '', m.bot_intent || m.parsed_intent || '', m.resolved_by || '',
            m.delivery_status || '', m.message_body || ''
          ])
        });
      }

      if (analytics && analytics.botAnalytics && (analytics.botAnalytics.topFaqs?.length || analytics.botAnalytics.unmatchedQueries?.length)) {
        const botRows = [
          ...(analytics.botAnalytics.topFaqs || []).map(f => ['FAQ_PERFORMANCE', f.category || '', f.language_code || '', f.question || '', Number(f.hit_count || 0)]),
          ...(analytics.botAnalytics.unmatchedQueries || []).map(u => ['UNMATCHED_QUERY', u.bot_intent || u.parsed_intent || '', u.whatsapp_no || '', u.message_body || '', 0])
        ];
        sheets.push({
          name: 'FAQ & Bot Analytics',
          headers: ['Type', 'Category / Intent', 'Lang / Phone', 'Question / Vendor Message', 'Hits'],
          rows: botRows
        });
      }

      if (zeroOrders && zeroOrders.length > 0) {
        const zHeaders = ['RMF Code', 'Franchisee', 'State', 'City', 'Distributor', 'WhatsApp', 'Last Order Date', 'Days Inactive', 'Historical Batches', 'Historical Value'];
        const zRows = zeroOrders.map(z => [
          z.rmf_code || '', z.enterprise_name || '', z.state || '', z.city || '', z.distributor_name || '',
          z.whatsapp_no || '', z.last_order_date || 'Never', Number(z.days_since_last_order || 0),
          Number(z.historical_batches || 0), Number(z.historical_value || 0)
        ]);
        sheets.push({ name: '15-Day Zero Orders', headers: zHeaders, rows: zRows });
      }

      if (callLogs && callLogs.length > 0) {
        const cHeaders = [
          'Call ID', 'Run Name', 'RMF Code', 'Franchisee', 'WhatsApp', 'State', 'City',
          'Trigger Reason', 'Voice Language', 'Provider', 'Call Status', 'Disposition',
          'Duration (s)', 'Department Routed', 'AI Summary', 'Transcript', 'Recording URL'
        ];
        const cRows = callLogs.map(c => [
          c.id || '', c.workflow_run_name || (c.workflow_run_id ? String(c.workflow_run_id) : ''),
          c.rmf_code || '', c.enterprise_name || '', c.whatsapp_no || '', c.state || '', c.city || '',
          c.trigger_reason || '', c.language_label || c.language_code || '', c.provider || '',
          c.call_status || '', c.call_disposition || '', Number(c.duration_sec || 0),
          c.department_routed || '', c.ai_summary || '', c.transcript_text || '', c.recording_url || ''
        ]);
        sheets.push({ name: 'Calling Agent Report', headers: cHeaders, rows: cRows });
      }

      const blob = window.CBXlsxExport.buildXlsxBlob(sheets);
      const stamp = new Date().toISOString().slice(0, 10);
      triggerBlobDownload(blob, `cb-mis-report-${stamp}.xlsx`);
      showToast(`Downloaded MIS Excel (.xlsx) with ${sheets.length} sheet(s): ${summaryRows.length} vendors, ${excelRows.length} items!`, 'ok');
    } catch (err) {
      showToast(`Excel export error: ${err.message}`, 'err');
    }
  }

  async function downloadExcelCsv() {
    showToast('Preparing filtered CSV export...', 'info');
    try {
      const { excelRows, summaryVendors } = await fetchFilteredExportData();
      const rows = excelRows.length ? excelRows : summaryVendors;
      if (!rows.length) {
        showToast('No rows match the selected filters.', 'err');
        return;
      }
      const cols = Array.from(new Set(rows.flatMap(r => Object.keys(r || {}))));
      const lines = [cols.map(csvEscape).join(',')];
      for (const r of rows) {
        lines.push(cols.map(c => csvEscape(r[c])).join(','));
      }
      const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
      triggerBlobDownload(blob, `cb-dispatch-report-${new Date().toISOString().slice(0, 10)}.csv`);
      showToast(`Downloaded ${rows.length} filtered rows to CSV!`, 'ok');
    } catch (err) {
      showToast(`CSV export error: ${err.message}`, 'err');
    }
  }

  document.getElementById('exportXlsxTopBtn')?.addEventListener('click', () => {
    if (document.getElementById('payLedgerTableBody') && typeof exportPaymentMisXlsx === 'function') {
      exportPaymentMisXlsx();
      return;
    }
    downloadExcelWorkbook();
  });
  document.getElementById('repDownloadXlsxBtn')?.addEventListener('click', downloadExcelWorkbook);
  document.getElementById('exportCsvTopBtn')?.addEventListener('click', downloadExcelCsv);
  document.getElementById('repDownloadCsvBtn')?.addEventListener('click', downloadExcelCsv);

  // ---------- Upload Excel (CB-01) ----------
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('excelFileInput');

  function setSelectedFile(f) {
    state.selectedFile = f;
    const dt = document.getElementById('dropzoneTitle');
    const dh = document.getElementById('dropzoneHint');
    if (dt) dt.textContent = f ? f.name : 'Drop Excel file here or click to browse';
    if (dh) dh.textContent = f ? `${(f.size / 1024).toFixed(1)} KB ready to upload` : 'Expected field: file • Max 25 MB';
  }

  fileInput?.addEventListener('change', () => setSelectedFile(fileInput.files[0] || null));
  dropzone?.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone?.addEventListener('drop', e => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files?.[0]) setSelectedFile(e.dataTransfer.files[0]);
  });

  document.getElementById('uploadSubmitBtn')?.addEventListener('click', async () => {
    if (!state.selectedFile) {
      showToast('Please choose an Excel/CSV file first.', 'err');
      return;
    }
    const fd = new FormData();
    fd.append('tenant_slug', document.getElementById('uploadTenantInput')?.value.trim() || state.config.tenantSlug);
    if (document.getElementById('uploadAutoDispatchCall')?.checked) {
      fd.append('auto_call_on_dispatch', 'true');
    }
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
    const prev = document.getElementById('repDigestPreview');
    const stat = document.getElementById('repChannelStatus');
    if (prev) prev.textContent = d.digestText || 'No report text.';
    if (stat) {
      stat.textContent = d.dryRun
        ? 'Preview mode (no messages sent).'
        : `WhatsApp sent: ${d.sendWhatsappDigest ? 'Yes (' + d.supportChatId + ')' : 'Skipped'} • Email sent: ${d.sendEmailDigest ? 'Yes (' + d.reportEmailTo + ')' : 'Skipped'}`;
    }
  }

  async function runReportAction(dryRun) {
    const payload = {
      tenant_slug: document.getElementById('repTenantSlug')?.value.trim() || state.config.tenantSlug,
      dry_run: dryRun,
      send_whatsapp: !dryRun && Boolean(document.getElementById('repSendWhatsapp')?.checked),
      send_email: !dryRun && Boolean(document.getElementById('repSendEmail')?.checked),
      days_back: Number(document.getElementById('repDaysBack')?.value || 60),
      ...activeReportFilters(),
      include_excel_rows: false
    };
    const waOv = document.getElementById('repWaOverride')?.value.trim();
    const emTo = document.getElementById('repEmailTo')?.value.trim();
    const emSub = document.getElementById('repEmailSubject')?.value.trim();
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

  document.getElementById('repPreviewBtn')?.addEventListener('click', () => runReportAction(true));
  document.getElementById('repSendNowBtn')?.addEventListener('click', () => runReportAction(false));

  // ---------- Customizations & Template Preview ----------
  function renderTemplatePreview() {
    const prevEl = document.getElementById('custTemplatePreview');
    const taEl = document.getElementById('custTemplate');
    if (!prevEl || !taEl) return;
    const raw = taEl.value.trim() || DEFAULT_TEMPLATE;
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
    prevEl.textContent = rendered;
  }

  document.getElementById('custTemplate')?.addEventListener('input', renderTemplatePreview);
  document.querySelectorAll('#templateTokens .token-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const ta = document.getElementById('custTemplate');
      if (!ta) return;
      const start = ta.selectionStart || ta.value.length;
      const tok = chip.dataset.token;
      ta.value = ta.value.slice(0, start) + tok + ta.value.slice(start);
      ta.focus();
      renderTemplatePreview();
    });
  });

  document.getElementById('resetTemplateBtn')?.addEventListener('click', () => {
    const ta = document.getElementById('custTemplate');
    if (ta) ta.value = DEFAULT_TEMPLATE;
    renderTemplatePreview();
  });

  function applySettingsToUi(s) {
    if (!s) return;
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined && v !== null) el.value = v; };
    const setChk = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.checked = Boolean(v); };

    if (s.support_whatsapp_no) setVal('custSupportWa', s.support_whatsapp_no);
    if (s.report_email_to) {
      setVal('custReportEmail', s.report_email_to);
      setVal('repEmailTo', s.report_email_to);
    }
    setChk('custExcludeByHand', s.exclude_by_hand);
    if (s.send_report_whatsapp !== undefined) {
      setChk('custDefaultWa', s.send_report_whatsapp);
      setChk('repSendWhatsapp', s.send_report_whatsapp);
    }
    if (s.send_report_email !== undefined) {
      setChk('custDefaultEmail', s.send_report_email);
      setChk('repSendEmail', s.send_report_email);
    }
    if (s.custom_followup_template) setVal('custTemplate', s.custom_followup_template);
    setVal('custDay3Days', s.day3_wait_days);
    setVal('custDay5Days', s.day5_wait_days);
    setVal('custEscCallDays', s.escalation_call_days);
    setVal('custCallStartHour', s.call_start_hour);
    setVal('custCallEndHour', s.call_end_hour);
    setVal('custMaxCallRetries', s.max_call_retries);
    setVal('custZeroOrderDays', s.zero_order_days);
    setChk('custAutoCallDispatch', s.auto_call_on_dispatch);
    setChk('custAutoCallNoReply', s.auto_call_no_reply);
    if (s.department_contacts_json && typeof s.department_contacts_json === 'object') {
      const dc = s.department_contacts_json;
      setVal('custDeptLogistics', dc.LOGISTICS || '');
      setVal('custDeptWarehouse', dc.WAREHOUSE || '');
      setVal('custDeptSupport', dc.SUPPORT || '');
      setVal('custDeptAccounts', dc.ACCOUNTS || dc.SUPERVISOR || '');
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

  document.getElementById('loadSettingsBtn')?.addEventListener('click', loadClientSettings);

  document.getElementById('saveSettingsBtn')?.addEventListener('click', async () => {
    const getVal = (id, def = '') => (document.getElementById(id)?.value ?? def);
    const getChk = (id, def = false) => { const el = document.getElementById(id); return el ? Boolean(el.checked) : def; };
    const deptContacts = document.getElementById('custDeptLogistics') ? {
      LOGISTICS: getVal('custDeptLogistics').trim(),
      WAREHOUSE: getVal('custDeptWarehouse').trim(),
      SUPPORT: getVal('custDeptSupport').trim(),
      ACCOUNTS: getVal('custDeptAccounts').trim(),
      SUPERVISOR: getVal('custDeptAccounts').trim()
    } : undefined;
    const payload = {
      action: 'save',
      tenant_slug: state.config.tenantSlug,
      ...(document.getElementById('custSupportWa') ? { support_whatsapp_no: getVal('custSupportWa').trim() } : {}),
      ...(document.getElementById('custReportEmail') ? { report_email_to: getVal('custReportEmail').trim() } : {}),
      exclude_by_hand: getChk('custExcludeByHand', true),
      ...(document.getElementById('custDefaultWa') ? { send_report_whatsapp: getChk('custDefaultWa', true) } : {}),
      ...(document.getElementById('custDefaultEmail') ? { send_report_email: getChk('custDefaultEmail', false) } : {}),
      custom_followup_template: getVal('custTemplate').trim(),
      day3_wait_days: Number(getVal('custDay3Days', 3) || 3),
      day5_wait_days: Number(getVal('custDay5Days', 5) || 5),
      escalation_call_days: Number(getVal('custEscCallDays', 7) || 7),
      call_start_hour: Number(getVal('custCallStartHour', 10) || 10),
      call_end_hour: Number(getVal('custCallEndHour', 19) || 19),
      max_call_retries: Number(getVal('custMaxCallRetries', 1) || 1),
      auto_call_on_dispatch: getChk('custAutoCallDispatch', false),
      auto_call_no_reply: getChk('custAutoCallNoReply', false),
      ...(document.getElementById('custZeroOrderDays') ? { zero_order_days: Number(getVal('custZeroOrderDays', 15) || 15) } : {}),
      ...(deptContacts ? { department_contacts_json: deptContacts } : {})
    };
    localStorage.setItem(CUST_KEY, JSON.stringify(payload));
    applySettingsToUi(payload);

    try {
      const resp = await postEndpoint('settings', payload);
      if (resp.ok && resp.data?.ok) {
        showToast('Callback settings saved to PostgreSQL!', 'ok');
      } else {
        showToast(`Save failed (HTTP ${resp.status})`, 'err');
      }
    } catch {
      showToast('Saved locally in browser (CB-05 unreachable).', 'info');
    }
  });

  // ---------- CB-03 Simulator ----------
  document.querySelectorAll('.sim-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('simText').value = btn.dataset.val;
    });
  });

  async function triggerSimulatedButtonReply(phone, replyText, buttonPayload, outEl) {
    if (outEl) {
      outEl.classList.remove('hidden');
      outEl.textContent = `Sending clickable button reply "${replyText}" to CB-03...`;
    }
    const cleanPhone = String(phone || '').replace(/@.*/, '').replace(/\D/g, '');
    const body = state.config.mode === 'gateway_proxy'
      ? { from: cleanPhone, text: replyText, ...(buttonPayload ? { buttonPayload } : {}) }
      : { fromMe: false, from: `${cleanPhone}@c.us`, phone: cleanPhone, text: replyText, ...(buttonPayload ? { buttonPayload } : {}), messageId: `sim_btn_${Date.now()}` };

    try {
      const resp = await postEndpoint('reply', body);
      if (outEl) outEl.textContent = JSON.stringify(resp.data || resp.text, null, 2);
      if (resp.ok) {
        showToast(`Clickable reply "${replyText}" processed by CB-03!`, 'ok');
        await refreshLiveDashboard();
        await refreshInteractiveFeed();
      } else {
        showToast(`Reply HTTP ${resp.status}`, 'err');
      }
    } catch (err) {
      if (outEl) outEl.textContent = `Request error: ${err.message}`;
      showToast(`Clickable reply error: ${err.message}`, 'err');
    }
  }

  function buildInteractiveBubbleHtml(item) {
    const bodyText = item.fullText || item.preview || '';
    const peerDigits = String(item.peer || item.to || '').replace(/@.*/, '').replace(/\D/g, '');
    const btns = Array.isArray(item.buttons) && item.buttons.length > 0
      ? item.buttons
      : [
          { id: 'CB_YES', title: '1 - Yes, Arrived' },
          { id: 'CB_NO', title: '2 - No, Not Arrived' }
        ];
    const btnHtml = item.direction === 'outbound'
      ? `<div class="wa-bubble-actions">${btns.map((b, idx) => {
          const isYes = /^CB_YES/i.test(String(b.id || '')) || String(b.title || '').startsWith('1');
          const replyVal = isYes ? '1' : '2';
          return `<button type="button" class="wa-reply-btn ${isYes ? 'yes' : 'no'}" data-wa-phone="${esc(peerDigits)}" data-wa-reply="${replyVal}" data-wa-payload="${esc(b.id || (isYes ? 'CB_YES' : 'CB_NO'))}">${esc(b.title || `Option ${idx + 1}`)}</button>`;
        }).join('')}</div>`
      : '';
    return `<div class="wa-bubble-card">
      <div class="wa-bubble-meta">
        <span>${item.direction === 'inbound' ? '⬅️ Inbound' : '➡️ Sent to +' + esc(peerDigits || 'vendor')}</span>
        <span>${esc((item.timestamp || '').replace('T', ' ').slice(0, 19))}</span>
      </div>
      <div class="wa-bubble-body">${esc(bodyText)}</div>
      ${btnHtml}
    </div>`;
  }

  function renderInteractiveBubbles(container, items, outEl) {
    if (!container) return;
    if (!items || items.length === 0) {
      container.innerHTML = '';
      return;
    }
    container.innerHTML = items.slice(0, 5).map(buildInteractiveBubbleHtml).join('');
    container.querySelectorAll('.wa-reply-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        triggerSimulatedButtonReply(btn.dataset.waPhone, btn.dataset.waReply, btn.dataset.waPayload, outEl);
      });
    });
  }

  async function refreshInteractiveFeed() {
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/activity`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (!res.ok) return;
      const data = await res.json();
      const outbound = (data.activity || []).filter(a => a.direction === 'outbound');
      renderInteractiveBubbles(document.getElementById('simInteractiveFeed'), outbound, document.getElementById('simOut'));
      renderInteractiveBubbles(document.getElementById('waInteractivePreview'), outbound, document.getElementById('waTestOut'));
    } catch {
      // Ignore transient activity poll failures
    }
  }

  document.getElementById('simSendBtn')?.addEventListener('click', async () => {
    const from = document.getElementById('simPhone')?.value.trim();
    const text = document.getElementById('simText')?.value.trim();
    if (!from || !text) {
      showToast('Enter both phone and reply text.', 'err');
      return;
    }
    const out = document.getElementById('simOut');
    const buttonPayload = text === '1' ? 'CB_YES' : text === '2' ? 'CB_NO' : null;
    await triggerSimulatedButtonReply(from, text, buttonPayload, out);
  });

  // ---------- Tabs, Search, Filters & Modals ----------
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      switchToTab(tab.dataset.tab);
    });
  });

  let searchTimer = null;
  document.getElementById('vendorSearch')?.addEventListener('input', e => {
    state.searchQuery = e.target.value;
    const repSearch = document.getElementById('repSearch');
    if (repSearch) repSearch.value = state.searchQuery;
    state.page = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(refreshLiveDashboard, 350);
  });

  document.getElementById('dashDaysBack')?.addEventListener('change', e => {
    state.daysBack = Number(e.target.value || 60);
    const repDaysEl = document.getElementById('repDaysBack');
    if (repDaysEl) repDaysEl.value = String(state.daysBack);
    state.page = 1;
    refreshLiveDashboard();
  });

  document.getElementById('dashPageSize')?.addEventListener('change', e => {
    state.pageSize = Number(e.target.value || 50);
    state.page = 1;
    refreshLiveDashboard();
  });

  document.getElementById('prevPageBtn')?.addEventListener('click', () => {
    if (state.page > 1) {
      state.page -= 1;
      refreshLiveDashboard();
    }
  });

  document.getElementById('nextPageBtn')?.addEventListener('click', () => {
    if (state.page < state.totalPages) {
      state.page += 1;
      refreshLiveDashboard();
    }
  });

  document.getElementById('dashDigestToggleBtn')?.addEventListener('click', e => {
    const panel = document.getElementById('dashDigestPanel');
    if (!panel) return;
    const hidden = panel.classList.toggle('hidden');
    e.target.textContent = hidden ? 'Show Daily Summary' : 'Hide Daily Summary';
  });

  document.querySelectorAll('.filter-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      state.statusFilter = pill.dataset.status;
      const repStatus = document.getElementById('repStatusFilter');
      if (repStatus) repStatus.value = state.statusFilter;
      state.page = 1;
      refreshLiveDashboard();
    });
  });

  function syncFilterInputsFromState() {
    const pairs = [
      ['filterState', 'stateFilter'], ['repStateFilter', 'stateFilter'],
      ['filterCity', 'cityFilter'], ['repCityFilter', 'cityFilter'],
      ['filterCourier', 'courierFilter'], ['repCourierFilter', 'courierFilter'],
      ['filterStage', 'stageFilter'], ['repStageFilter', 'stageFilter'],
      ['filterWaStatus', 'waStatusFilter'], ['repWaStatusFilter', 'waStatusFilter'],
      ['filterDispatchCall', 'dispatchCallFilter'], ['repDispatchCallFilter', 'dispatchCallFilter'],
      ['filterEscalationCall', 'escalationCallFilter'], ['repEscalationCallFilter', 'escalationCallFilter'],
      ['filterDateFrom', 'dateFrom'], ['repDateFrom', 'dateFrom'],
      ['filterDateTo', 'dateTo'], ['repDateTo', 'dateTo'],
      ['vendorSearch', 'searchQuery'], ['repSearch', 'searchQuery'],
    ];
    for (const [elId, key] of pairs) {
      const el = document.getElementById(elId);
      if (el) el.value = state[key] ?? '';
    }
    const repStatus = document.getElementById('repStatusFilter');
    if (repStatus) repStatus.value = state.statusFilter;
    document.querySelectorAll('.filter-pill').forEach(p => p.classList.toggle('active', p.dataset.status === state.statusFilter));
  }

  function bindMultiFilter(id, stateKey) {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', e => {
      state[stateKey] = e.target.value || (stateKey.startsWith('date') ? '' : 'ALL');
      syncFilterInputsFromState();
      state.page = 1;
      refreshLiveDashboard();
    });
  }
  bindMultiFilter('filterState', 'stateFilter');
  bindMultiFilter('filterCity', 'cityFilter');
  bindMultiFilter('filterCourier', 'courierFilter');
  bindMultiFilter('filterStage', 'stageFilter');
  bindMultiFilter('filterWaStatus', 'waStatusFilter');
  bindMultiFilter('filterDispatchCall', 'dispatchCallFilter');
  bindMultiFilter('filterEscalationCall', 'escalationCallFilter');
  bindMultiFilter('filterDateFrom', 'dateFrom');
  bindMultiFilter('filterDateTo', 'dateTo');

  bindMultiFilter('repStateFilter', 'stateFilter');
  bindMultiFilter('repCityFilter', 'cityFilter');
  bindMultiFilter('repCourierFilter', 'courierFilter');
  bindMultiFilter('repStageFilter', 'stageFilter');
  bindMultiFilter('repWaStatusFilter', 'waStatusFilter');
  bindMultiFilter('repDispatchCallFilter', 'dispatchCallFilter');
  bindMultiFilter('repEscalationCallFilter', 'escalationCallFilter');
  bindMultiFilter('repDateFrom', 'dateFrom');
  bindMultiFilter('repDateTo', 'dateTo');
  bindMultiFilter('repStatusFilter', 'statusFilter');

  document.getElementById('repDaysBack')?.addEventListener('change', e => {
    state.daysBack = Number(e.target.value || 60);
    const ddEl = document.getElementById('dashDaysBack');
    if (ddEl) ddEl.value = String(state.daysBack);
    state.page = 1;
    refreshLiveDashboard();
    fetchIndustryReportAnalytics();
  });

  let repSearchTimer = null;
  document.getElementById('repSearch')?.addEventListener('input', e => {
    state.searchQuery = e.target.value;
    const vsEl = document.getElementById('vendorSearch');
    if (vsEl) vsEl.value = state.searchQuery;
    state.page = 1;
    clearTimeout(repSearchTimer);
    repSearchTimer = setTimeout(() => {
      refreshLiveDashboard();
      fetchIndustryReportAnalytics();
    }, 350);
  });

  function resetAllFilters() {
    state.statusFilter = 'ALL';
    state.stateFilter = 'ALL';
    state.cityFilter = 'ALL';
    state.courierFilter = 'ALL';
    state.stageFilter = 'ALL';
    state.waStatusFilter = 'ALL';
    state.dispatchCallFilter = 'ALL';
    state.escalationCallFilter = 'ALL';
    state.dateFrom = '';
    state.dateTo = '';
    state.searchQuery = '';
    syncFilterInputsFromState();
    state.page = 1;
    refreshLiveDashboard();
  }

  document.getElementById('clearFiltersBtn')?.addEventListener('click', resetAllFilters);
  document.getElementById('repResetFiltersBtn')?.addEventListener('click', resetAllFilters);

  const connModal = document.getElementById('connModal');
  document.getElementById('openConnModalBtn')?.addEventListener('click', () => {
    if (!connModal) return;
    document.getElementById('cfgMode').value = state.config.mode;
    document.getElementById('cfgN8nUrl').value = state.config.n8nUrl;
    document.getElementById('cfgGatewayUrl').value = state.config.gatewayUrl;
    document.getElementById('cfgApiKey').value = state.config.apiKey;
    document.getElementById('cfgTenantSlug').value = state.config.tenantSlug;
    connModal.classList.remove('hidden');
  });
  document.getElementById('closeConnModalBtn')?.addEventListener('click', () => connModal?.classList.add('hidden'));
  document.getElementById('cancelConnBtn')?.addEventListener('click', () => connModal?.classList.add('hidden'));
  document.getElementById('saveConnBtn')?.addEventListener('click', () => {
    saveConfig({
      mode: document.getElementById('cfgMode').value,
      n8nUrl: document.getElementById('cfgN8nUrl').value.trim().replace(/\/+$/, ''),
      gatewayUrl: document.getElementById('cfgGatewayUrl').value.trim().replace(/\/+$/, ''),
      apiKey: document.getElementById('cfgApiKey').value.trim(),
      tenantSlug: document.getElementById('cfgTenantSlug').value.trim() || 'default-client'
    });
    const ut = document.getElementById('uploadTenantInput');
    const rt = document.getElementById('repTenantSlug');
    const og = document.getElementById('openGatewayLink');
    if (ut) ut.value = state.config.tenantSlug;
    if (rt) rt.value = state.config.tenantSlug;
    if (og) og.href = state.config.gatewayUrl;
    connModal?.classList.add('hidden');
    showToast('Connection settings updated.', 'ok');
    checkGatewayStatus();
    refreshLiveDashboard();
  });

  const qrModal = document.getElementById('qrModal');
  async function loadQrModal() {
    const body = document.getElementById('qrModalBody');
    body.textContent = 'Checking gateway QR status...';
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/qr`);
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

  async function loadStateRules() {
    const tbody = document.getElementById('srTableBody');
    if (!tbody) return;
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/state-rules?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (!res.ok) {
        tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">State rules API unavailable (gateway DB not attached).</td></tr>';
        return;
      }
      const data = await res.json();
      const rules = Array.isArray(data.rules) ? data.rules : [];
      state.stateRules = rules;
      renderStateTimingStrip(rules);
      if (rules.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No custom state rules configured yet (using tenant defaults).</td></tr>';
        return;
      }
      tbody.innerHTML = rules.map(r => {
        const waitTxt = (r.day3_wait_days !== null || r.day5_wait_days !== null || r.escalation_call_days !== null)
          ? `+${r.day3_wait_days ?? '-'}d / +${r.day5_wait_days ?? '-'}d / Call +${r.escalation_call_days ?? 7}d`
          : '<span class="muted">Tenant default</span>';
        const winTxt = (r.send_start_hour !== null || r.send_end_hour !== null)
          ? `WA ${r.send_start_hour ?? 0}-${r.send_end_hour ?? 24}h • Call ${r.call_start_hour ?? 10}-${r.call_end_hour ?? 19}h`
          : `Call ${r.call_start_hour ?? 10}-${r.call_end_hour ?? 19}h IST`;
        return `<tr>
          <td><strong>${esc(r.state_name)}</strong></td>
          <td>${esc(r.language_code)}</td>
          <td>${waitTxt}</td>
          <td>${winTxt}</td>
          <td><code>${esc(r.day3_template_name)}</code> / <code>${esc(r.day5_template_name)}</code></td>
          <td><button type="button" class="btn btn-ghost btn-sm sr-del-btn" data-id="${esc(r.id)}">Delete</button></td>
        </tr>`;
      }).join('');
      tbody.querySelectorAll('.sr-del-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const delRes = await fetch(
            `${state.config.gatewayUrl}/api/system/state-rules/${encodeURIComponent(btn.dataset.id)}?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
            { method: 'DELETE', credentials: 'same-origin', headers: gatewayHeaders(false) }
          );
          if (delRes.ok) {
            showToast('State rule deleted.', 'ok');
            await loadStateRules();
          } else {
            showToast(`Delete failed (HTTP ${delRes.status})`, 'err');
          }
        });
      });
    } catch {
      tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">Could not load state rules.</td></tr>';
    }
  }

  document.getElementById('srSaveBtn')?.addEventListener('click', async () => {
    const stateName = document.getElementById('srStateName').value.trim();
    const langCode = document.getElementById('srLangCode').value.trim() || 'en';
    const day3Tpl = document.getElementById('srDay3Tpl').value.trim() || 'cb_delivery_confirm_v1';
    const day5Tpl = document.getElementById('srDay5Tpl').value.trim() || day3Tpl;
    const rawDay3Wait = document.getElementById('srDay3Days')?.value.trim();
    const rawDay5Wait = document.getElementById('srDay5Days')?.value.trim();
    const rawEscWait = document.getElementById('srEscDays')?.value.trim();
    const rawStartHr = document.getElementById('srStartHour')?.value.trim();
    const rawEndHr = document.getElementById('srEndHour')?.value.trim();
    const rawCallStartHr = document.getElementById('srCallStartHour')?.value.trim();
    const rawCallEndHr = document.getElementById('srCallEndHour')?.value.trim();
    if (!stateName) {
      showToast('Enter a state name (e.g. Maharashtra or Other).', 'err');
      return;
    }
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/state-rules`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: state.config.tenantSlug,
          state_name: stateName,
          language_code: langCode,
          day3_template_name: day3Tpl,
          day5_template_name: day5Tpl,
          day3_wait_days: rawDay3Wait !== '' ? Number(rawDay3Wait) : null,
          day5_wait_days: rawDay5Wait !== '' ? Number(rawDay5Wait) : null,
          escalation_call_days: rawEscWait !== '' ? Number(rawEscWait) : null,
          send_start_hour: rawStartHr !== '' ? Number(rawStartHr) : null,
          send_end_hour: rawEndHr !== '' ? Number(rawEndHr) : null,
          call_start_hour: rawCallStartHr !== '' ? Number(rawCallStartHr) : null,
          call_end_hour: rawCallEndHr !== '' ? Number(rawCallEndHr) : null,
          is_active: true
        })
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        showToast(`Saved state rule for ${stateName} (${langCode})!`, 'ok');
        await loadStateRules();
      } else {
        showToast(data.error || `Save failed (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`State rule save error: ${err.message}`, 'err');
    }
  });

  async function refreshJournalCounts() {
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/journal`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (!res.ok) return;
      const data = await res.json();
      const repEl = document.getElementById('journalRepliesCount');
      const stEl = document.getElementById('journalStatusesCount');
      if (repEl) repEl.textContent = String(data.pendingReplies ?? 0);
      if (stEl) stEl.textContent = String(data.pendingStatuses ?? 0);
    } catch {
      // Ignore transient poll errors
    }
  }

  document.getElementById('journalRefreshBtn')?.addEventListener('click', refreshJournalCounts);
  document.getElementById('journalReplayBtn')?.addEventListener('click', async () => {
    const out = document.getElementById('journalOut');
    out.classList.remove('hidden');
    out.textContent = 'Replaying failed events to n8n...';
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/journal/replay`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      const data = await res.json();
      out.textContent = JSON.stringify(data, null, 2);
      showToast(`Replayed ${data.replayed ?? 0} event(s). Remaining: ${data.remaining ?? 0}`, 'ok');
      await refreshJournalCounts();
    } catch (err) {
      out.textContent = `Replay error: ${err.message}`;
      showToast(`Replay error: ${err.message}`, 'err');
    }
  });

  // ---------- Customer Care Inbox (Module 2) ----------
  let activeCareTicketId = null;

  function renderCareTickets(tickets, stats) {
    if (stats) {
      const openTotal = (stats.open_count ?? 0) + (stats.in_progress_count ?? 0) + (stats.waiting_vendor_count ?? 0);
      const setCareTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setCareTxt('careKpiOpen', String(openTotal));
      setCareTxt('navCareCount', String(openTotal));
      setCareTxt('careKpiUrgent', String(stats.urgent_open_count ?? 0));
      setCareTxt('careKpiBreached', String(stats.sla_breached_count ?? 0));
      setCareTxt('careKpiLogistics', String(stats.logistics_open ?? 0));
      setCareTxt('careKpiWarehouse', String(stats.warehouse_open ?? 0));
      setCareTxt('careKpiResolved', String(stats.resolved_count ?? 0));
      setCareTxt('careKpiFrt', stats.avg_frt_min != null ? String(Math.round(Number(stats.avg_frt_min))) : '-');
      setCareTxt('careKpiCsat', stats.csat_avg != null ? `${Number(stats.csat_avg).toFixed(1)}/5` : '-');
    }

    const tbody = document.getElementById('careTicketsBody');
    if (!tbody) return;
    if (!tickets || tickets.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No Customer Care tickets match these filters.</td></tr>';
      return;
    }

    tbody.innerHTML = tickets.map(t => {
      const prioCls = t.priority === 'URGENT' ? 'badge-urgent' : (t.priority === 'HIGH' ? 'badge-no' : 'badge-pending');
      const slaBadge = t.sla_breached ? '<span class="badge badge-sla-breach">SLA BREACHED</span>' : '';
      const isSelected = t.id === activeCareTicketId ? 'ticket-row-active' : '';
      const loc = [t.city, t.state].filter(Boolean).join(', ') || '-';
      return `<tr class="${isSelected}" data-tid="${esc(t.id)}" style="cursor:pointer;">
        <td><strong>${esc(t.ticket_number)}</strong><div class="muted">${esc(t.department)} &bull; ${esc(t.issue_category)}</div></td>
        <td><strong>${esc(t.enterprise_name)}</strong><div class="muted">${esc(t.rmf_code || '')} &bull; ${esc(loc)}</div></td>
        <td><blockquote class="quote-box">${esc(String(t.original_message || '').slice(0, 110))}</blockquote></td>
        <td><span class="badge ${prioCls}">${esc(t.priority)}</span> ${slaBadge}</td>
        <td>${esc(t.status)}</td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('tr[data-tid]').forEach(tr => {
      tr.addEventListener('click', () => selectCareTicket(tr.dataset.tid));
    });
  }

  async function loadCareTickets() {
    const tbody = document.getElementById('careTicketsBody');
    if (!tbody) return;
    try {
      const agentFilterRaw = document.getElementById('careFilterAgent')?.value || 'ALL';
      const agentFilter = agentFilterRaw === 'MINE' ? (state.currentUser?.username || 'ALL') : agentFilterRaw;
      const qs = new URLSearchParams({
        tenant_slug: state.config.tenantSlug,
        department: document.getElementById('careFilterDept')?.value || 'ALL',
        status: document.getElementById('careFilterStatus')?.value || 'ALL',
        priority: document.getElementById('careFilterPriority')?.value || 'ALL',
        sla_breached: document.getElementById('careFilterSla')?.value || 'ALL',
        assigned_agent: agentFilter,
        search: document.getElementById('careFilterSearch')?.value.trim() || ''
      });
      const res = await fetch(`${state.config.gatewayUrl}/api/system/care/tickets?${qs.toString()}`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (!res.ok) {
        tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">Care Engine unavailable (HTTP ${res.status}). Start care-engine container to manage tickets.</td></tr>`;
        return;
      }
      const data = await res.json();
      renderCareTickets(data.tickets || [], data.stats || null);
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">Could not load tickets: ${esc(err.message)}</td></tr>`;
    }
  }

  let careMacrosCache = [];

  async function loadCareMacros(dept = 'ALL') {
    const sel = document.getElementById('careMacroSelect');
    const wrap = document.getElementById('macroListWrap');
    if (!sel && !wrap) return;
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/care/macros?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}&department=${encodeURIComponent(dept)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (!res.ok) return;
      const d = await res.json();
      careMacrosCache = Array.isArray(d.macros) ? d.macros : [];
      if (sel) {
        sel.innerHTML = '<option value="">Insert Canned Macro...</option>' + careMacrosCache.map(m =>
          `<option value="${esc(m.id)}">[${esc(m.department)}] ${esc(m.title)}</option>`
        ).join('');
      }
      if (wrap) {
        wrap.innerHTML = careMacrosCache.length
          ? careMacrosCache.map(m => `<span class="badge badge-pending" style="margin:2px;">[${esc(m.department)}] ${esc(m.title)}</span>`).join(' ')
          : '<span class="muted">No macros configured yet.</span>';
      }
    } catch {
      // Ignore macro fetch error
    }
  }

  document.getElementById('careMacroSelect')?.addEventListener('change', e => {
    const mid = e.target.value;
    if (!mid) return;
    const m = careMacrosCache.find(x => String(x.id) === mid);
    if (!m) return;
    const replyEl = document.getElementById('careReplyText');
    if (replyEl) replyEl.value = m.body_text || '';
    const resEl = document.getElementById('careEditResolution');
    if (resEl && m.resolution_code) resEl.value = m.resolution_code;
    e.target.value = '';
  });

  document.getElementById('macroSaveBtn')?.addEventListener('click', async () => {
    const title = document.getElementById('macroTitle')?.value.trim();
    const dept = document.getElementById('macroDept')?.value || 'ALL';
    const bodyText = document.getElementById('macroBody')?.value.trim();
    if (!title || !bodyText) {
      showToast('Enter Macro Title and Message.', 'err');
      return;
    }
    const res = await fetch(`${state.config.gatewayUrl}/api/system/care/macros`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: gatewayHeaders(true),
      body: JSON.stringify({ tenant_slug: state.config.tenantSlug, title, department: dept, body_text: bodyText })
    });
    if (res.ok) {
      showToast('Canned Care macro saved!', 'ok');
      document.getElementById('macroTitle').value = '';
      document.getElementById('macroBody').value = '';
      await loadCareMacros('ALL');
    } else {
      showToast('Macro save failed', 'err');
    }
  });

  async function selectCareTicket(ticketId) {
    activeCareTicketId = ticketId;
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/care/tickets/${encodeURIComponent(ticketId)}?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (!res.ok) return;
      const data = await res.json();
      const t = data.ticket;
      if (!t) return;

      document.getElementById('careDetailEmpty').classList.add('hidden');
      document.getElementById('careDetailPanel').classList.remove('hidden');
      document.getElementById('careDetailTitle').textContent = `${t.ticket_number} — ${t.enterprise_name}`;
      document.getElementById('careDetailMeta').textContent =
        `RMF: ${t.rmf_code || '-'} • WA: +${t.whatsapp_no || 'N/A'} • Lang: ${t.language_code} • SLA Due: ${t.sla_due_at ? String(t.sla_due_at).replace('T', ' ').slice(0, 16) : '-'}`;

      const winBadge = document.getElementById('careWindowBadge');
      winBadge.classList.remove('hidden', 'care-window-ok', 'care-window-exp');
      if (t.careWindowActive) {
        winBadge.classList.add('care-window-ok');
        winBadge.textContent = `24h Free-Text Window Open (${t.careWindowHoursLeft}h left)`;
      } else {
        winBadge.classList.add('care-window-exp');
        winBadge.textContent = 'Outside 24h Window — Auto Utility Template';
      }

      document.getElementById('careDetailMsg').textContent = t.original_message || '-';
      document.getElementById('careDetailSummary').textContent = `${t.ai_summary || '-'} [${t.triage_mode || 'RULE'}]`;
      document.getElementById('careEditDept').value = t.department || 'SUPPORT';
      document.getElementById('careEditPriority').value = t.priority || 'MEDIUM';
      document.getElementById('careEditStatus').value = t.status || 'OPEN';
      document.getElementById('careEditAgent').value = t.assigned_agent || '';
      document.getElementById('careEditResolution').value = t.resolution_code || '';
      if (!document.getElementById('careReplyText').value.trim() && t.suggested_reply) {
        document.getElementById('careReplyText').value = t.suggested_reply;
      }

      const itemsSec = document.getElementById('careItemsSection');
      const itemsBody = document.getElementById('careItemsBody');
      const items = Array.isArray(data.items) ? data.items : [];
      if (items.length > 0) {
        itemsSec.classList.remove('hidden');
        itemsBody.innerHTML = items.map(it => `<tr>
          <td>${esc(it.product_name)}<div class="muted">${esc(it.invoice_no || '')}</div></td>
          <td>${esc(it.qty)}</td>
          <td>
            <select class="compact-select care-item-status" data-iid="${esc(it.id)}">
              ${['PENDING', 'ARRIVED', 'SHORT', 'DAMAGED', 'WRONG_ITEM'].map(opt =>
                `<option value="${opt}" ${it.item_status === opt ? 'selected' : ''}>${opt}</option>`
              ).join('')}
            </select>
          </td>
          <td><input type="number" step="1" min="0" class="compact-date care-item-qty" data-iid="${esc(it.id)}" value="${esc(it.issue_qty ?? 0)}" style="width:72px;" /></td>
          <td><button type="button" class="btn btn-ghost btn-sm care-item-save-btn" data-iid="${esc(it.id)}">Save</button></td>
        </tr>`).join('');
        itemsBody.querySelectorAll('.care-item-save-btn').forEach(btn => {
          btn.addEventListener('click', () => saveCareItemException(btn.dataset.iid));
        });
      } else {
        itemsSec.classList.add('hidden');
        itemsBody.innerHTML = '';
      }

      const colEl = document.getElementById('careCollisionBanner');
      if (colEl) {
        const currentUser = state.currentUser?.username || 'Support Agent';
        const recentOther = t.viewing_by && t.viewing_by !== currentUser && t.viewing_at && (Date.now() - new Date(t.viewing_at).getTime() < 300000);
        if (recentOther) {
          colEl.textContent = `Viewing: ${t.viewing_by}`;
          colEl.classList.remove('hidden');
        } else {
          colEl.classList.add('hidden');
        }
      }
      fetch(`${state.config.gatewayUrl}/api/system/care/tickets/${encodeURIComponent(ticketId)}/viewing`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({ tenant_slug: state.config.tenantSlug, actor: state.currentUser?.username || 'Support Agent' })
      }).catch(() => undefined);
      await loadCareMacros(t.department || 'ALL');

      const events = Array.isArray(data.events) ? data.events : [];
      const mediaList = Array.isArray(t.media_urls_json) ? t.media_urls_json : [];
      const mediaHtml = mediaList.length
        ? `<div class="timeline-item" style="border-left:3px solid #25d366;">
            <div class="timeline-meta"><strong>VENDOR MEDIA EVIDENCE (${mediaList.length})</strong><span>WhatsApp Cloud Attachment</span></div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;">
              ${mediaList.map(m => {
                const mUrl = `${state.config.gatewayUrl}/api/system/whatsapp/media/${encodeURIComponent(m.mediaId || '')}`;
                const isImg = String(m.mediaType || '').toLowerCase() === 'image';
                return isImg
                  ? `<a href="${mUrl}" target="_blank" rel="noopener"><img src="${mUrl}" alt="${esc(m.mediaFilename || 'Vendor evidence')}" style="max-height:96px;border-radius:6px;border:1px solid var(--border);" /></a>`
                  : `<a class="btn btn-ghost btn-sm" href="${mUrl}" target="_blank" rel="noopener">Download ${esc(m.mediaType || 'file')} (${esc(m.mediaFilename || m.mediaId)})</a>`;
              }).join('')}
            </div>
          </div>`
        : '';
      document.getElementById('careTimelineBody').innerHTML = mediaHtml + (events.length
        ? events.map(ev => `<div class="timeline-item ${ev.event_type === 'INTERNAL_NOTE' ? 'timeline-internal' : ''}">
            <div class="timeline-meta"><strong>${esc(ev.event_type)} (${esc(ev.actor)})</strong><span>${esc(String(ev.created_at || '').replace('T', ' ').slice(0, 19))}</span></div>
            <div>${esc(ev.body)}</div>
          </div>`).join('')
        : (mediaHtml ? '' : '<div class="muted">No timeline events recorded yet.</div>'));

      await loadCareTickets();
    } catch (err) {
      showToast(`Ticket load error: ${err.message}`, 'err');
    }
  }

  async function saveCareItemException(itemId) {
    const stEl = document.querySelector(`.care-item-status[data-iid="${itemId}"]`);
    const qtyEl = document.querySelector(`.care-item-qty[data-iid="${itemId}"]`);
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/care/items/${encodeURIComponent(itemId)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: state.config.tenantSlug,
          item_status: stEl?.value || 'SHORT',
          issue_qty: Number(qtyEl?.value || 0),
          ticket_id: activeCareTicketId
        })
      });
      if (res.ok) {
        showToast('Line item exception saved!', 'ok');
        if (activeCareTicketId) await selectCareTicket(activeCareTicketId);
        await refreshLiveDashboard();
      } else {
        showToast(`Item update failed (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`Item update error: ${err.message}`, 'err');
    }
  }

  document.getElementById('careSaveTicketBtn')?.addEventListener('click', async () => {
    if (!activeCareTicketId) return;
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/care/tickets/${encodeURIComponent(activeCareTicketId)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: state.config.tenantSlug,
          department: document.getElementById('careEditDept').value,
          priority: document.getElementById('careEditPriority').value,
          status: document.getElementById('careEditStatus').value,
          assigned_agent: document.getElementById('careEditAgent').value.trim() || null,
          resolution_code: document.getElementById('careEditResolution').value || null,
          sync_group_yes: document.getElementById('careSyncGroupYes').checked,
          send_csat: Boolean(document.getElementById('careSendCsat')?.checked),
          actor: state.currentUser?.username || document.getElementById('careEditAgent').value.trim() || 'Support Agent'
        })
      });
      const patchData = await res.json().catch(() => ({}));
      if (res.ok) {
        showToast(patchData.csatSent ? 'Ticket updated & WhatsApp CSAT sent!' : 'Ticket updated cleanly!', 'ok');
        await selectCareTicket(activeCareTicketId);
        await refreshLiveDashboard();
      } else {
        showToast(`Ticket update failed (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`Update error: ${err.message}`, 'err');
    }
  });

  document.getElementById('careAddNoteBtn')?.addEventListener('click', async () => {
    if (!activeCareTicketId) return;
    const noteEl = document.getElementById('careInternalNoteText');
    const note = noteEl?.value.trim();
    if (!note) {
      showToast('Enter a private internal note first.', 'err');
      return;
    }
    const res = await fetch(`${state.config.gatewayUrl}/api/system/care/tickets/${encodeURIComponent(activeCareTicketId)}/note`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: gatewayHeaders(true),
      body: JSON.stringify({
        tenant_slug: state.config.tenantSlug,
        note,
        actor: state.currentUser?.username || 'Support Agent'
      })
    });
    if (res.ok) {
      noteEl.value = '';
      showToast('Private internal note added.', 'ok');
      await selectCareTicket(activeCareTicketId);
    } else {
      showToast(`Failed to add note (HTTP ${res.status})`, 'err');
    }
  });

  document.getElementById('careAutoAssignBtn')?.addEventListener('click', async () => {
    const dept = document.getElementById('careFilterDept')?.value || 'ALL';
    const res = await fetch(`${state.config.gatewayUrl}/api/system/care/tickets/auto-assign`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: gatewayHeaders(true),
      body: JSON.stringify({ tenant_slug: state.config.tenantSlug, department: dept, limit: 50 })
    });
    const d = await res.json().catch(() => ({}));
    if (res.ok && d.ok) {
      showToast(`Auto-assigned ${d.assignedCount ?? 0} ticket(s) to active Care agents.`, 'ok');
      await loadCareTickets();
    } else {
      showToast(d.detail || d.reason || 'Auto-assign failed', 'err');
    }
  });

  document.getElementById('careSendReplyBtn')?.addEventListener('click', async () => {
    if (!activeCareTicketId) return;
    const msg = document.getElementById('careReplyText').value.trim();
    if (!msg) {
      showToast('Enter a reply message for the vendor.', 'err');
      return;
    }
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/care/tickets/${encodeURIComponent(activeCareTicketId)}/reply`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: state.config.tenantSlug,
          message: msg,
          actor: document.getElementById('careEditAgent').value.trim() || 'Support Agent',
          next_status: document.getElementById('careReplyStatusSelect').value
        })
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        document.getElementById('careReplyText').value = '';
        showToast(`WhatsApp reply sent (${data.usedTemplateFallback ? 'Utility Template >24h' : 'Direct Free-Text'})!`, 'ok');
        await selectCareTicket(activeCareTicketId);
      } else {
        showToast(data.detail || data.error || `Reply failed (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`Reply failed: ${err.message}`, 'err');
    }
  });

  document.getElementById('careRefreshBtn')?.addEventListener('click', loadCareTickets);
  document.getElementById('careCheckSlaBtn')?.addEventListener('click', async () => {
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/care/check-sla?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      const data = await res.json();
      if (res.ok) {
        showToast(`SLA sweep done: ${data.breachedCount ?? 0} newly breached.`, 'ok');
        await loadCareTickets();
      }
    } catch (err) {
      showToast(`SLA sweep error: ${err.message}`, 'err');
    }
  });
  ['careFilterDept', 'careFilterStatus', 'careFilterPriority', 'careFilterSla', 'careFilterAgent'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', loadCareTickets);
  });
  let careSearchTimer = null;
  document.getElementById('careFilterSearch')?.addEventListener('input', () => {
    clearTimeout(careSearchTimer);
    careSearchTimer = setTimeout(loadCareTickets, 300);
  });

  // ---------- 15-Day Zero-Order Analysis ----------
  let lastZeroOrderVendors = [];

  async function loadZeroOrders() {
    const tbody = document.getElementById('zoTableBody');
    const summary = document.getElementById('zoSummaryText');
    if (!tbody) return;
    try {
      const qs = new URLSearchParams({
        tenant_slug: state.config.tenantSlug,
        days_back: document.getElementById('zoDaysBack')?.value || '15',
        search: document.getElementById('zoSearchInput')?.value.trim() || ''
      });
      const res = await fetch(`${state.config.gatewayUrl}/api/system/analytics/zero-orders?${qs.toString()}`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (!res.ok) {
        tbody.innerHTML = `<tr><td colspan="10" class="empty-cell">Zero-Order service unavailable (HTTP ${res.status}).</td></tr>`;
        return;
      }
      const data = await res.json();
      const rows = Array.isArray(data.vendors) ? data.vendors : [];
      lastZeroOrderVendors = rows;
      if (summary) {
        summary.textContent = `${rows.length} active franchisee(s) have 0 orders in the last ${data.days_back || 15} days.`;
      }
      if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="10" class="empty-cell">All master franchisees placed orders in this window.</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map(r => `<tr>
        <td><strong>${esc(r.rmf_code)}</strong></td>
        <td>${esc(r.enterprise_name)}</td>
        <td>${esc([r.city, r.state].filter(Boolean).join(', ') || '-')}</td>
        <td>${esc(r.distributor_name || '-')}</td>
        <td>${esc(r.whatsapp_no ? '+' + r.whatsapp_no : 'Missing')}</td>
        <td>${esc(r.last_order_date || 'Never')}</td>
        <td><span class="badge badge-noreply">${esc(r.days_since_last_order)} days</span></td>
        <td>${esc(r.historical_batches)}</td>
        <td>₹${Number(r.historical_value || 0).toFixed(2)}</td>
        <td>${r.whatsapp_no ? `<button type="button" class="btn btn-primary btn-sm zo-call-one-btn" data-rmf="${esc(r.rmf_code)}" data-name="${esc(r.enterprise_name)}" data-phone="${esc(r.whatsapp_no)}" data-state="${esc(r.state || '')}" data-city="${esc(r.city || '')}" data-days="${esc(r.days_since_last_order || 15)}">Call Vendor</button>` : '<span class="muted">No phone</span>'}</td>
      </tr>`).join('');

      tbody.querySelectorAll('.zo-call-one-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          await enqueueCallingBatch({
            mode: 'SINGLE_VENDOR',
            rmf_code: btn.dataset.rmf,
            enterprise_name: btn.dataset.name,
            whatsapp_no: btn.dataset.phone,
            state: btn.dataset.state,
            city: btn.dataset.city,
            call_topic: `Check-in after ${btn.dataset.days} days with zero orders`
          });
          switchToTab('calling');
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="10" class="empty-cell">Error loading zero-order list: ${esc(err.message)}</td></tr>`;
    }
  }

  document.getElementById('zoTriggerCallsBtn')?.addEventListener('click', async () => {
    const days = Number(document.getElementById('zoDaysBack')?.value || 15);
    await enqueueCallingBatch({ mode: 'ZERO_ORDER_15D', days_back: days, limit: 25 });
    switchToTab('calling');
  });

  document.getElementById('zoRefreshBtn')?.addEventListener('click', loadZeroOrders);
  document.getElementById('zoDaysBack')?.addEventListener('change', loadZeroOrders);
  let zoTimer = null;
  document.getElementById('zoSearchInput')?.addEventListener('input', () => {
    clearTimeout(zoTimer);
    zoTimer = setTimeout(loadZeroOrders, 300);
  });
  document.getElementById('zoExportBtn')?.addEventListener('click', async () => {
    if (!lastZeroOrderVendors.length) await loadZeroOrders();
    if (!lastZeroOrderVendors.length) {
      showToast('No dormant franchisees to export.', 'info');
      return;
    }
    const headers = ['RMF Code', 'Franchisee', 'State', 'City', 'Distributor', 'WhatsApp', 'Last Order Date', 'Days Inactive', 'Historical Batches', 'Historical Value'];
    const rows = lastZeroOrderVendors.map(z => [
      z.rmf_code || '', z.enterprise_name || '', z.state || '', z.city || '', z.distributor_name || '',
      z.whatsapp_no || '', z.last_order_date || 'Never', Number(z.days_since_last_order || 0),
      Number(z.historical_batches || 0), Number(z.historical_value || 0)
    ]);
    const blob = window.CBXlsxExport.buildXlsxBlob([{ name: '15-Day Zero Orders', headers, rows }]);
    triggerBlobDownload(blob, `cb-zero-orders-${new Date().toISOString().slice(0, 10)}.xlsx`);
    showToast(`Exported ${rows.length} dormant franchisees!`, 'ok');
  });

  const TAB_META = {
    dashboard: { dept: 'Callback Service Department', title: 'Callback Service Operations' },
    calling: { dept: 'Module 1B • Voice Fallback', title: 'Calling Agent Dashboard (Dograh)' },
    care: { dept: 'Department 02 • Support Triage', title: 'Customer Care Inbox' },
    faq: { dept: 'Self-Serve Knowledge Base', title: 'WhatsApp FAQ Chatbot' },
    zeroorders: { dept: 'Retention Analytics', title: '15-Day Zero Orders' },
    upload: { dept: 'Automation • CB-01', title: 'Upload Dispatch Excel' },
    reports: { dept: 'Automation • CB-04', title: 'Reports & Multi-Sheet Export' },
    whatsapp: { dept: 'Channel Setup', title: 'WhatsApp Connect & Simulator' },
    customize: { dept: 'Configuration • CB-05', title: 'Rules, Timing & Templates' },
    payments: { dept: 'Accounts & Payment Department', title: 'Payment Collection & Recovery Tracker' },
    payupload: { dept: 'Automation • CB-07', title: 'Upload Payment Excel (Paid WA / Unpaid Dograh)' },
    payreports: { dept: 'Automation • CB-08', title: 'Payment Recovery Reports & PTP Calendar' }
  };

  function closeMobileSidebar() {
    document.getElementById('saasLayout')?.classList.remove('mobile-nav-open');
    document.getElementById('sidebarBackdrop')?.classList.add('hidden');
  }

  function switchToTab(tabName) {
    document.querySelectorAll('.tab').forEach(t => {
      const isMatch = t.dataset.tab === tabName;
      t.classList.toggle('active', isMatch);
      t.setAttribute('aria-selected', isMatch ? 'true' : 'false');
    });
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tabName}`));
    const meta = TAB_META[tabName] || TAB_META.dashboard;
    const deptEl = document.getElementById('activeDeptCrumb');
    const titleEl = document.getElementById('activePageTitle');
    const tenantEl = document.getElementById('activeTenantCrumb');
    if (deptEl) deptEl.textContent = meta.dept;
    if (titleEl) titleEl.textContent = meta.title;
    if (tenantEl) tenantEl.textContent = state.config.tenantSlug;
    closeMobileSidebar();

    if (tabName === 'whatsapp') {
      refreshWhatsAppSignupState();
      refreshInteractiveFeed();
    } else if (tabName === 'customize') {
      refreshInteractiveFeed();
      loadStateRules();
      refreshJournalCounts();
      if (state.currentUser?.role === 'SUPER_ADMIN') loadUsers();
    } else if (tabName === 'care') {
      loadCareTickets();
      loadCareMacros();
    } else if (tabName === 'faq') {
      loadFaqs();
      loadCareMacros();
    } else if (tabName === 'reports') {
      fetchIndustryReportAnalytics();
    } else if (tabName === 'zeroorders') {
      loadZeroOrders();
    } else if (tabName === 'calling') {
      loadCallingConfig();
      loadCallingLogs();
    } else if (tabName === 'payments') {
      loadPaymentInvoices();
    } else if (tabName === 'payupload') {
      loadPaymentConfig();
    } else if (tabName === 'payreports') {
      loadPaymentReportSummary();
    }
  }

  async function refreshWhatsAppSignupState() {
    const badge = document.getElementById('waSignupBadge');
    const summary = document.getElementById('waSignupSummary');
    const qrBox = document.getElementById('waSignupQrBox');
    const discBtn = document.getElementById('waDisconnectBtn');
    const cloudNote = document.getElementById('waCloudStatusNote');

    try {
      const cfgRes = await fetch(`${state.config.gatewayUrl}/api/whatsapp/config`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (cfgRes.ok) {
        const cfg = await cfgRes.json();
        document.getElementById('waProviderMode').value = cfg.providerMode || 'baileys';
        if (cfg.waPhoneNumberId && !document.getElementById('waPhoneNumberId').value) {
          document.getElementById('waPhoneNumberId').value = cfg.waPhoneNumberId;
        }
        if (cfg.waGraphVersion) {
          document.getElementById('waGraphVersion').value = cfg.waGraphVersion;
        }
        if (cloudNote) {
          cloudNote.textContent = `Token configured: ${cfg.hasAccessToken ? 'Yes' : 'No'} | Verify Token: ${cfg.hasVerifyToken ? 'Yes' : 'No'}`;
        }
      }

      const statusRes = await fetch(`${state.config.gatewayUrl}/api/status`, { credentials: 'same-origin' });
      const st = await statusRes.json();

      if (st.provider === 'simulator') {
        discBtn.classList.add('hidden');
        badge.className = 'badge badge-yes';
        badge.textContent = 'Interactive Simulator Active';
        summary.textContent = 'Local Interactive Simulator is active: CB-02 & Test Send generate clickable 1 (Yes) / 2 (No) WhatsApp bubbles right below.';
        qrBox.innerHTML = '<div style="color:#4ade80;font-weight:700;margin-bottom:4px;">Interactive Simulator Active</div><div class="muted">No QR scan or Meta Cloud keys required. Click 1 or 2 on any sent message bubble below to test CB-03 live!</div>';
        return;
      }

      if (st.provider === 'cloud_api') {
        discBtn.classList.add('hidden');
        if (st.connected) {
          badge.className = 'badge badge-yes';
          badge.textContent = 'Cloud API Connected';
          summary.textContent = 'Official Meta WhatsApp Cloud API is active for Utility Templates & clickable YES/NO buttons.';
          qrBox.innerHTML = '<div style="color:#4ade80;font-weight:700;margin-bottom:4px;">Official Meta Cloud API Active</div><div class="muted">No QR scan required. Outbound templates use your Meta WABA Phone Number ID.</div>';
        } else {
          badge.className = 'badge badge-noreply';
          badge.textContent = 'Cloud API Incomplete';
          summary.textContent = 'Enter your Meta Phone Number ID and Permanent Access Token on the left.';
          qrBox.innerHTML = '<div class="muted">Waiting for Meta Phone Number ID &amp; Access Token.</div>';
        }
        return;
      }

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
        const qrRes = await fetch(`${state.config.gatewayUrl}/api/qr`, { credentials: 'same-origin' });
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

  document.getElementById('waSaveCloudConfigBtn')?.addEventListener('click', async () => {
    const providerMode = document.getElementById('waProviderMode').value;
    const waPhoneNumberId = document.getElementById('waPhoneNumberId').value.trim();
    const waGraphVersion = document.getElementById('waGraphVersion').value.trim() || 'v24.0';
    const waAccessToken = document.getElementById('waAccessToken').value.trim();
    const waVerifyToken = document.getElementById('waVerifyToken').value.trim();
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/whatsapp/config`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          providerMode,
          waPhoneNumberId,
          waGraphVersion,
          ...(waAccessToken ? { waAccessToken } : {}),
          ...(waVerifyToken ? { waVerifyToken } : {})
        })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showToast(data.error || `Save failed (HTTP ${res.status})`, 'err');
        return;
      }
      showToast(`WhatsApp provider saved: ${data.providerMode}`, 'ok');
      await checkGatewayStatus();
      await refreshWhatsAppSignupState();
    } catch (err) {
      showToast(`Failed to save WhatsApp config: ${err.message}`, 'err');
    }
  });

  document.getElementById('waStatusBtn')?.addEventListener('click', () => {
    if (document.getElementById('tab-whatsapp')) switchToTab('whatsapp');
  });
  document.getElementById('waRefreshStateBtn')?.addEventListener('click', refreshWhatsAppSignupState);
  document.getElementById('waRefreshQrBtn')?.addEventListener('click', refreshWhatsAppSignupState);

  document.getElementById('waResetQrBtn')?.addEventListener('click', async () => {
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

  document.getElementById('waDisconnectBtn')?.addEventListener('click', async () => {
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

  document.getElementById('waSendTestBtn')?.addEventListener('click', async () => {
    const phone = document.getElementById('waTestPhone').value.trim();
    const text = document.getElementById('waTestMsg').value.trim();
    const includeButtons = document.getElementById('waTestIncludeButtons')?.checked !== false;
    const out = document.getElementById('waTestOut');
    if (!phone || !text) {
      showToast('Enter recipient phone and test message.', 'err');
      return;
    }
    out.classList.remove('hidden');
    out.textContent = 'Sending verification WhatsApp message...';
    const payload = {
      phone,
      text,
      ...(includeButtons ? {
        buttons: [
          { id: 'CB_YES', title: '1 - Yes, Arrived' },
          { id: 'CB_NO', title: '2 - No, Not Arrived' }
        ]
      } : {})
    };
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/messages/send`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      out.textContent = JSON.stringify(data, null, 2);
      if (res.ok && data.sent) {
        showToast('Message sent! Click button 1 or 2 below to test reply.', 'ok');
        await refreshInteractiveFeed();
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
      if (panel && panel.classList.contains('active')) {
        refreshWhatsAppSignupState();
      }
    }, 4500);
  }

  document.getElementById('closeQrModalBtn')?.addEventListener('click', () => qrModal?.classList.add('hidden'));
  document.getElementById('refreshQrModalBtn')?.addEventListener('click', loadQrModal);
  document.getElementById('refreshAllBtn')?.addEventListener('click', () => {
    checkGatewayStatus();
    refreshLiveDashboard();
  });

  // ---------- Theme, Sidebar Drawer, Callback Funnel & Calling Agent Dashboard ----------
  function applyTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem(THEME_KEY, t);
    const sun = document.getElementById('themeIconSun');
    const moon = document.getElementById('themeIconMoon');
    const label = document.getElementById('themeToggleLabel');
    if (sun) sun.classList.toggle('hidden', t !== 'dark');
    if (moon) moon.classList.toggle('hidden', t === 'dark');
    if (label) label.textContent = t === 'dark' ? 'Light Mode' : 'Dark Mode';
  }

  applyTheme(document.documentElement.getAttribute('data-theme') || 'light');
  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  document.getElementById('sidebarCollapseBtn')?.addEventListener('click', () => {
    document.getElementById('saasLayout')?.classList.toggle('sidebar-collapsed');
  });
  document.getElementById('mobileMenuBtn')?.addEventListener('click', () => {
    document.getElementById('saasLayout')?.classList.add('mobile-nav-open');
    document.getElementById('sidebarBackdrop')?.classList.remove('hidden');
  });
  document.getElementById('sidebarBackdrop')?.addEventListener('click', closeMobileSidebar);
  document.getElementById('dashGoCallingBtn')?.addEventListener('click', () => switchToTab('calling'));

  function renderStateTimingStrip(rules) {
    const strip = document.getElementById('cbStateRulesStrip');
    if (!strip) return;
    if (!Array.isArray(rules) || rules.length === 0) {
      strip.innerHTML = '<span class="state-timing-pill">Default Timing: Day +3 / Day +5 &bull; Language: en</span><button type="button" class="token-chip" data-go-tab="customize">Customize State Timing &rarr;</button>';
    } else {
      const chips = rules.slice(0, 6).map(r => {
        const d3 = r.day3_wait_days ?? 3;
        const d5 = r.day5_wait_days ?? 5;
        const win = (r.send_start_hour !== null && r.send_end_hour !== null)
          ? ` • ${r.send_start_hour}:00-${r.send_end_hour}:00 IST`
          : '';
        return `<span class="state-timing-pill">${esc(r.state_name)} (${esc(r.language_code)}): +${d3}d/+${d5}d${esc(win)}</span>`;
      }).join('');
      strip.innerHTML = chips + '<button type="button" class="token-chip" data-go-tab="customize">Edit Timing Rules &rarr;</button>';
    }
    strip.querySelector('[data-go-tab="customize"]')?.addEventListener('click', () => switchToTab('customize'));
  }

  function updateCallbackPipelineSummary(metrics, vendors) {
    const rows = Array.isArray(vendors) ? vendors : [];
    const uploadedCount = rows.filter(v => (v.followup_stage || 'UPLOADED') === 'UPLOADED').length;
    const day3Count = rows.filter(v => v.followup_stage === 'DAY_3_SENT').length;
    const day5Count = rows.filter(v => v.followup_stage === 'DAY_5_SENT').length;
    const callEligibleCount = rows.filter(v => ['NO_REPLY', 'NO', 'PARTIAL_ISSUE'].includes(String(v.status || '').toUpperCase())).length;

    const uEl = document.getElementById('funnelUploadedCount');
    const d3El = document.getElementById('funnelDay3Count');
    const d5El = document.getElementById('funnelDay5Count');
    const escEl = document.getElementById('funnelEscalateCount');
    if (uEl) uEl.textContent = String(uploadedCount);
    if (d3El) d3El.textContent = String(day3Count);
    if (d5El) d5El.textContent = String(day5Count);
    if (escEl) escEl.textContent = String((metrics?.totalNoReplyVendors ?? 0) + (metrics?.totalNoVendors ?? 0) || callEligibleCount);

    const cbNav = document.getElementById('navCallbackCount');
    const callNav = document.getElementById('navCallingCount');
    if (cbNav) cbNav.textContent = String(metrics?.totalBatches ?? rows.length);
    if (callNav) callNav.textContent = String(callEligibleCount);
  }

  function resolveVoiceLangForState(stateName) {
    const norm = String(stateName || '').trim().toLowerCase();
    const matchedRule = (state.stateRules || []).find(r => String(r.state_name || '').trim().toLowerCase() === norm);
    if (matchedRule && matchedRule.language_code) return matchedRule.language_code;
    if (norm.includes('maharashtra')) return 'mr';
    if (norm.includes('gujarat')) return 'gu';
    if (['rajasthan', 'madhya pradesh', 'uttar pradesh', 'bihar', 'delhi', 'haryana'].some(s => norm.includes(s))) return 'hi';
    return document.getElementById('callSimLangSelect')?.value || 'en';
  }

  const VOICE_AGENTS = {
    mr: { name: 'Dograh Agent Priya (Marathi)', greet: 'नमस्कार, मी कंपनी डिस्पॅच टीममधून बोलतेय. तुमचे पार्सल मिळाले का?' },
    hi: { name: 'Dograh Agent Aarav (Hindi)', greet: 'नमस्ते, मैं डिस्पैच टीम से बात कर रहा हूँ। क्या आपका मटेरियल पहुँच गया है?' },
    gu: { name: 'Dograh Agent Kavya (Gujarati)', greet: 'નમસ્તે, હું ડિસ્પેચ ટીમમાંથી બોલું છું. તમારો માલ મળી ગયો છે?' },
    en: { name: 'Dograh Agent Rohan (English)', greet: 'Hello, calling from the Dispatch Callback desk regarding delivery confirmation.' }
  };

  function getCallEligibleRows() {
    const stFilter = document.getElementById('callFilterStatus')?.value || 'ALL_LOGS';
    const stateFilter = document.getElementById('callFilterState')?.value || 'ALL';
    const langFilter = document.getElementById('callFilterLang')?.value || 'ALL';
    const search = (document.getElementById('callSearchInput')?.value || '').trim().toLowerCase();

    if (stFilter === 'ELIGIBLE') {
      return (state.vendors || []).map(v => ({
        _kind: 'QUEUE',
        id: v.group_id || v.enterprise_name,
        group_id: v.group_id || null,
        rmf_code: v.rmf_code || '',
        enterprise_name: v.enterprise_name || 'Vendor',
        whatsapp_no: v.whatsapp_no || '',
        state: v.state || '',
        city: v.city || '',
        dispatch_nos: v.dispatch_nos || '',
        trigger_reason: String(v.status || 'NO_REPLY').toUpperCase(),
        language_code: resolveVoiceLangForState(v.state),
        call_status: v.last_call_status || 'QUEUED',
        call_disposition: v.last_call_disposition || '',
        ai_summary: v.last_call_summary || v.quoted_status_note || '',
        recording_url: v.last_call_recording_url || '',
        transcript_text: '',
        duration_sec: 0
      })).filter(r => {
        if (!['NO_REPLY', 'NO', 'PARTIAL_ISSUE'].includes(r.trigger_reason)) return false;
        if (stateFilter !== 'ALL' && r.state !== stateFilter) return false;
        if (langFilter !== 'ALL' && r.language_code !== langFilter) return false;
        if (search && ![r.enterprise_name, r.rmf_code, r.whatsapp_no, r.state, r.city, r.dispatch_nos].join(' ').toLowerCase().includes(search)) return false;
        return true;
      });
    }

    const logs = Array.isArray(state.callingLogs) ? state.callingLogs : [];
    return logs.map(c => ({ _kind: 'LOG', ...c })).filter(c => {
      if (stFilter === 'DISPATCH_ALERT' && c.trigger_reason !== 'DISPATCH_ALERT') return false;
      if (stFilter === 'COMPLETED' && c.call_status !== 'COMPLETED') return false;
      if (stFilter === 'INITIATED' && !['QUEUED', 'INITIATED'].includes(c.call_status)) return false;
      if (stFilter === 'NO_ANSWER' && c.call_disposition !== 'NO_ANSWER' && c.call_status !== 'NO_ANSWER') return false;
      if (stateFilter !== 'ALL' && String(c.state || '') !== stateFilter) return false;
      if (langFilter !== 'ALL' && String(c.language_code || '').toLowerCase() !== langFilter) return false;
      if (search && ![c.enterprise_name, c.rmf_code, c.whatsapp_no, c.workflow_run_name, c.ai_summary].join(' ').toLowerCase().includes(search)) return false;
      return true;
    });
  }

  async function loadCallingConfig() {
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/calling/config?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (!res.ok) return;
      const data = await res.json();
      const cfg = data.config;
      if (!cfg) return;
      if (cfg.baseUrl && document.getElementById('callDograhWebhookUrl')) {
        document.getElementById('callDograhWebhookUrl').value = cfg.baseUrl;
      }
      if (cfg.triggerUuid && document.getElementById('callDograhTriggerUuid')) {
        document.getElementById('callDograhTriggerUuid').value = cfg.triggerUuid;
      }
      if (cfg.endpointMode && document.getElementById('callDograhModeSelect')) {
        document.getElementById('callDograhModeSelect').value = cfg.endpointMode;
      }
      if (document.getElementById('callAutoNoReply')) {
        document.getElementById('callAutoNoReply').checked = Boolean(cfg.autoCallNoReply);
      }
      if (document.getElementById('callAutoZeroOrder')) {
        document.getElementById('callAutoZeroOrder').checked = Boolean(cfg.autoCallZeroOrder);
      }
      const keyBadge = document.getElementById('callApiKeyBadge');
      if (keyBadge) {
        keyBadge.className = `badge ${cfg.hasApiKey ? 'badge-yes' : 'badge-noreply'}`;
        keyBadge.textContent = cfg.hasApiKey ? `Server API Key Ready (${cfg.endpointMode})` : 'No DOGRAH_API_KEY (Simulator Safe)';
      }
      const topBadge = document.getElementById('callEngineStatusBadge');
      if (topBadge) {
        topBadge.innerHTML = `<span class="dot-live"></span> ${cfg.hasApiKey ? `Dograh Live (${esc(cfg.endpointMode)})` : 'Dograh Configured (Simulator Mode)'}`;
      }
    } catch {
      // Ignore if care-engine unavailable
    }
  }

  async function loadCallingLogs() {
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/calling/logs?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (res.ok) {
        const data = await res.json();
        state.callingLogs = Array.isArray(data.calls) ? data.calls : [];
        state.callingStats = data.stats || {};
      }
    } catch {
      state.callingLogs = state.callingLogs || [];
    }
    renderCallingDashboard();
  }

  async function enqueueCallingBatch(payload) {
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/calling/enqueue`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({ tenant_slug: state.config.tenantSlug, ...payload })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.detail || data.error || `Calling enqueue HTTP ${res.status}`, 'err');
        return null;
      }
      showToast(`Calling batch processed: ${data.initiatedCount ?? 0} initiated, ${data.failedCount ?? 0} failed (candidates: ${data.candidateCount ?? 0}).`, data.initiatedCount > 0 ? 'ok' : 'info');
      await loadCallingLogs();
      await refreshLiveDashboard();
      return data;
    } catch (err) {
      showToast(`Calling enqueue error: ${err.message}`, 'err');
      return null;
    }
  }

  function renderCallingDashboard() {
    const tbody = document.getElementById('callTableBody');
    if (!tbody) return;

    const allStates = [...new Set([
      ...(state.vendors || []).map(v => v.state),
      ...(state.callingLogs || []).map(c => c.state)
    ].filter(Boolean))].sort();
    populateFilterDropdown('callFilterState', allStates, document.getElementById('callFilterState')?.value || 'ALL', 'All States');

    const eligibleTotal = (state.vendors || []).filter(v => ['NO_REPLY', 'NO', 'PARTIAL_ISSUE'].includes(String(v.status || '').toUpperCase())).length;
    const stats = state.callingStats || {};
    const qEl = document.getElementById('callKpiQueued');
    const pEl = document.getElementById('callKpiPending');
    const cEl = document.getElementById('callKpiCompleted');
    const eEl = document.getElementById('callKpiEscalated');
    const lEl = document.getElementById('callKpiLanguages');
    const dEl = document.getElementById('callKpiAvgDur');
    if (qEl) qEl.textContent = String(eligibleTotal);
    if (pEl) pEl.textContent = String(stats.total_calls ?? (state.callingLogs || []).length);
    if (cEl) cEl.textContent = String(stats.completed_calls ?? 0);
    if (eEl) eEl.textContent = String(stats.escalated_calls ?? 0);
    if (lEl) lEl.textContent = String(stats.recordings_ready ?? 0);
    if (dEl) {
      const secs = Number(stats.avg_duration_sec || 0);
      dEl.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    }

    const rows = getCallEligibleRows();
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">No call logs or eligible batches match this filter. Switch filter to "Pending Callback Queue (Uncalled)" or click "Call No-Reply Batch".</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map(c => {
      const rowKey = c.id;
      const isActive = state.activeCallGroupId === rowKey ? 'ticket-row-active' : '';
      const dispTxt = c.call_disposition || c.call_status || 'QUEUED';
      const badgeCls = c.call_disposition === 'YES_ARRIVED' || c.call_disposition === 'ZERO_ORDER_REENGAGED'
        ? 'badge-yes'
        : (c.call_status === 'FAILED' || c.call_disposition === 'SHORTAGE_OR_DAMAGE' || c.call_disposition === 'COURIER_DELAY'
            ? 'badge-no'
            : (c.call_disposition === 'NO_ANSWER' ? 'badge-noreply' : 'badge-pending'));
      const runInfo = c.workflow_run_name || (c.workflow_run_id ? `Run #${c.workflow_run_id}` : 'Pending Run');
      const deptInfo = c.department_routed ? ` &rarr; ${c.department_routed}` : '';
      return `<tr class="${isActive}" data-call-key="${esc(rowKey)}" style="cursor:pointer;">
        <td><strong>${esc(c.enterprise_name || '-')}</strong><div class="muted">${esc(c.rmf_code || '')} &bull; ${esc(runInfo)}</div></td>
        <td><strong>${esc(c.state || 'Other')}</strong><div class="muted">Lang: ${esc(String(c.language_code || 'en').toUpperCase())} (${esc(c.provider || 'DOGRAH')})</div></td>
        <td><span class="badge badge-pending">${esc(c.trigger_reason || 'MANUAL')}</span><div class="muted">+${esc(c.whatsapp_no || 'Missing')}${esc(deptInfo)}</div></td>
        <td><span class="badge ${badgeCls}">${esc(dispTxt)}</span>${c.recording_url ? '<div class="muted">Audio Ready</div>' : ''}</td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('tr[data-call-key]').forEach(tr => {
      tr.addEventListener('click', () => {
        const match = rows.find(r => String(r.id) === tr.dataset.callKey);
        if (match) selectCallingRow(match);
      });
    });
  }

  function selectCallingRow(record) {
    state.activeCallGroupId = record.id;
    state.activeCallRecord = record;
    document.getElementById('callDetailEmpty')?.classList.add('hidden');
    document.getElementById('callDetailPanel')?.classList.remove('hidden');

    const lang = String(record.language_code || resolveVoiceLangForState(record.state)).toLowerCase();
    const agent = VOICE_AGENTS[lang] || VOICE_AGENTS.en;
    const titleEl = document.getElementById('callDetailTitle');
    const metaEl = document.getElementById('callDetailMeta');
    if (titleEl) titleEl.textContent = `${record.enterprise_name} (${record.rmf_code || '-'})`;
    if (metaEl) {
      metaEl.textContent =
        `+${record.whatsapp_no || 'N/A'} • ${[record.city, record.state].filter(Boolean).join(', ')} • ${agent.name} • ${record.workflow_run_name || 'Pending'}`;
    }

    const providerBadge = document.getElementById('callProviderBadge');
    const summaryEl = document.getElementById('callSummaryBox');
    const transcriptEl = document.getElementById('callTranscriptBox');
    const durEl = document.getElementById('callDurationChip');
    const audioEl = document.getElementById('callAudioPlayer');
    const audioStatus = document.getElementById('callAudioStatus');

    const badgeTxt = record.call_disposition || record.call_status || 'QUEUED';
    if (providerBadge) {
      providerBadge.className = `badge ${record.call_disposition === 'YES_ARRIVED' ? 'badge-yes' : (record.call_status === 'COMPLETED' ? 'badge-pending' : 'badge-noreply')}`;
      providerBadge.textContent = badgeTxt;
    }
    if (summaryEl) {
      summaryEl.textContent = record.ai_summary || record.quoted_status_note || `Ready for Dograh (${lang.toUpperCase()}) voice call.`;
    }
    if (durEl) {
      const secs = Number(record.duration_sec || 0);
      durEl.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    }

    if (audioEl && audioStatus) {
      if (record._kind === 'LOG' && record.recording_url) {
        audioStatus.textContent = 'Dograh call recording stream ready:';
        audioEl.src = `${state.config.gatewayUrl}/api/system/calling/recording/${encodeURIComponent(record.id)}?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`;
        audioEl.classList.remove('hidden');
      } else {
        audioEl.removeAttribute('src');
        audioEl.classList.add('hidden');
        audioStatus.textContent = record._kind === 'LOG'
          ? 'No audio recording URL attached yet. Click "Sync Status & Recording from Dograh" after call completion.'
          : 'Not dialed yet. Click "Execute Call Flow" to initiate this call via Dograh / Simulator.';
      }
    }

    if (transcriptEl) {
      if (record.transcript_text) {
        const lines = String(record.transcript_text).split(/\r?\n/).filter(Boolean);
        transcriptEl.innerHTML = lines.map(line => `<div class="timeline-item"><div>${esc(line)}</div></div>`).join('');
      } else {
        transcriptEl.innerHTML = `<div class="timeline-item">
          <div class="timeline-meta"><strong>${esc(agent.name)} (Planned Greeting)</strong><span>${esc(lang.toUpperCase())}</span></div>
          <div>${esc(agent.greet)}</div>
        </div>`;
      }
    }
    renderCallingDashboard();
  }

  document.getElementById('callConfigToggleBtn')?.addEventListener('click', () => {
    document.getElementById('callDograhPanel')?.classList.toggle('hidden');
  });
  document.getElementById('callDograhSaveBtn')?.addEventListener('click', async () => {
    const baseUrl = document.getElementById('callDograhWebhookUrl')?.value.trim();
    const triggerUuid = document.getElementById('callDograhTriggerUuid')?.value.trim();
    const endpointMode = document.getElementById('callDograhModeSelect')?.value || 'test';
    const autoCallNoReply = document.getElementById('callAutoNoReply')?.checked || false;
    const autoCallZeroOrder = document.getElementById('callAutoZeroOrder')?.checked || false;
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/calling/config`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: state.config.tenantSlug,
          dograh_base_url: baseUrl || undefined,
          dograh_trigger_uuid: triggerUuid || undefined,
          dograh_endpoint_mode: endpointMode,
          auto_call_no_reply: autoCallNoReply,
          auto_call_zero_order: autoCallZeroOrder
        })
      });
      if (res.ok) {
        showToast('Saved Dograh configuration cleanly.', 'ok');
        await loadCallingConfig();
      } else {
        showToast(`Failed to save Dograh config (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`Config save error: ${err.message}`, 'err');
    }
  });

  document.getElementById('callSimBtn')?.addEventListener('click', async () => {
    const rec = state.activeCallRecord;
    if (!rec) {
      showToast('Select a call record or pending vendor first.', 'err');
      return;
    }
    const outcome = document.getElementById('callSimOutcomeSelect')?.value || 'YES_ARRIVED';
    if (rec._kind === 'LOG') {
      try {
        const qs = new URLSearchParams({ tenant_slug: state.config.tenantSlug, simulate_outcome: outcome });
        const res = await fetch(`${state.config.gatewayUrl}/api/system/calling/runs/${encodeURIComponent(rec.id)}/sync?${qs.toString()}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: gatewayHeaders(false)
        });
        const data = await res.json();
        if (res.ok && data.callLog) {
          showToast(`Call finalized: ${data.callLog.call_disposition}${data.departmentRouted ? ' -> ' + data.departmentRouted : ''}`, 'ok');
          await loadCallingLogs();
          await refreshLiveDashboard();
          selectCallingRow({ _kind: 'LOG', ...data.callLog });
        } else {
          showToast(data.detail || `Call sync failed (HTTP ${res.status})`, 'err');
        }
      } catch (err) {
        showToast(`Call sync error: ${err.message}`, 'err');
      }
      return;
    }

    const out = await enqueueCallingBatch({
      mode: rec.group_id ? 'SELECTED_GROUPS' : 'SINGLE_VENDOR',
      group_ids: rec.group_id ? [rec.group_id] : [],
      rmf_code: rec.rmf_code,
      enterprise_name: rec.enterprise_name,
      whatsapp_no: rec.whatsapp_no,
      state: rec.state,
      city: rec.city,
      simulate_outcome: outcome
    });
    if (out?.calls?.[0]) {
      selectCallingRow({ _kind: 'LOG', ...out.calls[0] });
    }
  });

  document.getElementById('callSyncRunBtn')?.addEventListener('click', async () => {
    const rec = state.activeCallRecord;
    if (!rec || rec._kind !== 'LOG') {
      showToast('Select a logged Dograh call record to sync.', 'err');
      return;
    }
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/calling/runs/${encodeURIComponent(rec.id)}/sync?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { method: 'POST', credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      const data = await res.json();
      if (res.ok && data.callLog) {
        showToast(`Synced Dograh Run: ${data.callLog.call_status} (${data.callLog.call_disposition || '-'})`, 'ok');
        await loadCallingLogs();
        await refreshLiveDashboard();
        selectCallingRow({ _kind: 'LOG', ...data.callLog });
      } else {
        showToast(data.detail || data.error || `Sync failed (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`Sync failed: ${err.message}`, 'err');
    }
  });

  document.getElementById('callPlayPreviewBtn')?.addEventListener('click', () => {
    const summaryText = document.getElementById('callSummaryBox')?.textContent || 'Dograh voice agent ready.';
    showToast(`Summary: ${summaryText.slice(0, 110)}`, 'info');
  });

  document.getElementById('callRunQueueBtn')?.addEventListener('click', async () => {
    await enqueueCallingBatch({ mode: 'NO_REPLY_CALLBACK', limit: 20 });
  });

  document.getElementById('callRunDispatchBatchBtn')?.addEventListener('click', async () => {
    await enqueueCallingBatch({ mode: 'DISPATCH_ALERT', limit: 50 });
  });

  document.getElementById('callRunZeroOrderBtn')?.addEventListener('click', async () => {
    await enqueueCallingBatch({ mode: 'ZERO_ORDER_15D', days_back: 15, limit: 20 });
  });

  document.getElementById('callEscalateCareBtn')?.addEventListener('click', async () => {
    const vendor = state.activeCallRecord;
    if (!vendor) return;
    const message = vendor.ai_summary || vendor.transcript_text || `Voice call concern raised for ${vendor.enterprise_name}`;
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/care/triage`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: state.config.tenantSlug,
          group_id: vendor.group_id || undefined,
          call_log_id: vendor._kind === 'LOG' ? vendor.id : undefined,
          rmf_code: vendor.rmf_code,
          enterprise_name: vendor.enterprise_name,
          whatsapp_no: vendor.whatsapp_no,
          state: vendor.state,
          city: vendor.city,
          source_channel: 'CALLING_SUMMARY',
          message_text: message
        })
      });
      if (res.ok) {
        showToast(`Created Customer Care ticket for ${vendor.enterprise_name}!`, 'ok');
        await loadCallingLogs();
        await loadCareTickets();
      } else {
        showToast(`Care escalation HTTP ${res.status}`, 'err');
      }
    } catch (err) {
      showToast(`Escalation failed: ${err.message}`, 'err');
    }
  });

  document.getElementById('callMarkResolvedBtn')?.addEventListener('click', async () => {
    const vendor = state.activeCallRecord;
    if (!vendor || !vendor.whatsapp_no) {
      showToast('Vendor phone required to sync CB-03 YES confirmation.', 'err');
      return;
    }
    await triggerSimulatedButtonReply(vendor.whatsapp_no, '1', 'CB_YES', null);
    await loadCallingLogs();
  });

  document.getElementById('callExportXlsxBtn')?.addEventListener('click', () => {
    const rows = getCallEligibleRows();
    if (!rows.length) {
      showToast('No Calling Agent rows to export.', 'info');
      return;
    }
    const headers = ['Run Name', 'RMF Code', 'Franchisee', 'WhatsApp', 'State', 'City', 'Voice Lang', 'Reason', 'Status', 'Disposition', 'Department Routed', 'AI Summary', 'Transcript'];
    const dataRows = rows.map(v => [
      v.workflow_run_name || '', v.rmf_code || '', v.enterprise_name || '', v.whatsapp_no || '', v.state || '', v.city || '',
      v.language_code || 'en', v.trigger_reason || '', v.call_status || '', v.call_disposition || '', v.department_routed || '',
      v.ai_summary || '', v.transcript_text || ''
    ]);
    const blob = window.CBXlsxExport.buildXlsxBlob([{ name: 'Calling Agent Report', headers, rows: dataRows }]);
    triggerBlobDownload(blob, `cb-calling-agent-report-${new Date().toISOString().slice(0, 10)}.xlsx`);
    showToast(`Exported ${dataRows.length} Calling Agent rows!`, 'ok');
  });

  ['callFilterStatus', 'callFilterState', 'callFilterLang'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', renderCallingDashboard);
  });
  document.getElementById('callSearchInput')?.addEventListener('input', renderCallingDashboard);
  document.getElementById('callRefreshBtn')?.addEventListener('click', async () => {
    await refreshLiveDashboard();
    await loadCallingLogs();
  });

  // ---------- Vendor Detail Drawer (Line Items, Phone Fix, Calls & Audit) ----------
  const vendorDrawerModal = document.getElementById('vendorDrawerModal');
  async function openVendorDrawer(groupId) {
    if (!vendorDrawerModal) return;
    state.activeDrawerGroupId = groupId;
    vendorDrawerModal.classList.remove('hidden');
    document.getElementById('vdTitle').textContent = 'Loading Vendor Dispatch...';
    document.getElementById('vdItemsBody').innerHTML = '<tr><td colspan="5" class="empty-cell">Loading...</td></tr>';
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/groups/${encodeURIComponent(groupId)}/detail?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showToast(data.error || `Failed to load vendor detail (HTTP ${res.status})`, 'err');
        return;
      }
      const g = data.group || {};
      document.getElementById('vdTitle').textContent = `${g.enterprise_name || 'Vendor'} (${g.rmf_code || '-'})`;
      document.getElementById('vdMeta').textContent = `${g.billing_date_fmt || ''} • ${[g.city, g.state].filter(Boolean).join(', ')} • Docs: ${g.dispatch_nos || '-'}`;
      document.getElementById('vdPhoneInput').value = g.whatsapp_no || '';
      document.getElementById('vdStatusSelect').value = g.status || 'PENDING';
      document.getElementById('vdStatusNoteInput').value = g.quoted_status_note || '';

      const items = Array.isArray(data.items) ? data.items : [];
      document.getElementById('vdItemsBody').innerHTML = items.length
        ? items.map(it => `<tr>
            <td>${esc(it.invoice_no || '-')}</td>
            <td>${esc(it.product_name || '-')}</td>
            <td>${esc(it.qty ?? 0)}</td>
            <td>₹${Number(it.total_amount || 0).toFixed(2)}</td>
            <td>${esc(it.item_status || 'PENDING')}</td>
          </tr>`).join('')
        : '<tr><td colspan="5" class="empty-cell">No line items recorded.</td></tr>';

      const calls = Array.isArray(data.calls) ? data.calls : [];
      document.getElementById('vdCallsBody').innerHTML = calls.length
        ? calls.map(c => `<div class="timeline-item">
            <div class="timeline-meta"><strong>${esc(c.trigger_reason || 'CALL')} (${esc(c.language_code || 'en')})</strong><span>${esc(c.call_status || '')} • ${esc(c.call_disposition || '-')}</span></div>
            <div>${esc(c.ai_summary || c.error_message || '-')}</div>
            ${c.recording_url ? `<audio controls style="width:100%;margin-top:6px;" src="${state.config.gatewayUrl}/api/system/calling/recording/${encodeURIComponent(c.id)}?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}"></audio>` : ''}
          </div>`).join('')
        : '<div class="muted">No Dograh calls logged for this batch yet.</div>';

      const msgs = Array.isArray(data.messages) ? data.messages : [];
      const tkts = Array.isArray(data.tickets) ? data.tickets : [];
      const combined = [
        ...tkts.map(t => `<div class="timeline-item"><div class="timeline-meta"><strong>Ticket ${esc(t.ticket_number)} [${esc(t.department)}]</strong><span>${esc(t.status)}</span></div><div>${esc(t.ai_summary || '-')}</div></div>`),
        ...msgs.map(m => `<div class="timeline-item"><div class="timeline-meta"><strong>${esc(m.direction)} (${esc(m.stage || '')})</strong><span>${esc(m.delivery_status || m.parsed_intent || '')}</span></div><div>${esc(m.message_body || '')}</div></div>`),
      ];
      document.getElementById('vdMessagesBody').innerHTML = combined.length ? combined.join('') : '<div class="muted">No WhatsApp messages logged yet.</div>';
    } catch (err) {
      showToast(`Detail load error: ${err.message}`, 'err');
    }
  }

  document.getElementById('vdCloseBtn')?.addEventListener('click', () => vendorDrawerModal?.classList.add('hidden'));
  document.getElementById('vdSavePhoneBtn')?.addEventListener('click', async () => {
    const gid = state.activeDrawerGroupId;
    const phone = document.getElementById('vdPhoneInput')?.value.trim();
    if (!gid || !phone) return;
    const res = await fetch(`${state.config.gatewayUrl}/api/system/groups/${encodeURIComponent(gid)}/phone`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: gatewayHeaders(true),
      body: JSON.stringify({ tenant_slug: state.config.tenantSlug, whatsapp_no: phone })
    });
    const d = await res.json();
    if (res.ok && d.ok) {
      showToast('Vendor phone saved & synced to directory!', 'ok');
      await refreshLiveDashboard();
      await openVendorDrawer(gid);
    } else {
      showToast(d.error || 'Failed to update phone', 'err');
    }
  });
  document.getElementById('vdSaveStatusBtn')?.addEventListener('click', async () => {
    const gid = state.activeDrawerGroupId;
    const status = document.getElementById('vdStatusSelect')?.value;
    const note = document.getElementById('vdStatusNoteInput')?.value.trim();
    if (!gid) return;
    const res = await fetch(`${state.config.gatewayUrl}/api/system/groups/${encodeURIComponent(gid)}/status`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: gatewayHeaders(true),
      body: JSON.stringify({ tenant_slug: state.config.tenantSlug, status, note })
    });
    const d = await res.json();
    if (res.ok && d.ok) {
      showToast(`Updated batch status to ${status}`, 'ok');
      await refreshLiveDashboard();
      await openVendorDrawer(gid);
    } else {
      showToast(d.error || 'Status update failed', 'err');
    }
  });
  document.getElementById('vdSendFollowupBtn')?.addEventListener('click', async () => {
    if (state.activeDrawerGroupId) {
      await triggerSingleFollowUp(state.activeDrawerGroupId, document.getElementById('vdTitle')?.textContent || 'Vendor', document.getElementById('vdSendFollowupBtn'));
    }
  });
  document.getElementById('vdCallNowBtn')?.addEventListener('click', async () => {
    if (state.activeDrawerGroupId) {
      await enqueueCallingBatch({ mode: 'SELECTED_GROUPS', group_ids: [state.activeDrawerGroupId] });
      await openVendorDrawer(state.activeDrawerGroupId);
    }
  });

  // ---------- FAQ Chatbot Knowledge Base & Tester ----------
  async function loadFaqs() {
    const tbody = document.getElementById('faqTableBody');
    if (!tbody) return;
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/faqs?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}&include_inactive=true`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (!res.ok) {
        tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">FAQ service unavailable.</td></tr>';
        return;
      }
      const data = await res.json();
      const faqs = Array.isArray(data.faqs) ? data.faqs : [];
      if (!faqs.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No FAQs added yet. Create your first WhatsApp auto-answer on the left!</td></tr>';
        return;
      }
      tbody.innerHTML = faqs.map(f => `<tr>
        <td><strong>${esc(f.category)}</strong><div class="muted">${esc(f.language_code)}</div></td>
        <td><strong>${esc(f.question)}</strong><div class="muted">${esc((f.keywords || []).join(', '))}</div></td>
        <td>${esc(f.answer_text)}</td>
        <td class="tabular">${esc(f.hit_count ?? 0)}</td>
        <td><button type="button" class="btn btn-ghost btn-sm faq-del-btn" data-id="${esc(f.id)}">Delete</button></td>
      </tr>`).join('');
      tbody.querySelectorAll('.faq-del-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const dRes = await fetch(
            `${state.config.gatewayUrl}/api/system/faqs/${encodeURIComponent(btn.dataset.id)}?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
            { method: 'DELETE', credentials: 'same-origin', headers: gatewayHeaders(false) }
          );
          if (dRes.ok) { showToast('FAQ deleted.', 'ok'); await loadFaqs(); }
        });
      });
    } catch {
      tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">Could not load FAQs.</td></tr>';
    }
  }

  document.getElementById('faqRefreshBtn')?.addEventListener('click', loadFaqs);
  document.getElementById('faqResetFormBtn')?.addEventListener('click', () => {
    document.getElementById('faqEditId').value = '';
    document.getElementById('faqQuestion').value = '';
    document.getElementById('faqKeywords').value = '';
    document.getElementById('faqAnswer').value = '';
  });
  document.getElementById('faqSaveBtn')?.addEventListener('click', async () => {
    const question = document.getElementById('faqQuestion')?.value.trim();
    const answerText = document.getElementById('faqAnswer')?.value.trim();
    const keywords = (document.getElementById('faqKeywords')?.value || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!question || !answerText) {
      showToast('Question and Answer are required.', 'err');
      return;
    }
    const res = await fetch(`${state.config.gatewayUrl}/api/system/faqs`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: gatewayHeaders(true),
      body: JSON.stringify({
        tenant_slug: state.config.tenantSlug,
        id: document.getElementById('faqEditId')?.value || null,
        category: document.getElementById('faqCategory')?.value || 'GENERAL',
        language_code: document.getElementById('faqLang')?.value || 'en',
        question,
        keywords,
        answer_text: answerText,
        is_active: true
      })
    });
    const d = await res.json();
    if (res.ok && d.ok) {
      showToast('FAQ saved to Chatbot Knowledge Base!', 'ok');
      document.getElementById('faqQuestion').value = '';
      document.getElementById('faqKeywords').value = '';
      document.getElementById('faqAnswer').value = '';
      await loadFaqs();
    } else {
      showToast(d.detail || d.error || 'FAQ save failed', 'err');
    }
  });
  document.getElementById('faqTestBtn')?.addEventListener('click', async () => {
    const msg = document.getElementById('faqTestInput')?.value.trim();
    const phone = document.getElementById('faqTestPhone')?.value.trim();
    const out = document.getElementById('faqTestOut');
    if (!msg) return;
    if (out) { out.classList.remove('hidden'); out.textContent = 'Running 2-tier Chatbot...'; }
    const res = await fetch(`${state.config.gatewayUrl}/api/system/chatbot`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: gatewayHeaders(true),
      body: JSON.stringify({
        tenant_slug: state.config.tenantSlug,
        whatsapp_no: phone || null,
        message_text: msg,
        notify_department: false
      })
    });
    const d = await res.json();
    if (out) out.textContent = JSON.stringify(d, null, 2);
  });

  // ---------- Team Logins RBAC Admin CRUD (SUPER_ADMIN only) ----------
  async function loadUsers() {
    const tbody = document.getElementById('usrTableBody');
    if (!tbody) return;
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/users?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (!res.ok) return;
      const data = await res.json();
      const users = Array.isArray(data.users) ? data.users : [];
      if (!users.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No department logins created yet.</td></tr>';
        return;
      }
      tbody.innerHTML = users.map(u => `<tr>
        <td><code>${esc(u.username)}</code></td>
        <td>${esc(u.full_name)}</td>
        <td><span class="badge badge-yes">${esc(u.role)}</span> <span class="muted">${esc(u.assigned_department || 'ALL')}</span></td>
        <td>${u.allowed_states?.length ? esc(u.allowed_states.join(', ')) : '<span class="muted">ALL States</span>'}</td>
        <td class="muted">${u.last_login_at ? esc(String(u.last_login_at).slice(0, 16).replace('T', ' ')) : 'Never'}</td>
        <td><button type="button" class="btn btn-ghost btn-sm usr-del-btn" data-id="${esc(u.id)}">Delete</button></td>
      </tr>`).join('');
      tbody.querySelectorAll('.usr-del-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const dRes = await fetch(
            `${state.config.gatewayUrl}/api/system/users/${encodeURIComponent(btn.dataset.id)}?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
            { method: 'DELETE', credentials: 'same-origin', headers: gatewayHeaders(false) }
          );
          if (dRes.ok) { showToast('Login removed.', 'ok'); await loadUsers(); }
        });
      });
    } catch {
      // Ignore if non-admin
    }
  }
  document.getElementById('usersRefreshBtn')?.addEventListener('click', loadUsers);
  document.getElementById('usrSaveBtn')?.addEventListener('click', async () => {
    const username = document.getElementById('usrUsername')?.value.trim();
    const fullName = document.getElementById('usrFullName')?.value.trim();
    const password = document.getElementById('usrPassword')?.value || '';
    const role = document.getElementById('usrRole')?.value || 'CALLBACK_OPERATOR';
    const assignedDept = document.getElementById('usrDept')?.value || 'ALL';
    const allowedStates = document.getElementById('usrAllowedStates')?.value.trim() || '';
    if (!username) {
      showToast('Enter a login username (e.g. callback_mh).', 'err');
      return;
    }
    const res = await fetch(`${state.config.gatewayUrl}/api/system/users`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: gatewayHeaders(true),
      body: JSON.stringify({
        tenant_slug: state.config.tenantSlug,
        username,
        full_name: fullName || username,
        ...(password ? { password } : {}),
        role,
        assigned_department: assignedDept,
        allowed_states: allowedStates
      })
    });
    const d = await res.json();
    if (res.ok && d.ok) {
      showToast(`Saved login "${username}" (${role})!`, 'ok');
      document.getElementById('usrPassword').value = '';
      await loadUsers();
    } else {
      showToast(d.error || 'User save failed', 'err');
    }
  });

  // ---------- Module 3: Payment Collection & Accounts Portal ----------
  function formatInr(val) {
    const n = Number(val || 0);
    return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  }

  function paymentStatusBadgeClass(st) {
    const s = String(st || '').toUpperCase();
    if (s === 'PAID') return 'badge-yes';
    if (s === 'DISPUTED' || s === 'OVERDUE') return 'badge-no';
    if (s === 'ALREADY_PAID_CLAIMED' || s === 'PTP_PROMISED') return 'badge-noreply';
    return 'badge-pending';
  }

  async function loadPaymentConfig() {
    if (!document.getElementById('payCfgSaveBtn')) return;
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/payments/config?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (!res.ok) return;
      const d = await res.json();
      const cfg = d.config || {};
      if (document.getElementById('payCfgAutoWa')) document.getElementById('payCfgAutoWa').checked = Boolean(cfg.autoWaOnPaid);
      if (document.getElementById('payCfgAutoCall')) document.getElementById('payCfgAutoCall').checked = Boolean(cfg.autoCallOnUnpaid);
      if (document.getElementById('payCfgTemplateName') && cfg.paymentPaidTemplateName) {
        document.getElementById('payCfgTemplateName').value = cfg.paymentPaidTemplateName;
      }
      if (document.getElementById('payCfgMsgTemplate') && cfg.paymentPaidMessageTemplate) {
        document.getElementById('payCfgMsgTemplate').value = cfg.paymentPaidMessageTemplate;
      }
    } catch {
      // Ignore standalone error
    }
  }

  document.getElementById('payCfgSaveBtn')?.addEventListener('click', async () => {
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/payments/config`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: state.config.tenantSlug,
          auto_wa_on_paid: Boolean(document.getElementById('payCfgAutoWa')?.checked),
          auto_call_on_unpaid: Boolean(document.getElementById('payCfgAutoCall')?.checked),
          payment_paid_template_name: document.getElementById('payCfgTemplateName')?.value.trim() || undefined,
          payment_paid_message_template: document.getElementById('payCfgMsgTemplate')?.value.trim() || undefined
        })
      });
      if (res.ok) {
        showToast('Saved Payment automation rules!', 'ok');
        await loadPaymentConfig();
      } else {
        showToast(`Failed to save payment config (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`Payment config save error: ${err.message}`, 'err');
    }
  });

  async function loadPaymentInvoices() {
    const tbody = document.getElementById('payLedgerTableBody');
    if (!tbody) return;
    try {
      const qs = new URLSearchParams({
        tenant_slug: state.config.tenantSlug,
        status: document.getElementById('payFilterStatus')?.value || 'ALL',
        call_status: document.getElementById('payFilterCallStatus')?.value || 'ALL',
        ptp_filter: document.getElementById('payFilterPtp')?.value || 'ALL',
        state: document.getElementById('payFilterState')?.value || 'ALL',
        search: document.getElementById('paySearchInput')?.value.trim() || '',
        limit: '300'
      });
      const uploadId = document.getElementById('payFilterUpload')?.value || '';
      if (uploadId) qs.set('upload_id', uploadId);

      const res = await fetch(`${state.config.gatewayUrl}/api/system/payments/invoices?${qs.toString()}`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (!res.ok) {
        tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">Payment service unavailable (HTTP ${res.status}).</td></tr>`;
        return;
      }
      const data = await res.json();
      state.paymentInvoices = Array.isArray(data.invoices) ? data.invoices : [];
      state.paymentKpis = data.kpis || {};
      state.paymentUploads = Array.isArray(data.uploads) ? data.uploads : [];
      renderPaymentDashboard();
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">Failed to load payments: ${esc(err.message)}</td></tr>`;
    }
  }

  function renderPaymentDashboard() {
    const tbody = document.getElementById('payLedgerTableBody');
    if (!tbody) return;
    const k = state.paymentKpis || {};
    const setTxt = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(val ?? '-');
    };
    setTxt('payKpiTotal', k.total_invoices ?? state.paymentInvoices.length);
    setTxt('payKpiPaid', k.paid_count ?? 0);
    setTxt('payKpiPendingAmt', formatInr(k.pending_amount ?? 0));
    setTxt('payKpiUnpaidCnt', k.unpaid_count ?? 0);
    setTxt('payKpiWaSent', k.wa_notified_count ?? 0);
    setTxt('payKpiPtp', k.ptp_count ?? 0);
    setTxt('payKpiPtpToday', k.ptp_due_today ?? 0);
    setTxt('payKpiDisputed', k.disputed_count ?? 0);
    setTxt('payKpiUtr', k.utr_claimed_count ?? 0);
    setTxt('navPayUnpaidCount', k.unpaid_count ?? 0);

    const states = [...new Set(state.paymentInvoices.map(r => r.state).filter(Boolean))].sort();
    populateFilterDropdown('payFilterState', states, document.getElementById('payFilterState')?.value || 'ALL', 'All States');
    populateFilterDropdown('payRepStateFilter', states, document.getElementById('payRepStateFilter')?.value || 'ALL', 'All States');

    const upSel = document.getElementById('payFilterUpload');
    if (upSel && state.paymentUploads.length) {
      const prev = upSel.value;
      upSel.innerHTML = ['<option value="">All Excel Batches</option>'].concat(
        state.paymentUploads.map(u => `<option value="${esc(u.id)}">${esc(u.filename)} (${u.total_rows || 0})</option>`)
      ).join('');
      upSel.value = state.paymentUploads.some(u => String(u.id) === prev) ? prev : '';
    }

    if (!state.paymentInvoices.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">No payment invoices match this filter. Upload a Payment Excel sheet to start!</td></tr>';
      return;
    }

    tbody.innerHTML = state.paymentInvoices.map(inv => {
      const isAct = state.activePaymentInvoice && String(state.activePaymentInvoice.id) === String(inv.id) ? 'ticket-row-active' : '';
      const waCls = inv.wa_paid_notify_status === 'SENT' ? 'badge-yes' : (inv.wa_paid_notify_status === 'FAILED' ? 'badge-no' : 'badge-noreply');
      const ptpTxt = inv.promise_to_pay_date ? `PTP: ${String(inv.promise_to_pay_date).slice(0, 10)}` : '';
      const utrTxt = inv.collected_utr ? `UTR: ${inv.collected_utr}` : '';
      const infoBits = [ptpTxt, utrTxt, inv.care_ticket_number ? `Ticket: ${inv.care_ticket_number}` : ''].filter(Boolean).join(' • ');
      return `<tr class="${isAct}" data-pay-id="${esc(inv.id)}" style="cursor:pointer;">
        <td><strong>${esc(inv.enterprise_name || '-')}</strong><div class="muted">${esc(inv.invoice_no || '-')} &bull; ${esc(inv.rmf_code || '')}</div><div class="muted">${esc([inv.city, inv.state].filter(Boolean).join(', ') || 'Location N/A')}</div></td>
        <td><strong>${formatInr(inv.invoice_amount)}</strong><div class="muted">Pending: ${formatInr(inv.pending_amount)}</div></td>
        <td><span class="badge ${paymentStatusBadgeClass(inv.current_status)}">${esc(inv.current_status)}</span><div style="margin-top:4px;"><span class="badge ${waCls}">WA: ${esc(inv.wa_paid_notify_status || 'PENDING')}</span></div></td>
        <td><span class="badge badge-pending">${esc(inv.call_outcome || inv.call_status || 'NONE')}</span><div class="muted">${esc(infoBits || (inv.whatsapp_no ? '+' + inv.whatsapp_no : 'No phone'))}</div></td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('tr[data-pay-id]').forEach(tr => {
      tr.addEventListener('click', () => {
        const match = state.paymentInvoices.find(x => String(x.id) === tr.dataset.payId);
        if (match) selectPaymentInvoice(match);
      });
    });
  }

  function selectPaymentInvoice(inv) {
    state.activePaymentInvoice = inv;
    document.getElementById('payDetailEmpty')?.classList.add('hidden');
    document.getElementById('payDetailPanel')?.classList.remove('hidden');

    const titleEl = document.getElementById('payDetTitle');
    const metaEl = document.getElementById('payDetMeta');
    const badgeEl = document.getElementById('payDetStatusBadge');
    const amtEl = document.getElementById('payDetAmounts');
    const callSumEl = document.getElementById('payDetCallSummary');
    const audioEl = document.getElementById('payDetAudioPlayer');
    const audioStatusEl = document.getElementById('payDetAudioStatus');
    const durEl = document.getElementById('payDetDurChip');
    const transEl = document.getElementById('payDetTranscript');

    if (titleEl) titleEl.textContent = `${inv.enterprise_name} — ${inv.invoice_no}`;
    if (metaEl) metaEl.textContent = `RMF: ${inv.rmf_code || '-'} • +${inv.whatsapp_no || 'N/A'} • ${[inv.city, inv.state].filter(Boolean).join(', ')}`;
    if (badgeEl) {
      badgeEl.className = `badge ${paymentStatusBadgeClass(inv.current_status)}`;
      badgeEl.textContent = inv.current_status || 'UNPAID';
    }
    if (amtEl) {
      amtEl.textContent = `Invoice: ${formatInr(inv.invoice_amount)} | Paid: ${formatInr(inv.paid_amount)} | Pending: ${formatInr(inv.pending_amount)} | Due: ${inv.due_date ? String(inv.due_date).slice(0, 10) : '-'} | WA: ${inv.wa_paid_notify_status || 'PENDING'}`;
    }
    if (callSumEl) {
      callSumEl.textContent = inv.call_ai_summary || inv.vendor_remark || (inv.call_outcome ? `Outcome: ${inv.call_outcome}` : 'No Dograh payment call logged yet.');
    }
    if (durEl) {
      const secs = Number(inv.call_duration_sec || 0);
      durEl.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    }
    if (audioEl && audioStatusEl) {
      if (inv.call_log_id && inv.recording_url) {
        audioStatusEl.textContent = 'Dograh call audio ready:';
        audioEl.src = `${state.config.gatewayUrl}/api/system/calling/recording/${encodeURIComponent(inv.call_log_id)}?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`;
        audioEl.classList.remove('hidden');
      } else {
        audioEl.removeAttribute('src');
        audioEl.classList.add('hidden');
        audioStatusEl.textContent = inv.call_log_id ? 'No audio URL yet. Click Sync Dograh.' : 'No voice call placed yet.';
      }
    }
    if (transEl) {
      if (inv.transcript_text) {
        transEl.innerHTML = String(inv.transcript_text).split(/\r?\n/).filter(Boolean).map(l => `<div class="timeline-item"><div>${esc(l)}</div></div>`).join('');
      } else {
        transEl.innerHTML = `<div class="timeline-item"><div class="muted">${inv.care_ticket_number ? `Linked Care Ticket: ${esc(inv.care_ticket_number)} (${esc(inv.care_ticket_status || 'OPEN')})` : 'Transcript will appear after Dograh call completes or is simulated.'}</div></div>`;
      }
    }

    if (document.getElementById('payEditStatus')) document.getElementById('payEditStatus').value = inv.current_status || 'UNPAID';
    if (document.getElementById('payEditPtpDate')) document.getElementById('payEditPtpDate').value = inv.promise_to_pay_date ? String(inv.promise_to_pay_date).slice(0, 10) : '';
    if (document.getElementById('payEditUtr')) document.getElementById('payEditUtr').value = inv.collected_utr || '';
    if (document.getElementById('payEditPaidAmt')) document.getElementById('payEditPaidAmt').value = String(inv.paid_amount ?? 0);
    if (document.getElementById('payEditPendingAmt')) document.getElementById('payEditPendingAmt').value = String(inv.pending_amount ?? 0);
    if (document.getElementById('payEditRemark')) document.getElementById('payEditRemark').value = inv.vendor_remark || '';
    renderPaymentDashboard();
  }

  ['payFilterStatus', 'payFilterCallStatus', 'payFilterPtp', 'payFilterState', 'payFilterUpload'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', loadPaymentInvoices);
  });
  document.getElementById('paySearchInput')?.addEventListener('input', loadPaymentInvoices);
  document.getElementById('payRefreshBtn')?.addEventListener('click', loadPaymentInvoices);

  async function notifyPaidInvoices(invoiceIds = [], onlyUnsent = true) {
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/payments/notify-paid`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({ tenant_slug: state.config.tenantSlug, invoice_ids: invoiceIds, only_unsent: onlyUnsent, limit: 250 })
      });
      const d = await res.json();
      if (!res.ok) {
        showToast(d.detail || d.error || `WhatsApp notify failed (HTTP ${res.status})`, 'err');
        return;
      }
      showToast(`Paid WhatsApp confirmations: ${d.sentCount ?? 0} sent, ${d.failedCount ?? 0} failed.`, d.sentCount > 0 ? 'ok' : 'info');
      await loadPaymentInvoices();
    } catch (err) {
      showToast(`Paid WhatsApp notify error: ${err.message}`, 'err');
    }
  }

  async function enqueuePaymentCalls(payload = {}) {
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/payments/enqueue-calls`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({ tenant_slug: state.config.tenantSlug, ...payload })
      });
      const d = await res.json();
      if (!res.ok) {
        showToast(d.detail || d.error || `Payment calling failed (HTTP ${res.status})`, 'err');
        return null;
      }
      showToast(`Unpaid Dograh calls: ${d.initiatedCount ?? 0} initiated, ${d.failedCount ?? 0} failed.`, d.initiatedCount > 0 ? 'ok' : 'info');
      await loadPaymentInvoices();
      return d;
    } catch (err) {
      showToast(`Payment call enqueue error: ${err.message}`, 'err');
      return null;
    }
  }

  document.getElementById('payNotifyPaidBatchBtn')?.addEventListener('click', () => notifyPaidInvoices([], true));
  document.getElementById('payCallUnpaidBatchBtn')?.addEventListener('click', () => enqueuePaymentCalls({
    state_filter: document.getElementById('payFilterState')?.value || 'ALL',
    limit: 50
  }));

  document.getElementById('paySingleWaBtn')?.addEventListener('click', async () => {
    const inv = state.activePaymentInvoice;
    if (!inv) return;
    await notifyPaidInvoices([inv.id], false);
  });

  document.getElementById('paySingleCallBtn')?.addEventListener('click', async () => {
    const inv = state.activePaymentInvoice;
    if (!inv) return;
    await enqueuePaymentCalls({ invoice_ids: [inv.id], limit: 1 });
  });

  document.getElementById('paySingleSimBtn')?.addEventListener('click', async () => {
    const inv = state.activePaymentInvoice;
    if (!inv) return;
    const simOutcome = document.getElementById('paySingleSimOutcome')?.value || 'WILL_PAY_PTP';
    if (inv.call_log_id && inv.call_status !== 'COMPLETED') {
      const qs = new URLSearchParams({ tenant_slug: state.config.tenantSlug, simulate_outcome: simOutcome });
      const res = await fetch(`${state.config.gatewayUrl}/api/system/calling/runs/${encodeURIComponent(inv.call_log_id)}/sync?${qs.toString()}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (res.ok) {
        showToast(`Simulated payment call outcome: ${simOutcome}`, 'ok');
        await loadPaymentInvoices();
        const refreshed = state.paymentInvoices.find(x => String(x.id) === String(inv.id));
        if (refreshed) selectPaymentInvoice(refreshed);
        return;
      }
    }
    const out = await enqueuePaymentCalls({ invoice_ids: [inv.id], limit: 1, simulate_outcome: simOutcome });
    if (out) {
      const refreshed = state.paymentInvoices.find(x => String(x.id) === String(inv.id));
      if (refreshed) selectPaymentInvoice(refreshed);
    }
  });

  document.getElementById('paySingleSyncBtn')?.addEventListener('click', async () => {
    const inv = state.activePaymentInvoice;
    if (!inv || !inv.call_log_id) {
      showToast('No Dograh call logged for this invoice yet.', 'info');
      return;
    }
    const res = await fetch(
      `${state.config.gatewayUrl}/api/system/calling/runs/${encodeURIComponent(inv.call_log_id)}/sync?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
      { method: 'POST', credentials: 'same-origin', headers: gatewayHeaders(false) }
    );
    const d = await res.json();
    if (res.ok) {
      showToast(`Synced Dograh call: ${d.callLog?.call_disposition || d.callLog?.call_status || 'Updated'}`, 'ok');
      await loadPaymentInvoices();
      const refreshed = state.paymentInvoices.find(x => String(x.id) === String(inv.id));
      if (refreshed) selectPaymentInvoice(refreshed);
    } else {
      showToast(d.detail || d.error || `Sync failed (HTTP ${res.status})`, 'err');
    }
  });

  document.getElementById('paySaveInvoiceBtn')?.addEventListener('click', async () => {
    const inv = state.activePaymentInvoice;
    if (!inv) return;
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/payments/invoices/${encodeURIComponent(inv.id)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: state.config.tenantSlug,
          current_status: document.getElementById('payEditStatus')?.value || undefined,
          promise_to_pay_date: document.getElementById('payEditPtpDate')?.value || undefined,
          collected_utr: document.getElementById('payEditUtr')?.value.trim() || undefined,
          paid_amount: document.getElementById('payEditPaidAmt')?.value !== '' ? Number(document.getElementById('payEditPaidAmt').value) : undefined,
          pending_amount: document.getElementById('payEditPendingAmt')?.value !== '' ? Number(document.getElementById('payEditPendingAmt').value) : undefined,
          vendor_remark: document.getElementById('payEditRemark')?.value.trim() || undefined
        })
      });
      if (res.ok) {
        showToast(`Saved invoice ${inv.invoice_no} updates!`, 'ok');
        await loadPaymentInvoices();
        const refreshed = state.paymentInvoices.find(x => String(x.id) === String(inv.id));
        if (refreshed) selectPaymentInvoice(refreshed);
      } else {
        showToast(`Update failed (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`Invoice save error: ${err.message}`, 'err');
    }
  });

  // Payment Excel Upload (CB-07)
  const payDropzone = document.getElementById('payDropzone');
  const payFileInput = document.getElementById('payExcelFileInput');
  function setPaySelectedFile(f) {
    state.paySelectedFile = f;
    const dt = document.getElementById('payDropzoneTitle');
    const dh = document.getElementById('payDropzoneHint');
    if (dt) dt.textContent = f ? f.name : 'Drop Payment Excel / CSV here or click to browse';
    if (dh) dh.textContent = f ? `${(f.size / 1024).toFixed(1)} KB ready` : 'Supports .xlsx or .csv';
  }
  payFileInput?.addEventListener('change', () => setPaySelectedFile(payFileInput.files[0] || null));
  payDropzone?.addEventListener('dragover', e => { e.preventDefault(); payDropzone.classList.add('dragover'); });
  payDropzone?.addEventListener('dragleave', () => payDropzone.classList.remove('dragover'));
  payDropzone?.addEventListener('drop', e => {
    e.preventDefault();
    payDropzone.classList.remove('dragover');
    if (e.dataTransfer.files?.[0]) setPaySelectedFile(e.dataTransfer.files[0]);
  });

  document.getElementById('payUploadSubmitBtn')?.addEventListener('click', async () => {
    if (!state.paySelectedFile) {
      showToast('Choose a Payment Excel or CSV file first.', 'err');
      return;
    }
    const fd = new FormData();
    fd.append('tenant_slug', state.config.tenantSlug);
    fd.append('auto_notify_paid', document.getElementById('payAutoWaPaid')?.checked ? 'true' : 'false');
    fd.append('auto_call_unpaid', document.getElementById('payAutoCallUnpaid')?.checked ? 'true' : 'false');
    if (document.getElementById('payForceTemplate')?.checked) fd.append('force_template', 'true');
    fd.append('file', state.paySelectedFile);

    const btn = document.getElementById('payUploadSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Processing Payment Sheet...';
    const box = document.getElementById('payUploadSummaryBox');
    const rawOut = document.getElementById('payUploadRawOut');

    try {
      const targetUrl = state.config.mode === 'gateway_proxy'
        ? `${state.config.gatewayUrl}/api/system/payments/upload`
        : `${state.config.n8nUrl}/webhook/cb-payment-upload`;
      const res = await fetch(targetUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: state.config.mode === 'gateway_proxy' ? gatewayHeaders(false) : {},
        body: fd
      });
      const text = await res.text();
      let d = null;
      try { d = text ? JSON.parse(text) : null; } catch {}
      if (rawOut) { rawOut.classList.remove('hidden'); rawOut.textContent = JSON.stringify(d || text, null, 2); }
      if (res.ok && d?.ok) {
        if (box) {
          box.innerHTML = `<div style="color:#4ade80;font-weight:700;margin-bottom:6px;">Payment Sheet Committed!</div>
            <div>Stored: <strong>${d.storedInvoices}</strong> | Paid: <strong>${d.paidRows}</strong> (WA Sent: <strong>${d.waPaidSent}</strong>) | Unpaid: <strong>${d.unpaidRows}</strong> (Calls Initiated: <strong>${d.unpaidCallsInitiated}</strong>)</div>`;
        }
        showToast(`Processed ${d.storedInvoices} payment invoices!`, 'ok');
        await loadPaymentInvoices();
      } else {
        if (box) box.innerHTML = `<div style="color:#f87171;font-weight:700;">Upload Failed (HTTP ${res.status})</div>`;
        showToast(d?.error || `Payment upload failed (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`Upload error: ${err.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Upload & Process Payment Sheet';
    }
  });

  document.getElementById('payDownloadSampleCsvBtn')?.addEventListener('click', () => {
    const csv = [
      'Invoice No,Vendor Name,RMF Code,WhatsApp No,State,City,Invoice Amount,Paid Amount,Pending Amount,Payment Status,Due Date,UTR No,Remark',
      'INV-2026-101,Shree Ganesh Enterprises (RMF101),RMF101,919820000001,Maharashtra,Pune,45000,45000,0,PAID,2026-12-10,UTR99110022,Cleared via NEFT',
      'INV-2026-102,Patel Agro Traders (RMF102),RMF102,919825000002,Gujarat,Ahmedabad,62000,0,62000,UNPAID,2026-12-05,,Pending settlement',
      'INV-2026-103,Deccan Spices Hub (RMF103),RMF103,919880000003,Karnataka,Bengaluru,38000,10000,28000,PARTIAL,2026-12-08,,Part payment received'
    ].join('\r\n');
    triggerBlobDownload(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' }), 'sample-payment-upload.csv');
  });

  // Payment Reports & 5-Sheet MIS Export (CB-08)
  async function loadPaymentReportSummary() {
    if (!document.getElementById('payRepStateBody')) return;
    try {
      const qs = new URLSearchParams({
        tenant_slug: state.config.tenantSlug,
        days: document.getElementById('payRepDaysBack')?.value || '30',
        state: document.getElementById('payRepStateFilter')?.value || 'ALL'
      });
      const res = await fetch(`${state.config.gatewayUrl}/api/system/payments/report-summary?${qs.toString()}`, {
        credentials: 'same-origin',
        headers: gatewayHeaders(false)
      });
      if (!res.ok) return;
      const d = await res.json();
      state.paymentReportData = d;
      const s = d.summary || {};
      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = String(v ?? '-'); };
      setTxt('payRepCollectedAmt', formatInr(s.collected_amount || 0));
      setTxt('payRepOutstandingAmt', formatInr(s.outstanding_amount || 0));
      setTxt('payRepWaSent', s.wa_sent_count ?? 0);
      setTxt('payRepPtpDue', `${s.ptp_due_today ?? 0} / ${s.ptp_overdue ?? 0}`);
      setTxt('payRepUtrClaims', s.already_paid_claimed_count ?? 0);
      setTxt('payRepDisputes', s.disputed_count ?? 0);

      const stBody = document.getElementById('payRepStateBody');
      const byState = Array.isArray(d.byState) ? d.byState : [];
      stBody.innerHTML = byState.length
        ? byState.map(r => `<tr><td><strong>${esc(r.state)}</strong></td><td>${r.total_invoices}</td><td>${r.paid_count}</td><td>${r.unpaid_count}</td><td>${r.ptp_count} / ${r.disputed_count}</td><td>${formatInr(r.pending_amount)}</td></tr>`).join('')
        : '<tr><td colspan="6" class="empty-cell">No state data yet.</td></tr>';

      const ptpBody = document.getElementById('payRepPtpBody');
      const ptpRows = Array.isArray(d.ptpCalendar) ? d.ptpCalendar : [];
      ptpBody.innerHTML = ptpRows.length
        ? ptpRows.map(r => `<tr><td><strong>${esc(String(r.promise_to_pay_date || '').slice(0, 10))}</strong></td><td>${esc(r.enterprise_name)}<div class="muted">${esc(r.invoice_no)}</div></td><td>${esc([r.city, r.state].filter(Boolean).join(', '))}</td><td>${formatInr(r.pending_amount)}</td><td>${esc(r.collected_utr || r.call_outcome || r.current_status)}</td></tr>`).join('')
        : '<tr><td colspan="5" class="empty-cell">No Promise-to-Pay commitments scheduled.</td></tr>';
    } catch {
      // Ignore standalone error
    }
  }

  function exportPaymentMisXlsx() {
    if (!window.CBXlsxExport) {
      showToast('Excel builder not loaded.', 'err');
      return;
    }
    const invoices = state.paymentInvoices || [];
    const rep = state.paymentReportData || {};
    const s = rep.summary || state.paymentKpis || {};
    const summaryRows = [
      ['Total Invoices', Number(s.total_invoices ?? invoices.length), 'Paid Cleared', Number(s.paid_count ?? 0)],
      ['Collected Amount (INR)', Number(s.collected_amount ?? s.paid_amount ?? 0), 'Outstanding Amount (INR)', Number(s.outstanding_amount ?? s.pending_amount ?? 0)],
      ['WhatsApp Paid Notified', Number(s.wa_sent_count ?? s.wa_notified_count ?? 0), 'Open Unpaid', Number(s.unpaid_open_count ?? s.unpaid_count ?? 0)],
      ['PTP Promised', Number(s.ptp_promised_count ?? s.ptp_count ?? 0), 'Already Paid (UTR Claim)', Number(s.already_paid_claimed_count ?? s.utr_claimed_count ?? 0)],
      ['Billing Disputes', Number(s.disputed_count ?? 0), 'PTP Due Today', Number(s.ptp_due_today ?? 0)]
    ];
    const paidRows = invoices.filter(i => i.current_status === 'PAID').map(i => [
      i.invoice_no, i.rmf_code, i.enterprise_name, i.whatsapp_no || '', i.state || '', i.city || '',
      Number(i.invoice_amount || 0), Number(i.paid_amount || 0), i.wa_paid_notify_status || '', i.collected_utr || '', i.vendor_remark || ''
    ]);
    const unpaidRows = invoices.filter(i => i.current_status !== 'PAID').map(i => [
      i.invoice_no, i.rmf_code, i.enterprise_name, i.whatsapp_no || '', i.state || '', i.city || '',
      i.current_status || '', Number(i.pending_amount || 0), i.call_status || '', i.call_outcome || '',
      i.promise_to_pay_date ? String(i.promise_to_pay_date).slice(0, 10) : '', i.collected_utr || '', i.call_ai_summary || i.vendor_remark || '', i.recording_url || ''
    ]);
    const ptpRows = invoices.filter(i => i.promise_to_pay_date || i.current_status === 'PTP_PROMISED').map(i => [
      i.promise_to_pay_date ? String(i.promise_to_pay_date).slice(0, 10) : '', i.invoice_no, i.enterprise_name,
      i.whatsapp_no || '', i.state || '', Number(i.pending_amount || 0), i.call_outcome || i.current_status || '', i.collected_utr || ''
    ]);
    const disputeRows = invoices.filter(i => i.current_status === 'DISPUTED' || i.current_status === 'ALREADY_PAID_CLAIMED').map(i => [
      i.invoice_no, i.rmf_code, i.enterprise_name, i.whatsapp_no || '', i.state || '',
      i.current_status || '', Number(i.pending_amount || 0), i.collected_utr || '', i.care_ticket_number || '', i.vendor_remark || ''
    ]);

    const sheets = [
      { name: 'Payment Executive Summary', headers: ['Metric A', 'Value A', 'Metric B', 'Value B'], rows: summaryRows },
      { name: 'Paid & WA Notified', headers: ['Invoice No', 'RMF Code', 'Vendor', 'WhatsApp', 'State', 'City', 'Invoice Amt', 'Paid Amt', 'WA Status', 'UTR No', 'Remark'], rows: paidRows },
      { name: 'Unpaid Calls & Info', headers: ['Invoice No', 'RMF Code', 'Vendor', 'WhatsApp', 'State', 'City', 'Status', 'Pending Amt', 'Call Status', 'Call Outcome', 'PTP Date', 'Collected UTR', 'Call Summary', 'Recording URL'], rows: unpaidRows },
      { name: 'PTP Calendar', headers: ['PTP Date', 'Invoice No', 'Vendor', 'WhatsApp', 'State', 'Pending Amt', 'Outcome', 'UTR No'], rows: ptpRows },
      { name: 'Accounts Disputes', headers: ['Invoice No', 'RMF Code', 'Vendor', 'WhatsApp', 'State', 'Status', 'Pending Amt', 'Claimed UTR', 'Care Ticket', 'Remark'], rows: disputeRows }
    ];
    const blob = window.CBXlsxExport.buildXlsxBlob(sheets);
    triggerBlobDownload(blob, `cb-payment-mis-${new Date().toISOString().slice(0, 10)}.xlsx`);
    showToast(`Downloaded 5-sheet Payment MIS (.xlsx): ${invoices.length} invoices.`, 'ok');
  }

  document.getElementById('payRepRefreshBtn')?.addEventListener('click', loadPaymentReportSummary);
  document.getElementById('payRepDaysBack')?.addEventListener('change', loadPaymentReportSummary);
  document.getElementById('payRepStateFilter')?.addEventListener('change', loadPaymentReportSummary);
  document.getElementById('payRepExportXlsxBtn')?.addEventListener('click', exportPaymentMisXlsx);
  document.getElementById('payRepExportCsvBtn')?.addEventListener('click', () => {
    const rows = state.paymentInvoices || [];
    if (!rows.length) { showToast('No invoices to export.', 'err'); return; }
    const cols = ['invoice_no', 'rmf_code', 'enterprise_name', 'whatsapp_no', 'state', 'city', 'invoice_amount', 'paid_amount', 'pending_amount', 'current_status', 'wa_paid_notify_status', 'call_status', 'call_outcome', 'promise_to_pay_date', 'collected_utr', 'vendor_remark'];
    const lines = [cols.join(',')].concat(rows.map(r => cols.map(c => csvEscape(r[c])).join(',')));
    triggerBlobDownload(new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }), `cb-payments-${new Date().toISOString().slice(0, 10)}.csv`);
  });
  document.getElementById('payRepRunSweepBtn')?.addEventListener('click', async () => {
    const res = await fetch(`${state.config.gatewayUrl}/api/system/payments/dispatch`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: gatewayHeaders(true),
      body: JSON.stringify({
        tenant_slug: state.config.tenantSlug,
        state_filter: document.getElementById('payRepStateFilter')?.value || 'ALL',
        days: Number(document.getElementById('payRepDaysBack')?.value || 30)
      })
    });
    const d = await res.json();
    if (res.ok) {
      showToast(`CB-08 sweep complete: WA sent=${d.waPaidSent ?? 0}, Calls=${d.callsInitiated ?? 0}`, 'ok');
      await loadPaymentInvoices();
      await loadPaymentReportSummary();
    } else {
      showToast(d.error || `CB-08 sweep failed (HTTP ${res.status})`, 'err');
    }
  });

  // Product Readiness, Self-Test & White-Label Branding
  async function loadTenantBranding() {
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/branding?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (!res.ok) return;
      const d = await res.json();
      const b = d.branding;
      if (!b) return;
      if (b.brand_name && document.getElementById('brandNameInput')) document.getElementById('brandNameInput').value = b.brand_name;
      if (b.brand_short_code && document.getElementById('brandShortInput')) document.getElementById('brandShortInput').value = b.brand_short_code;
      if (document.getElementById('brandEmailInput')) document.getElementById('brandEmailInput').value = b.support_email || '';
      if (document.getElementById('brandOnboardingChk')) document.getElementById('brandOnboardingChk').checked = Boolean(b.onboarding_completed);
      const brandEl = document.querySelector('.brand-name');
      const markEl = document.querySelector('.brand-mark');
      if (brandEl && b.brand_name && window.location.pathname === '/') brandEl.textContent = b.brand_name;
      if (markEl && b.brand_short_code && window.location.pathname === '/') markEl.textContent = b.brand_short_code;
    } catch {
      // Ignore on offline pages
    }
  }

  async function loadReadinessChecklist() {
    const listEl = document.getElementById('readinessChecksList');
    if (!listEl) return;
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/readiness?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      if (!res.ok) return;
      const d = await res.json();
      const badge = document.getElementById('readinessScoreBadge');
      if (badge) {
        badge.textContent = d.readyScore || '-/-';
        badge.className = `badge ${d.checks?.every(c => c.ok) ? 'badge-yes' : 'badge-noreply'}`;
      }
      listEl.innerHTML = (d.checks || []).map(c => `<div class="timeline-item">
        <div class="timeline-meta">
          <strong>${esc(c.label)}</strong>
          <span class="badge ${c.ok ? 'badge-yes' : 'badge-no'}">${c.ok ? 'READY' : 'ACTION NEEDED'}</span>
        </div>
        <div class="muted">${esc(c.detail)}</div>
      </div>`).join('');
    } catch {
      // Ignore transient errors
    }
  }

  document.getElementById('readinessRefreshBtn')?.addEventListener('click', loadReadinessChecklist);
  document.getElementById('runSelfTestBtn')?.addEventListener('click', async () => {
    const out = document.getElementById('selfTestOut');
    if (out) { out.classList.remove('hidden'); out.textContent = 'Running 1-click product self-test...'; }
    try {
      const res = await fetch(
        `${state.config.gatewayUrl}/api/system/self-test?tenant_slug=${encodeURIComponent(state.config.tenantSlug)}`,
        { method: 'POST', credentials: 'same-origin', headers: gatewayHeaders(false) }
      );
      const d = await res.json();
      if (out) out.textContent = JSON.stringify(d, null, 2);
      showToast(`Self-test finished: ${d.passedCount ?? 0}/${d.totalCount ?? 0} suites passed.`, d.ok ? 'ok' : 'err');
      await loadReadinessChecklist();
    } catch (err) {
      if (out) out.textContent = `Self-test error: ${err.message}`;
      showToast(`Self-test error: ${err.message}`, 'err');
    }
  });

  document.getElementById('saveBrandingBtn')?.addEventListener('click', async () => {
    try {
      const res = await fetch(`${state.config.gatewayUrl}/api/system/branding`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: gatewayHeaders(true),
        body: JSON.stringify({
          tenant_slug: state.config.tenantSlug,
          brand_name: document.getElementById('brandNameInput')?.value.trim() || undefined,
          brand_short_code: document.getElementById('brandShortInput')?.value.trim() || undefined,
          support_email: document.getElementById('brandEmailInput')?.value.trim() || '',
          onboarding_completed: Boolean(document.getElementById('brandOnboardingChk')?.checked)
        })
      });
      if (res.ok) {
        showToast('Saved white-label client branding!', 'ok');
        await loadTenantBranding();
      } else {
        showToast(`Failed to save branding (HTTP ${res.status})`, 'err');
      }
    } catch (err) {
      showToast(`Branding save error: ${err.message}`, 'err');
    }
  });

  // Initial load
  const utInit = document.getElementById('uploadTenantInput');
  const rtInit = document.getElementById('repTenantSlug');
  const ogInit = document.getElementById('openGatewayLink');
  if (utInit) utInit.value = state.config.tenantSlug;
  if (rtInit) rtInit.value = state.config.tenantSlug;
  if (ogInit) ogInit.href = `${state.config.gatewayUrl}/gateway`;
  renderTemplatePreview();
  checkSessionGateStatus();
  checkGatewayStatus();
  loadTenantBranding();
  loadReadinessChecklist();
  loadStateRules();
  loadCareTickets();
  loadCareMacros();
  loadCallingConfig();
  loadCallingLogs();
  loadFaqs();
  loadPaymentConfig();
  loadPaymentInvoices();
  loadPaymentReportSummary();
  fetchIndustryReportAnalytics();
  refreshLiveDashboard();
})();
