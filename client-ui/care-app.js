(function () {
  'use strict';

  var VIEWS = {
    inbox: { title: 'मुख्य तिकीट इनबॉक्स', sub: 'तक्रार निवारण, नुकसान दावे, SLA आणि WhatsApp उत्तरे' },
    faq: { title: 'FAQ बॉट व तयार उत्तरे', sub: 'स्वयंचलित WhatsApp उत्तरे व १-क्लिक Macros' },
    calling: { title: 'AI कॉलिंग व रेकॉर्डिंग', sub: 'Dograh कॉलिंग लॉग, ऑडिओ व संभाषण समरी' },
    reports: { title: 'SLA व विभाग अहवाल', sub: 'विभागनिहाय भार, FRT, MTTR आणि CSAT अहवाल' }
  };

  var ICONS = {
    ticket: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8a2 2 0 012-2h12a2 2 0 012 2v2a2 2 0 000 4v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2a2 2 0 000-4z"/><path d="M12 7v10"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.6L16 9.5"/></svg>',
    truck: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h11v9H3z"/><path d="M14 9h4l3 3v3h-7z"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="18" r="2"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15 9 22 9 16.5 14 18.5 21 12 17 5.5 21 7.5 14 2 9 9 9"/></svg>'
  };

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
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
    view: 'inbox',
    tenant: 'default-client',
    user: null,
    tickets: [],
    stats: {},
    faqs: [],
    macros: [],
    calls: []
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
    var s = String(st || 'OPEN').toUpperCase();
    var cls = s === 'RESOLVED' || s === 'CLOSED' ? 'ok' : (s === 'WAITING_VENDOR' || s === 'IN_PROGRESS' ? 'info' : 'warn');
    return '<span class="badge ' + cls + '">' + esc(s) + '</span>';
  }

  function priBadge(pri) {
    var p = String(pri || 'MEDIUM').toUpperCase();
    var cls = p === 'URGENT' || p === 'HIGH' ? 'bad' : (p === 'LOW' ? 'mute' : 'warn');
    return '<span class="badge ' + cls + '">' + esc(p) + '</span>';
  }

  function kpiCard(c) {
    return '<article class="kpi tone-' + esc(c.tone || 'blue') + '">' +
      '<span class="kpi-ico">' + (ICONS[c.icon] || ICONS.ticket) + '</span>' +
      '<div class="kpi-text"><span class="kpi-label">' + esc(c.label) + '</span>' +
      '<strong class="kpi-value">' + esc(c.value) + '</strong>' +
      '<span class="kpi-sub">' + esc(c.sub || '') + '</span></div></article>';
  }

  function openModal(title, html) {
    $('careModalTitle').textContent = title;
    $('careModalBody').innerHTML = html;
    $('careModalBackdrop').classList.add('is-open');
  }
  function closeModal() { $('careModalBackdrop').classList.remove('is-open'); }

  function exportTable(filename, headers, rows, fmt) {
    if (!rows.length) { toast('डाउनलोड करण्यासाठी नोंदी नाहीत.'); return; }
    var blob, ext = 'csv';
    if ((fmt || 'xlsx') === 'xlsx' && window.CBXlsxExport && typeof window.CBXlsxExport.buildXlsxBlob === 'function') {
      blob = window.CBXlsxExport.buildXlsxBlob([{ name: 'CustomerCare', headers: headers, rows: rows }]);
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

  function renderInbox() {
    var st = state.stats || {};
    var openTot = Number(st.open_count || 0) + Number(st.in_progress_count || 0);
    $('careKpiGrid').innerHTML = [
      { label: 'सक्रिय Tickets', value: String(openTot), sub: 'एकूण: ' + (st.total || 0), tone: 'blue', icon: 'ticket' },
      { label: 'तातडीचे (Urgent)', value: String(st.urgent_open_count || 0), sub: '2h SLA प्राधान्य', tone: 'red', icon: 'alert' },
      { label: 'SLA Breached', value: String(st.sla_breached_count || 0), sub: 'मुदत उलटलेली', tone: 'amber', icon: 'clock' },
      { label: 'Warehouse / Logistics', value: (st.warehouse_open || 0) + ' / ' + (st.logistics_open || 0), sub: 'नुकसान vs विलंब', tone: 'teal', icon: 'truck' },
      { label: 'सरासरी FRT / पूर्ण', value: (st.avg_frt_min || '0') + 'm / ' + (st.resolved_count || 0), sub: 'MTTR: ' + (st.avg_mttr_hours || '-') + 'h', tone: 'green', icon: 'check' },
      { label: 'CSAT रेटिंग', value: st.csat_avg ? (st.csat_avg + ' / 5') : '—', sub: (st.csat_count || 0) + ' मते', tone: 'slate', icon: 'star' }
    ].map(kpiCard).join('');

    $('tktCountTag').textContent = state.tickets.length + ' तिकीटे';
    setTable('careTableBody', 'pager-careTableBody', state.tickets.map(function (t) {
      var slaBadge = t.sla_breached ? '<span class="badge bad">SLA Breached</span>' : '<span class="badge ok">On Track</span>';
      return '<tr>' +
        '<td class="mono"><strong>' + esc(t.ticket_number) + '</strong><br><small style="color:var(--muted)">' + esc(t.source_channel || '') + '</small></td>' +
        '<td><strong>' + esc(t.enterprise_name) + '</strong><br><small style="color:var(--muted)">' + esc((t.city || '-') + ', ' + (t.state || '-')) + '</small></td>' +
        '<td style="max-width:260px">' + esc(String(t.original_message || t.ai_summary || '-').slice(0, 90)) + '</td>' +
        '<td><strong>' + esc(t.department) + '</strong><div style="margin-top:4px">' + priBadge(t.priority) + '</div></td>' +
        '<td>' + slaBadge + '<div style="margin-top:4px;font-size:12px;color:var(--muted)">' + esc(t.assigned_agent || 'Unassigned') + '</div></td>' +
        '<td>' + statusBadge(t.status) + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-open-tkt="' + esc(t.id) + '">उघडा / उत्तर</button></td>' +
        '</tr>';
    }), 'फिल्टरमध्ये कोणतेही Ticket नाही.');
  }

  function renderFaqsAndMacros() {
    setTable('faqTableBody', 'pager-faqTableBody', state.faqs.map(function (f) {
      var kws = Array.isArray(f.keywords) ? f.keywords.join(', ') : String(f.keywords || '');
      return '<tr><td><span class="badge info">' + esc(f.category) + '</span></td>' +
        '<td class="mono">' + esc(f.language_code) + '</td>' +
        '<td><strong>' + esc(f.question) + '</strong><br><small style="color:var(--muted)">' + esc(String(f.answer_text || '').slice(0, 90)) + '</small></td>' +
        '<td>' + esc(kws) + '</td><td class="num">' + esc(f.hit_count || 0) + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-del-faq="' + esc(f.id) + '">हटवा</button></td></tr>';
    }), 'अजून FAQ नाहीत.', 8);

    $('macroTableBody').innerHTML = state.macros.map(function (m) {
      return '<tr><td><strong>' + esc(m.title) + '</strong></td><td>' + esc(m.department) + '</td>' +
        '<td>' + esc(String(m.body_text || '').slice(0, 90)) + '</td><td class="mono">' + esc(m.resolution_code || '—') + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-del-macro="' + esc(m.id) + '">हटवा</button></td></tr>';
    }).join('') || '<tr><td colspan="5" class="empty">अजून Macros नाहीत.</td></tr>';
  }

  function renderCalls() {
    $('careCallTag').textContent = state.calls.length + ' कॉल';
    setTable('careCallTableBody', 'pager-careCallTableBody', state.calls.map(function (c) {
      var st = String(c.call_status || 'QUEUED').toUpperCase();
      var cls = st === 'COMPLETED' ? 'ok' : (st === 'FAILED' ? 'bad' : 'warn');
      return '<tr><td class="mono">' + esc(String(c.created_at || '').slice(0, 16).replace('T', ' ')) + '</td>' +
        '<td><strong>' + esc(c.enterprise_name || '-') + '</strong></td>' +
        '<td class="mono">' + esc(c.whatsapp_no || '—') + '</td>' +
        '<td>' + esc(c.call_disposition || c.ai_summary || '—') + '</td>' +
        '<td>' + esc(c.department_routed || 'SUPPORT') + '</td>' +
        '<td><span class="badge ' + cls + '">' + esc(st) + '</span></td>' +
        '<td class="num">' + esc((c.duration_sec || 0) + 's') + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-open-ccall="' + esc(c.id) + '">' + (c.recording_url ? 'ऐका / पहा' : 'Sync') + '</button></td></tr>';
    }), 'कॉलिंग नोंदी नाहीत.');
  }

  function renderReports() {
    var st = state.stats || {};
    var depts = [
      { label: 'Logistics (विलंब / ट्रॅकिंग)', val: Number(st.logistics_open || 0), tone: 'blue' },
      { label: 'Warehouse (नुकसान / शॉर्टेज)', val: Number(st.warehouse_open || 0), tone: 'red' },
      { label: 'Accounts (बिलिंग / क्रेडिट नोट)', val: Number(st.accounts_open || 0), tone: 'amber' },
      { label: 'Support (सामान्य चौकशी)', val: Number(st.support_open || 0), tone: 'teal' }
    ];
    var max = Math.max.apply(null, depts.map(function (d) { return d.val; }).concat([1]));
    $('careDeptBars').innerHTML = depts.map(function (d) {
      var pct = Math.round(d.val / max * 100);
      return '<div><div class="prog-top"><span>' + esc(d.label) + '</span><strong>' + d.val + ' सक्रिय</strong></div>' +
        '<div class="prog-track"><span class="prog-fill tone-' + d.tone + '" style="width:' + pct + '%"></span></div></div>';
    }).join('');

    $('careSlaSummary').innerHTML =
      '<div class="kv-row"><span>एकूण Tickets</span><strong>' + esc(st.total || 0) + '</strong></div>' +
      '<div class="kv-row"><span>सोडवलेले (Resolved / Closed)</span><strong>' + esc(st.resolved_count || 0) + '</strong></div>' +
      '<div class="kv-row"><span>SLA Breached</span><strong>' + esc(st.sla_breached_count || 0) + '</strong></div>' +
      '<div class="kv-row"><span>सरासरी पहिला प्रतिसाद (FRT)</span><strong>' + esc((st.avg_frt_min || '0') + ' मिनिटे') + '</strong></div>' +
      '<div class="kv-row"><span>सरासरी निराकरण वेळ (MTTR)</span><strong>' + esc((st.avg_mttr_hours || '0') + ' तास') + '</strong></div>' +
      '<div class="kv-row"><span>पुन्हा उघडलेले (Reopened)</span><strong>' + esc(st.reopened_total || 0) + '</strong></div>';
  }

  async function openTicketModal(ticketId) {
    var actorName = (state.user && state.user.username) || 'care_agent';
    apiJson('POST', '/api/system/care/tickets/' + encodeURIComponent(ticketId) + '/viewing', { tenant_slug: state.tenant, actor: actorName });

    var res = await apiJson('GET', '/api/system/care/tickets/' + encodeURIComponent(ticketId) + '?tenant_slug=' + encodeURIComponent(state.tenant));
    if (!res || !res.ok) return;
    var t = res.ticket || {};
    var items = res.items || [];
    var events = res.events || [];

    var winBadge = t.careWindowActive
      ? '<span class="badge ok">24h विंडो सुरू (' + esc(t.careWindowHoursLeft || 0) + 'h बाकी · थेट उत्तर)</span>'
      : '<span class="badge warn">24h संपले — Template वापरणार</span>';
    var takeoverHtml = t.human_takeover_until ? '<span class="badge info">Human Takeover सक्रिय</span>' : '';
    var viewerWarn = (t.viewing_by && t.viewing_by !== actorName) ? '<div style="margin:8px 0;padding:8px 10px;border-radius:8px;background:var(--amber-soft);font-size:13px">सावधान: <strong>' + esc(t.viewing_by) + '</strong> सध्या हे तिकीट पाहत आहेत.</div>' : '';

    var mediaArr = Array.isArray(t.media_urls_json) ? t.media_urls_json : [];
    var mediaHtml = mediaArr.length
      ? '<div style="margin:10px 0"><strong style="font-size:13px">संलग्न नुकसान / बॉक्स फोटो:</strong><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">' +
        mediaArr.map(function (m) {
          var mid = typeof m === 'string' ? m : (m.mediaId || m.id || '');
          return mid ? '<a href="/api/system/whatsapp/media/' + encodeURIComponent(mid) + '" target="_blank" rel="noopener"><img src="/api/system/whatsapp/media/' + encodeURIComponent(mid) + '" alt="Ticket Media" style="max-width:140px;max-height:110px;border-radius:8px;border:1px solid var(--line)"></a>' : '';
        }).join('') + '</div></div>'
      : '';

    var itemsHtml = items.length
      ? '<div style="margin:12px 0"><strong style="font-size:13px">ऑर्डर वस्तू व नुकसान नोंद:</strong><div class="table-wrap" style="margin-top:6px"><table><thead><tr><th>उत्पादन / बिल</th><th class="num">Qty</th><th class="num">नुकसान Qty</th><th>स्थिती</th><th>Save</th></tr></thead><tbody>' +
        items.map(function (it) {
          return '<tr><td>' + esc(it.product_name || '-') + '<br><small class="mono">' + esc(it.invoice_no || '') + '</small></td>' +
            '<td class="num">' + esc(it.qty) + '</td>' +
            '<td class="num"><input type="number" min="0" data-iqty="' + esc(it.id) + '" value="' + esc(it.issue_qty || 0) + '" style="width:65px;padding:4px 6px;border:1px solid var(--line-strong);border-radius:6px"></td>' +
            '<td><select data-ist="' + esc(it.id) + '" style="padding:4px 6px;border:1px solid var(--line-strong);border-radius:6px">' +
              ['PENDING', 'OK', 'DAMAGED', 'SHORTAGE', 'REPLACEMENT_SENT', 'CREDITED'].map(function (s) {
                return '<option value="' + s + '"' + (it.item_status === s ? ' selected' : '') + '>' + s + '</option>';
              }).join('') +
            '</select></td>' +
            '<td><button class="btn btn-sm" type="button" data-save-item="' + esc(it.id) + '">✓</button></td></tr>';
        }).join('') +
        '</tbody></table></div></div>'
      : '';

    var macroOpts = '<option value="">-- तयार उत्तर (Macro) निवडा --</option>' +
      state.macros.map(function (m) { return '<option value="' + esc(m.body_text) + '" data-res="' + esc(m.resolution_code || '') + '">' + esc(m.title) + ' (' + esc(m.department) + ')</option>'; }).join('');

    openModal('Ticket ' + t.ticket_number + ' · ' + (t.enterprise_name || ''),
      viewerWarn +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">' + statusBadge(t.status) + priBadge(t.priority) + winBadge + takeoverHtml + '</div>' +
      '<div class="kv" style="margin-bottom:10px">' +
        '<div class="kv-row"><span>मोबाईल / शहर</span><strong>' + esc((t.whatsapp_no || '—') + ' · ' + (t.city || '-') + ', ' + (t.state || '-')) + '</strong></div>' +
        '<div class="kv-row"><span>मूळ तक्रार</span><strong>' + esc(t.original_message || '—') + '</strong></div>' +
        '<div class="kv-row"><span>AI समरी</span><strong>' + esc(t.ai_summary || '—') + '</strong></div>' +
      '</div>' +
      mediaHtml + itemsHtml +
      '<div class="form-grid" style="margin-top:10px">' +
        '<div class="field"><label>तयार उत्तर (Macro)</label><select id="mCareMacro">' + macroOpts + '</select></div>' +
        '<div class="field"><label>विभाग / स्थिती</label><div style="display:flex;gap:6px"><select id="mCareDept">' +
          ['LOGISTICS', 'WAREHOUSE', 'ACCOUNTS', 'SUPPORT'].map(function (d) { return '<option value="' + d + '"' + (t.department === d ? ' selected' : '') + '>' + d + '</option>'; }).join('') +
        '</select><select id="mCareStatus">' +
          ['OPEN', 'IN_PROGRESS', 'WAITING_VENDOR', 'RESOLVED', 'CLOSED'].map(function (s) { return '<option value="' + s + '"' + (t.status === s ? ' selected' : '') + '>' + s + '</option>'; }).join('') +
        '</select></div></div>' +
        '<div class="field field-full"><label>ग्राहकाला WhatsApp उत्तर</label><textarea id="mCareReply" rows="3">' + esc(t.suggested_reply || '') + '</textarea></div>' +
        '<div class="field"><label>Resolution Code</label><select id="mCareResCode">' +
          ['', 'COURIER_FOLLOWUP', 'REPLACEMENT_SENT', 'CREDIT_NOTE_ISSUED', 'DELIVERED_CONFIRMED'].map(function (rc) {
            return '<option value="' + rc + '"' + (t.resolution_code === rc ? ' selected' : '') + '>' + (rc || '(None)') + '</option>';
          }).join('') +
        '</select></div>' +
        '<div class="field"><label>अंतर्गत टीप (Internal Note)</label><input type="text" id="mCareNote" placeholder="फक्त टीमसाठी नोंद…"></div>' +
      '</div>' +
      '<label style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:13.5px"><input type="checkbox" id="mCareSyncYes" checked> Resolve झाल्यावर मूळ डिस्पॅच YES करा व CSAT पाठवा</label>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">' +
        '<button class="btn btn-primary" type="button" id="mCareSendReplyBtn">WhatsApp उत्तर पाठवा</button>' +
        '<button class="btn btn-auto" type="button" id="mCareResolveBtn">स्थिती / Resolve जतन करा</button>' +
        '<button class="btn" type="button" id="mCareSaveNoteBtn">Note जतन</button>' +
        '<button class="btn" type="button" id="mCareCallBtn">Dograh कॉल करा</button>' +
      '</div>' +
      (events.length ? '<div style="margin-top:14px"><strong style="font-size:13px">घडामोडी (Timeline):</strong><div class="codeblock" style="margin-top:6px">' +
        events.map(function (ev) { return '[' + String(ev.created_at || '').slice(11, 19) + '] ' + ev.actor + ' (' + ev.event_type + '): ' + ev.body; }).join('\n') + '</div></div>' : ''));

    var mb = $('careModalBody');
    function q(id) { return mb.querySelector('#' + id); }
    q('mCareMacro').onchange = function () {
      if (this.value) q('mCareReply').value = this.value;
      var opt = this.options[this.selectedIndex];
      var rc = opt && opt.getAttribute('data-res');
      if (rc) q('mCareResCode').value = rc;
    };
    mb.querySelectorAll('[data-save-item]').forEach(function (btn) {
      btn.onclick = async function () {
        var iid = btn.getAttribute('data-save-item');
        var qtyEl = mb.querySelector('[data-iqty="' + iid + '"]');
        var stEl = mb.querySelector('[data-ist="' + iid + '"]');
        var r = await apiJson('PATCH', '/api/system/care/items/' + encodeURIComponent(iid), {
          tenant_slug: state.tenant,
          item_status: stEl.value,
          issue_qty: Number(qtyEl.value) || 0
        });
        if (r && r.ok) toast('वस्तू स्थिती जतन झाली.');
      };
    });
    q('mCareSendReplyBtn').onclick = async function () {
      var msg = q('mCareReply').value.trim();
      if (!msg) { toast('कृपया उत्तर लिहा.'); return; }
      var r = await apiJson('POST', '/api/system/care/tickets/' + encodeURIComponent(t.id) + '/reply', {
        tenant_slug: state.tenant,
        message: msg,
        next_status: q('mCareStatus').value === 'OPEN' ? 'WAITING_VENDOR' : q('mCareStatus').value,
        actor: actorName,
        human_takeover_hours: 6
      });
      if (r && r.ok) { toast('ग्राहकाला WhatsApp उत्तर पाठवले.'); closeModal(); loadAll(); }
    };
    q('mCareResolveBtn').onclick = async function () {
      var nextSt = q('mCareStatus').value === 'OPEN' ? 'RESOLVED' : q('mCareStatus').value;
      var r = await apiJson('PATCH', '/api/system/care/tickets/' + encodeURIComponent(t.id), {
        tenant_slug: state.tenant,
        status: nextSt,
        department: q('mCareDept').value,
        resolution_code: q('mCareResCode').value || null,
        sync_group_yes: q('mCareSyncYes').checked,
        send_csat: q('mCareSyncYes').checked && (nextSt === 'RESOLVED' || nextSt === 'CLOSED'),
        actor: actorName
      });
      if (r && r.ok) { toast('Ticket ' + nextSt + ' अपडेट झाले.'); closeModal(); loadAll(); }
    };
    q('mCareSaveNoteBtn').onclick = async function () {
      var note = q('mCareNote').value.trim();
      if (!note) { toast('Note लिहा.'); return; }
      var r = await apiJson('POST', '/api/system/care/tickets/' + encodeURIComponent(t.id) + '/note', { tenant_slug: state.tenant, note: note, actor: actorName });
      if (r && r.ok) { toast('Internal note जतन झाली.'); openTicketModal(t.id); }
    };
    q('mCareCallBtn').onclick = async function () {
      var r = await apiJson('POST', '/api/system/calling/enqueue', {
        tenant_slug: state.tenant,
        mode: 'SINGLE_VENDOR',
        whatsapp_no: t.whatsapp_no,
        enterprise_name: t.enterprise_name,
        call_topic: 'Support Ticket ' + t.ticket_number + ': ' + (t.ai_summary || t.original_message || ''),
        limit: 1
      });
      if (r && r.ok) toast('Dograh कॉल सुरू झाला.');
    };
  }

  function openCallModal(callId) {
    var c = state.calls.filter(function (x) { return String(x.id) === String(callId); })[0];
    if (!c) return;
    openModal('कॉल तपशील · ' + (c.enterprise_name || ''),
      '<div class="kv" style="margin-bottom:12px">' +
        '<div class="kv-row"><span>मोबाईल / स्थिती</span><strong>' + esc(c.whatsapp_no || '—') + ' · ' + esc(c.call_status) + '</strong></div>' +
        '<div class="kv-row"><span>Disposition</span><strong>' + esc(c.call_disposition || '—') + '</strong></div>' +
      '</div>' +
      (c.recording_url ? '<audio controls style="width:100%;margin-bottom:10px" src="/api/system/calling/recording/' + encodeURIComponent(c.id) + '?tenant_slug=' + encodeURIComponent(state.tenant) + '"></audio>' : '') +
      (c.transcript_text || c.ai_summary ? '<div class="codeblock">' + esc(c.ai_summary || '') + (c.transcript_text ? '\n\n' + esc(c.transcript_text) : '') + '</div>' : '<p class="card-note">रेकॉर्डिंग अद्याप उपलब्ध नाही.</p>') +
      '<div style="margin-top:12px"><button class="btn btn-primary" type="button" id="mCareSyncCallBtn">Dograh कडून Sync करा</button></div>');
    $('careModalBody').querySelector('#mCareSyncCallBtn').onclick = async function () {
      var r = await apiJson('POST', '/api/system/calling/runs/' + encodeURIComponent(c.id) + '/sync?tenant_slug=' + encodeURIComponent(state.tenant), {});
      if (r && r.ok) { toast('कॉल Sync पूर्ण झाले.'); closeModal(); loadAll(); }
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

  async function loadTicketsOnly() {
    var qs = new URLSearchParams({
      tenant_slug: state.tenant,
      department: ($('careDeptFilter') && $('careDeptFilter').value) || 'ALL',
      status: ($('careStatusFilter') && $('careStatusFilter').value) || 'ALL',
      priority: ($('carePriorityFilter') && $('carePriorityFilter').value) || 'ALL',
      sla_breached: ($('careSlaFilter') && $('careSlaFilter').value) || 'ALL',
      search: ($('careSearchInput') && $('careSearchInput').value.trim()) || ''
    });
    var tRes = await apiJson('GET', '/api/system/care/tickets?' + qs.toString());
    if (tRes && tRes.ok) {
      state.tickets = tRes.tickets || [];
      state.stats = tRes.stats || {};
      renderInbox();
      renderReports();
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
      call_status: ($('careCallStatusFilter') && $('careCallStatusFilter').value) || 'ALL',
      search: ($('careCallSearch') && $('careCallSearch').value.trim()) || '',
      limit: '100'
    });

    var [tRes, fRes, mRes, cRes] = await Promise.all([
      apiJson('GET', '/api/system/care/tickets?tenant_slug=' + encodeURIComponent(state.tenant)),
      apiJson('GET', '/api/system/faqs?tenant_slug=' + encodeURIComponent(state.tenant)),
      apiJson('GET', '/api/system/care/macros?tenant_slug=' + encodeURIComponent(state.tenant)),
      apiJson('GET', '/api/system/calling/logs?' + callQs.toString())
    ]);

    var ok = Boolean(tRes && tRes.ok);
    $('connPill').classList.toggle('is-live', ok);
    $('connPill').classList.toggle('is-demo', !ok);
    $('connText').textContent = ok ? 'लाइव्ह कनेक्टेड' : 'ऑफलाइन';
    $('sideConn').textContent = ok ? 'लाइव्ह Customer Care · सुरक्षित' : 'कनेक्शन तपासा';

    if (tRes && tRes.ok) { state.tickets = tRes.tickets || []; state.stats = tRes.stats || {}; }
    if (fRes && fRes.ok) state.faqs = fRes.faqs || [];
    if (mRes && mRes.ok) state.macros = mRes.macros || [];
    if (cRes && cRes.ok) state.calls = cRes.calls || [];

    renderInbox();
    renderFaqsAndMacros();
    renderCalls();
    renderReports();
  }

  function setView(v) {
    if (!VIEWS[v]) v = 'inbox';
    state.view = v;
    document.querySelectorAll('.view').forEach(function (el) { el.classList.toggle('is-active', el.id === 'view-' + v); });
    document.querySelectorAll('.nav-item[data-view]').forEach(function (b) { b.classList.toggle('is-active', b.getAttribute('data-view') === v); });
    $('viewTitle').textContent = VIEWS[v].title;
    $('viewSub').textContent = VIEWS[v].sub;
  }

  function exportCareMis(fmt) {
    exportTable('customer-care-mis-' + new Date().toISOString().slice(0, 10),
      ['Ticket #', 'Franchisee', 'RMF', 'WhatsApp', 'State', 'City', 'Department', 'Priority', 'Status', 'SLA Breached', 'Assigned Agent', 'Original Complaint', 'AI Summary', 'Resolution'],
      state.tickets.map(function (t) {
        return [t.ticket_number, t.enterprise_name, t.rmf_code || '', t.whatsapp_no || '', t.state || '', t.city || '', t.department, t.priority, t.status, t.sla_breached ? 'YES' : 'NO', t.assigned_agent || '', t.original_message || '', t.ai_summary || '', t.resolution_code || ''];
      }), fmt || 'xlsx');
  }

  function bind() {
    $('nav').addEventListener('click', function (e) {
      var b = e.target.closest('.nav-item[data-view]');
      if (b) window.location.hash = b.getAttribute('data-view');
    });
    window.addEventListener('hashchange', function () { setView((window.location.hash || '#inbox').slice(1)); });
    $('careModalClose').addEventListener('click', closeModal);
    $('careModalBackdrop').addEventListener('click', function (e) { if (e.target === $('careModalBackdrop')) closeModal(); });

    document.addEventListener('click', function (e) {
      var p = e.target.closest('[data-page]');
      if (p) {
        var pid = p.getAttribute('data-page');
        if (PAGERS[pid]) { PAGERS[pid].page += Number(p.getAttribute('data-dir')); paintTable(pid); }
        return;
      }
      var ot = e.target.closest('[data-open-tkt]');
      if (ot) { openTicketModal(ot.getAttribute('data-open-tkt')); return; }
      var oc = e.target.closest('[data-open-ccall]');
      if (oc) { openCallModal(oc.getAttribute('data-open-ccall')); return; }
      var df = e.target.closest('[data-del-faq]');
      if (df) {
        apiJson('DELETE', '/api/system/faqs/' + encodeURIComponent(df.getAttribute('data-del-faq')) + '?tenant_slug=' + encodeURIComponent(state.tenant)).then(function (r) {
          if (r && r.ok) { toast('FAQ हटवले.'); loadAll(); }
        });
        return;
      }
      var dm = e.target.closest('[data-del-macro]');
      if (dm) {
        apiJson('DELETE', '/api/system/care/macros/' + encodeURIComponent(dm.getAttribute('data-del-macro')) + '?tenant_slug=' + encodeURIComponent(state.tenant)).then(function (r) {
          if (r && r.ok) { toast('Macro हटवले.'); loadAll(); }
        });
      }
    });

    $('refreshBtn').addEventListener('click', loadAll);
    $('careAutoAssignBtn').addEventListener('click', async function () {
      var r = await apiJson('POST', '/api/system/care/tickets/auto-assign', { tenant_slug: state.tenant, limit: 25 });
      if (r && r.ok) { toast('Auto-Assign: ' + (r.assignedCount || 0) + ' तिकीटे नेमली.'); loadAll(); }
    });
    $('checkSlaBtn').addEventListener('click', async function () {
      var r = await apiJson('POST', '/api/system/care/check-sla', { tenant_slug: state.tenant });
      if (r && r.ok) { toast('SLA तपासणी पूर्ण: ' + (r.newlyBreachedCount ?? 0) + ' नवीन breach.'); loadAll(); }
    });
    $('newTicketBtn').addEventListener('click', function () {
      openModal('नवीन Customer Care Ticket',
        '<div class="form-grid">' +
          '<div class="field"><label>फ्रँचायझी / वेंडर नाव</label><input type="text" id="nTkName" placeholder="उदा. साई ट्रेडर्स"></div>' +
          '<div class="field"><label>WhatsApp नंबर</label><input type="text" id="nTkPhone" placeholder="9198XXXXXXXX"></div>' +
          '<div class="field field-full"><label>तक्रार / विषय</label><textarea id="nTkMsg" rows="3" placeholder="उदा. २ बॉक्स तुटलेले मिळाले…"></textarea></div>' +
        '</div>' +
        '<div style="margin-top:14px"><button class="btn btn-primary" type="button" id="nTkSubmitBtn">Ticket तयार करा</button></div>');
      var mb = $('careModalBody');
      mb.querySelector('#nTkSubmitBtn').onclick = async function () {
        var msg = mb.querySelector('#nTkMsg').value.trim();
        if (!msg) { toast('कृपया तक्रार लिहा.'); return; }
        var r = await apiJson('POST', '/api/system/care/triage', {
          tenant_slug: state.tenant,
          enterprise_name: mb.querySelector('#nTkName').value.trim() || 'Vendor',
          whatsapp_no: mb.querySelector('#nTkPhone').value.trim(),
          message_text: msg,
          source_channel: 'WHATSAPP_CUSTOM',
          notify_department: true
        });
        if (r && r.ok) { toast('नवीन Ticket तयार झाले.'); closeModal(); loadAll(); }
      };
    });

    $('careSearchBtn').addEventListener('click', loadTicketsOnly);
    ['careDeptFilter', 'careStatusFilter', 'carePriorityFilter', 'careSlaFilter'].forEach(function (id) {
      $(id).addEventListener('change', loadTicketsOnly);
    });
    $('careExportXlsxBtn').addEventListener('click', function () { exportCareMis('xlsx'); });
    $('careExportCsvBtn').addEventListener('click', function () { exportCareMis('csv'); });
    $('repCareExportBtn').addEventListener('click', function () { exportCareMis('xlsx'); });

    $('careCallRefreshBtn').addEventListener('click', loadAll);
    $('careCallStatusFilter').addEventListener('change', loadAll);

    $('botTestBtn').addEventListener('click', async function () {
      var msg = $('botTestMsg').value.trim();
      if (!msg) { toast('प्रश्न लिहा.'); return; }
      $('botTestOut').textContent = 'विचार करत आहे…';
      var r = await apiJson('POST', '/api/system/chatbot', { tenant_slug: state.tenant, message_text: msg, notify_department: false });
      $('botTestOut').textContent = (r && r.replyText) ? ('[' + (r.mode || 'BOT') + '] ' + r.replyText) : 'उत्तर उपलब्ध नाही.';
    });

    $('newFaqSaveBtn').addEventListener('click', async function () {
      var q = $('newFaqQ').value.trim(), a = $('newFaqAns').value.trim();
      if (!q || !a) { toast('प्रश्न आणि उत्तर आवश्यक आहे.'); return; }
      var kws = $('newFaqKws').value.split(',').map(function (k) { return k.trim(); }).filter(Boolean);
      var r = await apiJson('POST', '/api/system/faqs', {
        tenant_slug: state.tenant,
        category: $('newFaqCat').value,
        language_code: $('newFaqLang').value,
        question: q,
        keywords: kws,
        answer_text: a
      });
      if (r && r.ok) {
        $('newFaqQ').value = ''; $('newFaqKws').value = ''; $('newFaqAns').value = '';
        toast('FAQ जतन झाले.');
        loadAll();
      }
    });

    $('macroSaveBtn').addEventListener('click', async function () {
      var title = $('macroTitle').value.trim(), body = $('macroBody').value.trim();
      if (!title || !body) { toast('शीर्षक आणि संदेश लिहा.'); return; }
      var r = await apiJson('POST', '/api/system/care/macros', {
        tenant_slug: state.tenant,
        title: title,
        department: $('macroDept').value,
        resolution_code: $('macroResCode').value || null,
        body_text: body
      });
      if (r && r.ok) {
        $('macroTitle').value = ''; $('macroBody').value = '';
        toast('Macro जतन झाले.');
        loadAll();
      }
    });
  }

  bind();
  setView(((window.location && window.location.hash) || '#inbox').slice(1));
  loadAll();
})();
