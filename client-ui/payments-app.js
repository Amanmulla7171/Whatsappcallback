(function () {
  'use strict';

  var VIEWS = {
    dashboard: { title: 'मुख्य पेमेंट डॅशबोर्ड', sub: 'Paid WhatsApp पावत्या, Unpaid Dograh कॉल व थकीत वसुली' },
    invoices: { title: 'Invoice यादी व पाठपुरावा', sub: 'UTR पडताळणी, PTP तारखा व थकीत वसुली' },
    upload: { title: 'Payment Excel अपलोड', sub: 'CB-07: Paid → WhatsApp पावती, Unpaid → Dograh कॉल' },
    calling: { title: 'कॉलिंग लॉग व रेकॉर्डिंग', sub: 'Unpaid वेंडर्सचे Dograh संभाषण व निकाल' },
    reports: { title: 'अहवाल व सेटिंग्ज', sub: 'राज्यनिहाय थकीत अहवाल, PTP कॅलेंडर आणि ऑटोमेशन नियम' }
  };

  var ICONS = {
    rupee: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4h12M6 9h12M14 4a5 5 0 010 10H6l9 7"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.6L16 9.5"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h3l2 5-2.5 1.5a11 11 0 005 5L14 13l5 2v3a2 2 0 01-2 2A15 15 0 013 6a2 2 0 012-2z"/></svg>',
    doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>'
  };

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function inr(v) {
    var n = Number(v || 0);
    return '₹' + (Number.isFinite(n) ? n : 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function csvCell(v) {
    var s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function toast(msg) {
    var w = $('toastWrap');
    if (!w) return;
    var t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    w.appendChild(t);
    setTimeout(function () { t.remove(); }, 3800);
  }

  var state = {
    view: 'dashboard',
    tenant: 'default-client',
    user: null,
    invoices: [],
    kpis: {},
    uploads: [],
    calls: [],
    report: { summary: {}, byState: [], ptpCalendar: [] },
    config: {}
  };

  var PAGERS = {};
  function paintTable(id) {
    var st = PAGERS[id];
    if (!st) return;
    var size = st.size || 12;
    var total = st.rows.length;
    var pages = Math.max(1, Math.ceil(total / size));
    if (st.page > pages) st.page = pages;
    if (st.page < 1) st.page = 1;
    var tb = $(id);
    if (!tb) return;
    tb.innerHTML = total ? st.rows.slice((st.page - 1) * size, st.page * size).join('')
      : '<tr><td colspan="99" class="empty">' + esc(st.empty || 'नोंद नाही') + '</td></tr>';
    var pg = $(st.pager);
    if (pg) {
      pg.innerHTML = total ? '<span class="pager-info">' + total + ' नोंदी · पान ' + st.page + ' / ' + pages + '</span>' +
        '<button class="btn btn-sm" type="button" data-page="' + id + '" data-dir="-1"' + (st.page <= 1 ? ' disabled' : '') + '>‹ मागे</button>' +
        '<button class="btn btn-sm" type="button" data-page="' + id + '" data-dir="1"' + (st.page >= pages ? ' disabled' : '') + '>पुढे ›</button>' : '';
    }
  }
  function setTable(id, pagerId, rows, empty, size) {
    var st = PAGERS[id] || (PAGERS[id] = { page: 1 });
    st.rows = rows || []; st.empty = empty; st.pager = pagerId; st.size = size || 12; st.page = 1;
    paintTable(id);
  }

  function statusBadge(st) {
    var s = String(st || 'UNPAID').toUpperCase();
    var cls = s === 'PAID' ? 'ok' : (s === 'PTP_PROMISED' || s === 'ALREADY_PAID_CLAIMED' || s === 'PARTIAL' ? 'warn' : (s === 'DISPUTED' || s === 'OVERDUE' ? 'bad' : 'info'));
    return '<span class="badge ' + cls + '">' + esc(s) + '</span>';
  }

  function kpiCard(c) {
    return '<article class="kpi tone-' + esc(c.tone || 'blue') + '">' +
      '<span class="kpi-ico">' + (ICONS[c.icon] || ICONS.rupee) + '</span>' +
      '<div class="kpi-text"><span class="kpi-label">' + esc(c.label) + '</span>' +
      '<strong class="kpi-value">' + esc(c.value) + '</strong>' +
      '<span class="kpi-sub">' + esc(c.sub || '') + '</span></div></article>';
  }

  function donutSVG(segments, centerValue, centerLabel) {
    var total = segments.reduce(function (s, x) { return s + Number(x.value || 0); }, 0) || 1;
    var R = 54, C = 2 * Math.PI * R, off = 0;
    var arcs = segments.map(function (seg) {
      var len = Number(seg.value || 0) / total * C;
      var c = '<circle cx="70" cy="70" r="' + R + '" fill="none" stroke="var(--' + esc(seg.tone || 'slate') + ')" stroke-width="17" stroke-dasharray="' + len.toFixed(2) + ' ' + (C - len).toFixed(2) + '" stroke-dashoffset="' + (-off).toFixed(2) + '" transform="rotate(-90 70 70)"/>';
      off += len;
      return c;
    }).join('');
    return '<svg viewBox="0 0 140 140" class="donut" role="img" aria-label="' + esc(centerLabel) + '">' + arcs +
      '<text x="70" y="66" text-anchor="middle" class="donut-val">' + esc(centerValue) + '</text>' +
      '<text x="70" y="85" text-anchor="middle" class="donut-lab">' + esc(centerLabel) + '</text></svg>';
  }

  function exportTable(filename, headers, rows, fmt) {
    if (!rows.length) { toast('डाउनलोड करण्यासाठी नोंदी नाहीत.'); return; }
    var blob, ext = 'csv';
    if ((fmt || 'xlsx') === 'xlsx' && window.CBXlsxExport && typeof window.CBXlsxExport.buildXlsxBlob === 'function') {
      blob = window.CBXlsxExport.buildXlsxBlob([{ name: 'Payments', headers: headers, rows: rows }]);
      ext = 'xlsx';
    } else {
      var aoa = [headers].concat(rows);
      var csv = aoa.map(function (row) { return row.map(csvCell).join(','); }).join('\r\n');
      blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    }
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename + '.' + ext;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    toast('डाउनलोड पूर्ण: ' + rows.length + ' नोंदी.');
  }

  function openModal(title, html) {
    $('payModalTitle').textContent = title;
    $('payModalBody').innerHTML = html;
    $('payModalBackdrop').classList.add('is-open');
  }
  function closeModal() { $('payModalBackdrop').classList.remove('is-open'); }

  function renderDashboard() {
    var k = state.kpis || {};
    $('payKpiGrid').innerHTML = [
      { label: 'एकूण बिले', value: String(k.total_invoices || 0), sub: inr(k.total_amount), tone: 'blue', icon: 'doc' },
      { label: 'जमा (PAID)', value: inr(k.paid_amount), sub: (k.paid_count || 0) + ' बिले · WA: ' + (k.wa_notified_count || 0), tone: 'green', icon: 'check' },
      { label: 'थकीत (Pending)', value: inr(k.pending_amount), sub: (k.unpaid_count || 0) + ' Unpaid बिले', tone: 'red', icon: 'rupee' },
      { label: 'आजचे PTP / Overdue', value: String((k.ptp_due_today || 0) + ' / ' + (k.ptp_overdue_count || 0)), sub: 'एकूण PTP: ' + (k.ptp_count || 0), tone: 'amber', icon: 'clock' },
      { label: 'UTR दावा', value: String(k.utr_claimed_count || 0), sub: 'पडताळणी बाकी', tone: 'teal', icon: 'phone' },
      { label: 'विवादित (Disputed)', value: String(k.disputed_count || 0), sub: 'Care / Accounts तपासा', tone: 'slate', icon: 'alert' }
    ].map(kpiCard).join('');

    $('agingBucketsList').innerHTML = [
      { key: '0_7', label: '0–7 दिवस थकीत', sub: (k.aging_0_7_count || 0) + ' बिले', val: inr(k.aging_0_7_amount), tone: 'blue' },
      { key: '8_15', label: '8–15 दिवस थकीत', sub: (k.aging_8_15_count || 0) + ' बिले', val: inr(k.aging_8_15_amount), tone: 'amber' },
      { key: '16_30', label: '16–30 दिवस थकीत', sub: (k.aging_16_30_count || 0) + ' बिले', val: inr(k.aging_16_30_amount), tone: 'amber' },
      { key: '30_PLUS', label: '30+ दिवस थकीत (High Risk)', sub: (k.aging_30_plus_count || 0) + ' बिले', val: inr(k.aging_30_plus_amount), tone: 'red' },
      { key: 'BROKEN_PTP', label: 'Broken PTP (मुदत संपलेली)', sub: (k.ptp_overdue_count || 0) + ' वेंडर', val: (k.ptp_overdue_count || 0) + ' ›', tone: 'red' }
    ].map(function (b) {
      return '<button class="pending-row tone-' + b.tone + '" type="button" data-aging="' + b.key + '">' +
        '<span class="pending-main"><strong>' + esc(b.label) + '</strong><small>' + esc(b.sub) + '</small></span>' +
        '<span class="pending-val">' + esc(b.val) + '</span></button>';
    }).join('');

    var segs = [
      { label: 'Paid', value: Number(k.paid_count || 0), tone: 'green' },
      { label: 'Unpaid / Overdue', value: Number(k.unpaid_count || 0), tone: 'red' },
      { label: 'PTP Promised', value: Number(k.ptp_count || 0), tone: 'amber' },
      { label: 'UTR / Disputed', value: Number(k.utr_claimed_count || 0) + Number(k.disputed_count || 0), tone: 'blue' }
    ];
    $('payDonut').innerHTML = donutSVG(segs, String(k.total_invoices || 0), 'एकूण बिले');
    var sum = segs.reduce(function (a, s) { return a + s.value; }, 0) || 1;
    $('payLegend').innerHTML = segs.map(function (s) {
      return '<div class="legend-row"><span class="sw tone-' + s.tone + '"></span>' + esc(s.label) +
        '<span class="n">' + s.value + ' (' + Math.round(s.value / sum * 100) + '%)</span></div>';
    }).join('');

    var urgent = state.invoices.filter(function (i) { return i.current_status !== 'PAID'; }).slice(0, 8);
    $('dashUrgentBody').innerHTML = urgent.map(function (inv) {
      return '<tr>' +
        '<td class="mono"><strong>' + esc(inv.invoice_no) + '</strong></td>' +
        '<td><strong>' + esc(inv.enterprise_name) + '</strong><br><small style="color:var(--muted)">' + esc(inv.rmf_code || '-') + '</small></td>' +
        '<td class="mono">' + esc(inv.whatsapp_no || '—') + '</td>' +
        '<td class="num">' + inr(inv.pending_amount) + '</td>' +
        '<td>' + statusBadge(inv.current_status) + '</td>' +
        '<td class="mono">' + esc(inv.collected_utr || inv.promise_to_pay_date || '—') + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-open-inv="' + esc(inv.id) + '">उघडा</button></td>' +
        '</tr>';
    }).join('') || '<tr><td colspan="7" class="empty">सर्व बिले क्लिअर आहेत किंवा Excel अपलोड करा.</td></tr>';
  }

  function renderInvoices() {
    $('invCountTag').textContent = state.invoices.length + ' बिले';
    setTable('invTableBody', 'pager-invTableBody', state.invoices.map(function (inv) {
      var waCallInfo = 'WA: ' + esc(inv.wa_paid_notify_status || 'NONE') + ' · Call: ' + esc(inv.call_status || 'NONE');
      return '<tr>' +
        '<td class="mono"><strong>' + esc(inv.invoice_no) + '</strong></td>' +
        '<td><strong>' + esc(inv.enterprise_name) + '</strong><br><small style="color:var(--muted)">' + esc(inv.rmf_code || '-') + '</small></td>' +
        '<td class="mono">' + esc(inv.whatsapp_no || '—') + '</td>' +
        '<td>' + esc((inv.state || '-') + ' / ' + (inv.city || '-')) + '</td>' +
        '<td class="num">' + inr(inv.invoice_amount) + '<br><small style="color:var(--red)">' + inr(inv.pending_amount) + '</small></td>' +
        '<td class="mono">' + esc(inv.current_status === 'PAID' ? '0d' : ((inv.aging_days || 0) + 'd')) + '</td>' +
        '<td>' + statusBadge(inv.current_status) + '</td>' +
        '<td><small>' + waCallInfo + '</small></td>' +
        '<td class="mono">' + esc(inv.collected_utr ? 'UTR: ' + inv.collected_utr : (inv.promise_to_pay_date ? 'PTP: ' + inv.promise_to_pay_date : '—')) + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-open-inv="' + esc(inv.id) + '">तपासा</button></td>' +
        '</tr>';
    }), 'फिल्टरमध्ये बिले सापडली नाहीत.');
  }

  function renderUploads() {
    $('payUploadsTableBody').innerHTML = (state.uploads || []).map(function (u) {
      return '<tr><td>' + esc(u.filename || u.file_name || '-') + '</td><td class="num">' + esc(u.total_rows || 0) + '</td>' +
        '<td class="num">' + esc((u.paid_rows || 0) + ' / ' + (u.unpaid_rows || 0)) + '</td></tr>';
    }).join('') || '<tr><td colspan="3" class="empty">अजून बॅच अपलोड नाहीत.</td></tr>';
  }

  function renderCalls() {
    $('callCountTag').textContent = state.calls.length + ' कॉल';
    setTable('payCallTableBody', 'pager-payCallTableBody', state.calls.map(function (c) {
      var st = String(c.call_status || 'QUEUED').toUpperCase();
      var scls = st === 'COMPLETED' ? 'ok' : (st === 'FAILED' ? 'bad' : 'warn');
      return '<tr>' +
        '<td class="mono">' + esc(String(c.created_at || '').slice(0, 16).replace('T', ' ')) + '</td>' +
        '<td><strong>' + esc(c.enterprise_name || '-') + '</strong></td>' +
        '<td class="mono">' + esc(c.whatsapp_no || '-') + '</td>' +
        '<td>' + esc(c.call_disposition || c.ai_summary || '—') + '</td>' +
        '<td><span class="badge ' + scls + '">' + esc(st) + '</span></td>' +
        '<td class="num">' + esc((c.duration_sec || 0) + 's') + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-open-pcall="' + esc(c.id) + '">' + (c.recording_url ? 'ऐका / पहा' : 'Sync') + '</button></td>' +
        '</tr>';
    }), 'पेमेंट कॉलिंग नोंदी नाहीत.');
  }

  function renderReports() {
    var bySt = state.report.byState || [];
    $('repByStateBody').innerHTML = bySt.map(function (r) {
      return '<tr><td><strong>' + esc(r.state) + '</strong></td><td class="num">' + esc(r.total_invoices) + '</td>' +
        '<td class="num">' + esc(r.paid_count) + '</td><td class="num">' + esc(r.unpaid_count) + '</td>' +
        '<td class="num">' + esc(r.ptp_count) + '</td><td class="num">' + inr(r.pending_amount) + '</td></tr>';
    }).join('') || '<tr><td colspan="6" class="empty">माहिती उपलब्ध नाही.</td></tr>';

    var ptp = state.report.ptpCalendar || [];
    $('repPtpBody').innerHTML = ptp.map(function (p) {
      return '<tr><td class="mono">' + esc(p.promise_to_pay_date || '—') + '</td><td class="mono">' + esc(p.invoice_no) + '</td>' +
        '<td>' + esc(p.enterprise_name) + '</td><td class="num">' + inr(p.pending_amount) + '</td><td>' + statusBadge(p.current_status) + '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="empty">प्रलंबित PTP नाहीत.</td></tr>';

    var cfg = state.config || {};
    $('cfgAutoWaPaid').checked = cfg.autoWaOnPaid !== false;
    $('cfgAutoCallUnpaid').checked = cfg.autoCallOnUnpaid !== false;
    $('cfgPaidTplName').value = cfg.paymentPaidTemplateName || 'cb_payment_paid_v1';
    $('cfgPaidMsgText').value = cfg.paymentPaidMessageTemplate || '';
  }

  function openInvoiceModal(invId) {
    var inv = state.invoices.filter(function (x) { return String(x.id) === String(invId); })[0];
    if (!inv) return;

    var waMediaHtml = '';
    if (inv.last_wa_reply_text || inv.last_wa_media_id) {
      waMediaHtml = '<div style="margin:12px 0;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface-2)">' +
        '<strong style="font-size:13px">शेवटचा WhatsApp प्रतिसाद / पुरावा:</strong>' +
        (inv.last_wa_reply_text ? '<div style="margin-top:4px;font-size:13.5px">' + esc(inv.last_wa_reply_text) + '</div>' : '') +
        (inv.last_wa_media_id ? '<div style="margin-top:8px"><a href="/api/system/whatsapp/media/' + encodeURIComponent(inv.last_wa_media_id) + '" target="_blank" rel="noopener"><img src="/api/system/whatsapp/media/' + encodeURIComponent(inv.last_wa_media_id) + '" alt="Payment Proof" style="max-width:160px;max-height:120px;border-radius:8px;border:1px solid var(--line)"></a></div>' : '') +
        '</div>';
    }

    var callHtml = '';
    if (inv.call_log_id || inv.recording_url || inv.call_ai_summary) {
      callHtml = '<div style="margin:12px 0">' +
        (inv.call_ai_summary ? '<div class="codeblock" style="margin-bottom:8px">' + esc(inv.call_ai_summary) + '</div>' : '') +
        (inv.recording_url ? '<audio controls style="width:100%" src="/api/system/calling/recording/' + encodeURIComponent(inv.call_log_id) + '?tenant_slug=' + encodeURIComponent(state.tenant) + '"></audio>' : '') +
        '</div>';
    }

    openModal('Invoice ' + inv.invoice_no + ' · ' + (inv.enterprise_name || ''),
      '<div class="kv" style="margin-bottom:12px">' +
        '<div class="kv-row"><span>एकूण / थकीत</span><strong>' + inr(inv.invoice_amount) + ' / ' + inr(inv.pending_amount) + '</strong></div>' +
        '<div class="kv-row"><span>मोबाईल / Aging</span><strong>' + esc(inv.whatsapp_no || '—') + ' · ' + esc((inv.aging_days || 0) + ' दिवस') + '</strong></div>' +
      '</div>' +
      waMediaHtml + callHtml +
      '<div class="form-grid">' +
        '<div class="field"><label>स्थिती</label><select id="mInvStatus">' +
          ['UNPAID', 'PARTIAL', 'OVERDUE', 'PTP_PROMISED', 'ALREADY_PAID_CLAIMED', 'DISPUTED', 'PAID'].map(function (st) {
            return '<option value="' + st + '"' + (inv.current_status === st ? ' selected' : '') + '>' + st + '</option>';
          }).join('') +
        '</select></div>' +
        '<div class="field"><label>UTR / व्यवहार क्र.</label><input type="text" id="mInvUtr" value="' + esc(inv.collected_utr || '') + '"></div>' +
        '<div class="field"><label>जमा रक्कम (₹)</label><input type="number" id="mInvPaidAmt" value="' + esc(inv.paid_amount || 0) + '"></div>' +
        '<div class="field"><label>थकीत रक्कम (₹)</label><input type="number" id="mInvPendAmt" value="' + esc(inv.pending_amount || 0) + '"></div>' +
        '<div class="field"><label>Promise-to-Pay तारीख</label><input type="date" id="mInvPtpDate" value="' + esc(inv.promise_to_pay_date || '') + '"></div>' +
        '<div class="field"><label>नोंद (Remark)</label><input type="text" id="mInvRemark" value="' + esc(inv.vendor_remark || '') + '"></div>' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">' +
        '<button class="btn btn-primary" type="button" id="mInvSaveBtn">जतन करा</button>' +
        '<button class="btn btn-auto" type="button" id="mInvVerifyPaidBtn">UTR तपासा → PAID + पावती पाठवा</button>' +
        '<button class="btn" type="button" id="mInvWaRemBtn">WA स्मरणपत्र</button>' +
        '<button class="btn" type="button" id="mInvCallBtn">Dograh कॉल करा</button>' +
      '</div>');

    var mb = $('payModalBody');
    function q(id) { return mb.querySelector('#' + id); }
    q('mInvSaveBtn').onclick = async function () {
      var res = await apiJson('PATCH', '/api/system/payments/invoices/' + encodeURIComponent(inv.id), {
        tenant_slug: state.tenant,
        current_status: q('mInvStatus').value,
        collected_utr: q('mInvUtr').value.trim(),
        paid_amount: Number(q('mInvPaidAmt').value),
        pending_amount: Number(q('mInvPendAmt').value),
        promise_to_pay_date: q('mInvPtpDate').value,
        vendor_remark: q('mInvRemark').value.trim()
      });
      if (res && res.ok) { toast('Invoice अपडेट झाले.'); closeModal(); loadAll(); }
    };
    q('mInvVerifyPaidBtn').onclick = async function () {
      var res = await apiJson('PATCH', '/api/system/payments/invoices/' + encodeURIComponent(inv.id), {
        tenant_slug: state.tenant,
        current_status: 'PAID',
        collected_utr: q('mInvUtr').value.trim(),
        paid_amount: Number(inv.invoice_amount || 0),
        pending_amount: 0,
        vendor_remark: q('mInvRemark').value.trim() || 'UTR Verified & Paid',
        send_paid_receipt: true
      });
      if (res && res.ok) {
        toast(res.paidReceiptSent ? 'PAID मार्क करून WhatsApp पावती पाठवली!' : 'PAID मार्क झाले (WhatsApp पावती अयशस्वी/नंबर नाही).');
        closeModal();
        loadAll();
      }
    };
    q('mInvWaRemBtn').onclick = async function () {
      var res = await apiJson('POST', '/api/system/payments/notify-unpaid', { tenant_slug: state.tenant, invoice_ids: [inv.id] });
      if (res && res.ok) { toast('WA स्मरणपत्र पाठवले (' + (res.sentCount || 0) + ').'); loadAll(); }
    };
    q('mInvCallBtn').onclick = async function () {
      var res = await apiJson('POST', '/api/system/payments/enqueue-calls', { tenant_slug: state.tenant, invoice_ids: [inv.id], limit: 1 });
      if (res && res.ok) { toast('Dograh कॉल सुरू झाला (' + (res.initiatedCount || 0) + ').'); loadAll(); }
    };
  }

  function openPayCallModal(callId) {
    var c = state.calls.filter(function (x) { return String(x.id) === String(callId); })[0];
    if (!c) return;
    openModal('कॉल तपशील · ' + (c.enterprise_name || ''),
      '<div class="kv" style="margin-bottom:12px">' +
        '<div class="kv-row"><span>मोबाईल / स्थिती</span><strong>' + esc(c.whatsapp_no || '—') + ' · ' + esc(c.call_status) + '</strong></div>' +
        '<div class="kv-row"><span>Disposition</span><strong>' + esc(c.call_disposition || '—') + '</strong></div>' +
      '</div>' +
      (c.recording_url ? '<audio controls style="width:100%;margin-bottom:10px" src="/api/system/calling/recording/' + encodeURIComponent(c.id) + '?tenant_slug=' + encodeURIComponent(state.tenant) + '"></audio>' : '') +
      (c.transcript_text || c.ai_summary ? '<div class="codeblock">' + esc(c.ai_summary || '') + (c.transcript_text ? '\n\n' + esc(c.transcript_text) : '') + '</div>' : '<p class="card-note">रेकॉर्डिंग / समरी अद्याप उपलब्ध नाही.</p>') +
      '<div style="margin-top:12px"><button class="btn btn-primary" type="button" id="mCallSyncBtn">Dograh कडून स्थिती Sync करा</button></div>');
    $('payModalBody').querySelector('#mCallSyncBtn').onclick = async function () {
      var res = await apiJson('POST', '/api/system/calling/runs/' + encodeURIComponent(c.id) + '/sync?tenant_slug=' + encodeURIComponent(state.tenant), {});
      if (res && res.ok) { toast('कॉल Sync पूर्ण झाले.'); closeModal(); loadAll(); }
    };
  }

  async function apiJson(method, url, body) {
    try {
      var res = await fetch(url, {
        method: method,
        headers: Object.assign({ 'Accept': 'application/json' }, body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      if (res.status === 401) { window.location.href = '/login'; return null; }
      var j = await res.json().catch(function () { return {}; });
      if (!res.ok) { toast(j.detail || j.error || ('HTTP ' + res.status)); return null; }
      return j;
    } catch (err) {
      toast('कनेक्शन त्रुटी: ' + (err.message || 'error'));
      return null;
    }
  }

  async function loadInvoicesOnly() {
    var qs = new URLSearchParams({
      tenant_slug: state.tenant,
      status: ($('payStatusFilter') && $('payStatusFilter').value) || 'ALL',
      aging_filter: ($('payAgingFilter') && $('payAgingFilter').value) || 'ALL',
      call_status: ($('payCallFilter') && $('payCallFilter').value) || 'ALL',
      state: ($('payStateFilter') && $('payStateFilter').value.trim()) || 'ALL',
      search: ($('paySearchInput') && $('paySearchInput').value.trim()) || ''
    });
    var invRes = await apiJson('GET', '/api/system/payments/invoices?' + qs.toString());
    if (invRes && invRes.ok) {
      state.invoices = invRes.invoices || [];
      state.kpis = invRes.kpis || {};
      state.uploads = invRes.uploads || [];
      renderDashboard();
      renderInvoices();
      renderUploads();
    }
  }

  async function loadAll() {
    var authRes = await apiJson('GET', '/api/auth/me');
    if (authRes && authRes.user) {
      state.user = authRes.user;
      state.tenant = authRes.user.tenantSlug || 'default-client';
      $('userBadge').textContent = (authRes.user.fullName || authRes.user.username) + ' (' + authRes.user.role + ')';
      var isSuper = authRes.user.role === 'SUPER_ADMIN';
      $('superLinksLabel').style.display = isSuper ? '' : 'none';
      $('superAdminLinksWrap').style.display = isSuper ? 'flex' : 'none';
    }

    var callQs = new URLSearchParams({
      tenant_slug: state.tenant,
      trigger_reason: 'PAYMENT_UNPAID',
      call_status: ($('callStatusFilter') && $('callStatusFilter').value) || 'ALL',
      search: ($('callSearchInput') && $('callSearchInput').value.trim()) || '',
      limit: '100'
    });

    var [invRes, callRes, repRes, cfgRes] = await Promise.all([
      apiJson('GET', '/api/system/payments/invoices?tenant_slug=' + encodeURIComponent(state.tenant)),
      apiJson('GET', '/api/system/calling/logs?' + callQs.toString()),
      apiJson('GET', '/api/system/payments/report-summary?tenant_slug=' + encodeURIComponent(state.tenant)),
      apiJson('GET', '/api/system/payments/config?tenant_slug=' + encodeURIComponent(state.tenant))
    ]);

    var ok = Boolean(invRes && invRes.ok);
    $('connPill').classList.toggle('is-live', ok);
    $('connPill').classList.toggle('is-demo', !ok);
    $('connText').textContent = ok ? 'लाइव्ह कनेक्टेड' : 'ऑफलाइन';
    $('sideConn').textContent = ok ? 'लाइव्ह पेमेंट डेटा · सुरक्षित' : 'कनेक्शन तपासा';

    if (invRes && invRes.ok) {
      state.invoices = invRes.invoices || [];
      state.kpis = invRes.kpis || {};
      state.uploads = invRes.uploads || [];
    }
    if (callRes && callRes.ok) state.calls = callRes.calls || [];
    if (repRes && repRes.ok) state.report = repRes;
    if (cfgRes && cfgRes.ok) state.config = cfgRes.config || {};

    renderDashboard();
    renderInvoices();
    renderUploads();
    renderCalls();
    renderReports();
  }

  function setView(v) {
    if (!VIEWS[v]) v = 'dashboard';
    state.view = v;
    document.querySelectorAll('.view').forEach(function (el) { el.classList.toggle('is-active', el.id === 'view-' + v); });
    document.querySelectorAll('.nav-item[data-view]').forEach(function (b) { b.classList.toggle('is-active', b.getAttribute('data-view') === v); });
    $('viewTitle').textContent = VIEWS[v].title;
    $('viewSub').textContent = VIEWS[v].sub;
  }

  function exportAllMis(fmt) {
    exportTable('payment-mis-' + new Date().toISOString().slice(0, 10),
      ['Invoice No', 'RMF Code', 'Franchisee', 'WhatsApp', 'State', 'City', 'Total (INR)', 'Paid (INR)', 'Balance (INR)', 'Aging Days', 'Status', 'WA Paid Status', 'Call Status', 'Call Outcome', 'PTP Date', 'UTR'],
      state.invoices.map(function (i) {
        return [i.invoice_no, i.rmf_code || '', i.enterprise_name, i.whatsapp_no || '', i.state || '', i.city || '', Number(i.invoice_amount || 0), Number(i.paid_amount || 0), Number(i.pending_amount || 0), i.current_status === 'PAID' ? 0 : (i.aging_days || 0), i.current_status, i.wa_paid_notify_status || '', i.call_status || '', i.call_outcome || '', i.promise_to_pay_date || '', i.collected_utr || ''];
      }), fmt || 'xlsx');
  }

  function bind() {
    $('nav').addEventListener('click', function (e) {
      var b = e.target.closest('.nav-item[data-view]');
      if (b) window.location.hash = b.getAttribute('data-view');
    });
    window.addEventListener('hashchange', function () { setView((window.location.hash || '#dashboard').slice(1)); });
    $('payModalClose').addEventListener('click', closeModal);
    $('payModalBackdrop').addEventListener('click', function (e) { if (e.target === $('payModalBackdrop')) closeModal(); });

    document.addEventListener('click', function (e) {
      var g = e.target.closest('[data-goto]');
      if (g) { window.location.hash = g.getAttribute('data-goto'); return; }
      var p = e.target.closest('[data-page]');
      if (p) {
        var pid = p.getAttribute('data-page');
        if (PAGERS[pid]) { PAGERS[pid].page += Number(p.getAttribute('data-dir')); paintTable(pid); }
        return;
      }
      var ag = e.target.closest('[data-aging]');
      if (ag) {
        $('payAgingFilter').value = ag.getAttribute('data-aging');
        window.location.hash = 'invoices';
        loadInvoicesOnly();
        return;
      }
      var oi = e.target.closest('[data-open-inv]');
      if (oi) { openInvoiceModal(oi.getAttribute('data-open-inv')); return; }
      var oc = e.target.closest('[data-open-pcall]');
      if (oc) { openPayCallModal(oc.getAttribute('data-open-pcall')); return; }
    });

    $('refreshBtn').addEventListener('click', loadAll);
    $('runUnpaidWaBtn').addEventListener('click', async function () {
      var r = await apiJson('POST', '/api/system/payments/notify-unpaid', { tenant_slug: state.tenant, ptp_due_only: false, limit: 100 });
      if (r && r.ok) { toast('Unpaid WA स्मरणपत्र: ' + (r.sentCount || 0) + ' पाठवले, ' + (r.failedCount || 0) + ' अयशस्वी.'); loadAll(); }
    });
    $('runSweepBtn').addEventListener('click', async function () {
      var r = await apiJson('POST', '/api/system/payments/dispatch', { tenant_slug: state.tenant, limit: 50 });
      if (r && r.ok) { toast('CB-08 Sweep पूर्ण: WA=' + (r.waPaidSent || 0) + ', Calls=' + (r.callsInitiated || 0)); loadAll(); }
    });
    $('qaPaidNotifyBtn').addEventListener('click', async function () {
      var r = await apiJson('POST', '/api/system/payments/notify-paid', { tenant_slug: state.tenant, only_unsent: true });
      if (r && r.ok) { toast('Paid WA पावती: ' + (r.sentCount || 0) + ' पाठवले.'); loadAll(); }
    });
    $('qaUnpaidWaBtn').addEventListener('click', function () { $('runUnpaidWaBtn').click(); });
    $('qaUnpaidCallBtn').addEventListener('click', async function () {
      var r = await apiJson('POST', '/api/system/payments/enqueue-calls', { tenant_slug: state.tenant, limit: 25 });
      if (r && r.ok) { toast('Dograh कॉल: ' + (r.initiatedCount || 0) + ' सुरू, ' + (r.queuedCount || 0) + ' रांगेत.'); loadAll(); }
    });
    $('qaExportMisBtn').addEventListener('click', function () { exportAllMis('xlsx'); });
    $('repExportMisBtn').addEventListener('click', function () { exportAllMis('xlsx'); });

    $('paySearchBtn').addEventListener('click', loadInvoicesOnly);
    ['payStatusFilter', 'payAgingFilter', 'payCallFilter'].forEach(function (id) { $(id).addEventListener('change', loadInvoicesOnly); });
    $('invExportXlsxBtn').addEventListener('click', function () { exportAllMis('xlsx'); });
    $('invExportCsvBtn').addEventListener('click', function () { exportAllMis('csv'); });
    $('callRefreshBtn').addEventListener('click', loadAll);
    $('callStatusFilter').addEventListener('change', loadAll);

    $('cfgPaySaveBtn').addEventListener('click', async function () {
      var r = await apiJson('PATCH', '/api/system/payments/config', {
        tenant_slug: state.tenant,
        auto_wa_on_paid: $('cfgAutoWaPaid').checked,
        auto_call_on_unpaid: $('cfgAutoCallUnpaid').checked,
        payment_paid_template_name: $('cfgPaidTplName').value.trim(),
        payment_paid_message_template: $('cfgPaidMsgText').value.trim()
      });
      if (r && r.ok) toast('Payment Settings जतन झाले.');
    });

    var dz = $('payDropzone'), fi = $('payFileInput');
    dz.addEventListener('click', function () { fi.click(); });
    dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('is-over'); });
    dz.addEventListener('dragleave', function () { dz.classList.remove('is-over'); });
    dz.addEventListener('drop', function (e) {
      e.preventDefault(); dz.classList.remove('is-over');
      if (e.dataTransfer.files && e.dataTransfer.files.length) { fi.files = e.dataTransfer.files; $('payDropName').textContent = e.dataTransfer.files[0].name; }
    });
    fi.addEventListener('change', function () { if (fi.files[0]) $('payDropName').textContent = fi.files[0].name; });

    $('payUploadForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      var f = fi.files[0];
      if (!f) { toast('आधी Payment Excel/CSV फाइल निवडा.'); return; }
      $('payUploadSubmitBtn').disabled = true;
      var fd = new FormData();
      fd.append('file', f);
      fd.append('tenant_slug', state.tenant);
      fd.append('auto_notify_paid', $('payAutoWaPaid').checked ? 'true' : 'false');
      fd.append('auto_call_unpaid', $('payAutoCallUnpaid').checked ? 'true' : 'false');
      fd.append('force_template', $('payForceTpl').checked ? 'true' : 'false');
      try {
        var res = await fetch('/api/system/payments/upload', { method: 'POST', body: fd });
        var d = await res.json().catch(function () { return {}; });
        $('payUploadResult').innerHTML =
          '<div class="kv-row"><span>फाइल</span><strong>' + esc(f.name) + '</strong></div>' +
          '<div class="kv-row"><span>निकाल</span><strong>' + (res.ok ? 'यशस्वी' : 'अयशस्वी') + '</strong></div>' +
          '<div class="kv-row"><span>Paid / Unpaid</span><strong>' + esc((d.paidCount ?? '-') + ' / ' + (d.unpaidCount ?? '-')) + '</strong></div>';
        if (res.ok) { toast('Payment Excel प्रक्रिया पूर्ण!'); loadAll(); }
        else toast(d.error || 'Upload failed');
      } finally {
        $('payUploadSubmitBtn').disabled = false;
      }
    });

    $('paySampleXlsxBtn').addEventListener('click', function () {
      exportTable('sample-payment-sheet',
        ['Invoice No', 'RMF Code', 'Franchisee Name', 'WhatsApp No', 'State', 'City', 'Billing Date', 'Due Date', 'Total Amount', 'Paid Amount', 'Payment Status'],
        [
          ['INV-2026-101', 'RMF-1024', 'Sai Traders', '919812345612', 'Maharashtra', 'Pune', '2026-12-20', '2026-12-25', 24500, 24500, 'PAID'],
          ['INV-2026-102', 'RMF-1187', 'Ganesh Agency', '919823456748', 'Maharashtra', 'Nashik', '2026-12-10', '2026-12-15', 18200, 0, 'UNPAID']
        ], 'xlsx');
    });
  }

  bind();
  setView(((window.location && window.location.hash) || '#dashboard').slice(1));
  loadAll();
})();
