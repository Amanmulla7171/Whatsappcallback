(function () {
  'use strict';

  var MONTHS = ['जानेवारी', 'फेब्रुवारी', 'मार्च', 'एप्रिल', 'मे', 'जून', 'जुलै', 'ऑगस्ट', 'सप्टेंबर', 'ऑक्टोबर', 'नोव्हेंबर', 'डिसेंबर'];

  var ICONS = {
    truck: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h11v9H3z"/><path d="M14 9h4l3 3v3h-7z"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="18" r="2"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.6L16 9.5"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h3l2 5-2.5 1.5a11 11 0 005 5L14 13l5 2v3a2 2 0 01-2 2A15 15 0 013 6a2 2 0 012-2z"/></svg>',
    chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 01-11.6 7.1L4 20l1-4.2A8 8 0 1120 12z"/></svg>',
    ticket: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8a2 2 0 012-2h12a2 2 0 012 2v2a2 2 0 000 4v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2a2 2 0 000-4z"/><path d="M12 7v10"/></svg>'
  };

  var VIEWS = {
    dashboard: { title: 'मुख्य डॅशबोर्ड', sub: 'आजचा कामकाज आढावा' },
    upload: { title: 'Excel Upload', sub: 'दैनिक डिस्पॅच शीट अपलोड करा' },
    dispatch: { title: 'Dispatch Calling Report', sub: 'दिवसभराच्या कॉलचा आढावा' },
    whatsapp: { title: 'WhatsApp Follow-up Report', sub: 'संदेश आणि प्रतिसाद' },
    aicalling: { title: 'AI Calling Agent Report', sub: 'AI कॉलची कामगिरी' },
    chatbot: { title: 'Chatbot', sub: 'ग्राहकांचे प्रश्न आणि उत्तरे' },
    tickets: { title: 'Customer Tickets', sub: 'सर्व तिकीट एका ठिकाणी' },
    reports: { title: 'Reports & Analytics', sub: 'सर्व अहवाल एकत्र' },
    zeroorders: { title: 'Zero-Order Analysis', sub: 'Dormant franchisees आणि त्यांची शेवटची ऑर्डर' },
    settings: { title: 'राज्यनिहाय Follow-up Settings', sub: 'राज्यानुसार फॉलोअप व भाषा नियम' },
    activity: { title: 'Activity Logs', sub: 'सिस्टममधील सर्व हालचाली' },
    n8n: { title: 'सिस्टम व कनेक्शन', sub: 'सुरक्षित सर्व्हर अ‍ॅडॉप्टर स्थिती' }
  };

  var ENDPOINTS = [
    { m: 'GET', p: '/api/riyansh/dashboard?date=YYYY-MM-DD', d: 'संपूर्ण डॅशबोर्डचा लाइव्ह डेटा' },
    { m: 'GET', p: '/api/riyansh/reports/search', d: 'मोठ्या कालावधीचा फिल्टर रिपोर्ट' },
    { m: 'POST', p: '/api/riyansh/upload', d: 'Excel / CSV फाइल अपलोड (CB-01)' },
    { m: 'POST', p: '/api/riyansh/state-settings', d: 'राज्यनिहाय Follow-up व Calling नियम' },
    { m: 'POST', p: '/api/riyansh/action', d: 'Follow-up, Calling, Tickets व Chatbot कार्ये' }
  ];

  function createEmptySnapshot(dateIso) {
    return {
      ok: true,
      date: dateIso,
      tenant: 'default-client',
      brandName: 'Riyansh',
      user: null,
      summary: {
        kpis: [
          { key: 'dispatch', label: 'आजचे Dispatch', value: 0, sub: 'Excel मधील एकूण डिस्पॅच', tone: 'blue', icon: 'truck' },
          { key: 'calling', label: 'आजचे कॉल', value: 0, total: 0, sub: 'Dispatch Day Calls', tone: 'teal', icon: 'phone' }
        ],
        workStatus: [
          { label: 'Dispatch Calling', value: 0, total: 1, tone: 'green' },
          { label: 'आजचे WhatsApp Follow-up', value: 0, total: 1, tone: 'blue' },
          { label: 'Chatbot Solved', value: 0, total: 1, tone: 'teal' },
          { label: 'AI Calling Resolved', value: 0, total: 1, tone: 'amber' }
        ],
        todayTasks: [],
        bot: { tokens: 0, solved: 0, solvedPct: 0, calls: 0, summaryAvailable: false },
        delivery: { total: 0, yes: 0, no: 0, noResponse: 0, pending: 0 },
        pending: [
          { label: 'पहिला Follow-up बाकी', sub: 'बिलिंग + 3 दिवस', value: 0, tone: 'red' },
          { label: 'दुसरा Follow-up बाकी', sub: 'बिलिंग + 5 दिवस', value: 0, tone: 'amber' }
        ],
        reports: [
          { label: 'Dispatch Calling Report', view: 'dispatch' },
          { label: 'WhatsApp Performance Report', view: 'whatsapp' },
          { label: 'Customer Response Report', view: 'whatsapp' },
          { label: 'State-wise Performance', view: 'reports' },
          { label: 'Daily Performance Summary', view: 'reports' }
        ],
        system: []
      },
      dispatchCalling: { kpis: { total: 0, success: 0, notAnswered: 0, failed: 0 }, outcome: [], calls: [], incoming: [] },
      whatsapp: { kpis: { sent: 0, delivered: 0, failed: 0, replied: 0 }, response: [], followups: [], responsePct: [] },
      aiCalling: { kpis: { total: 0, success: 0, noAnswer: 0, escalated: 0 }, status: [], avgDuration: '0m 0s', handover: { value: 0, pct: 0 }, calls: [] },
      tickets: { kpis: { total: 0, solved: 0, pending: 0, escalated: 0 }, recent: [] },
      chatbot: { faqs: [] },
      reports: {
        daily: { dispatch: 0, delivered: 0, pending: 0, series: [] },
        sections: [
          { title: 'A. Dispatch & Calling', items: ['Daily Dispatch Report', 'Dispatch Calling Report', 'Call Duration Report'] },
          { title: 'B. WhatsApp Reports', items: ['First Follow-up Report', 'Second Follow-up Report', 'Customer Response Report'] }
        ],
        digests: []
      },
      stateSettings: {
        states: ['महाराष्ट्र', 'गुजरात', 'कर्नाटक', 'मध्य प्रदेश', 'राजस्थान'],
        rules: {}
      },
      zeroOrders: { windowDays: 15, rows: [] },
      activity: [],
      followup: { dueToday: 0, sent: 0, delivered: 0, failed: 0, notSent: 0, yes: 0, no: 0, noResponse: 0, pending: 0, pendingBucket: 0, replied: 0, byState: [] },
      reportRows: []
    };
  }

  function $(id) { return document.getElementById(id); }

  function todayISO() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function marathiDate(iso) {
    var p = String(iso || '').split('-');
    if (p.length !== 3) return iso;
    var mIdx = Math.max(0, Math.min(11, Number(p[1]) - 1));
    return Number(p[2]) + ' ' + MONTHS[mIdx] + ' ' + p[0];
  }

  function safeCsvScalar(v) {
    var s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return s;
  }

  function csvCell(v) {
    var s = safeCsvScalar(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  // Fixed merge: empty arrays [] from live backend must NEVER fall back to placeholder items
  function merge(base, extra) {
    if (Array.isArray(base)) return Array.isArray(extra) ? extra : base;
    if (base && typeof base === 'object') {
      if (!extra || typeof extra !== 'object') return base;
      var out = {};
      Object.keys(base).forEach(function (k) {
        out[k] = (k in extra) ? merge(base[k], extra[k]) : base[k];
      });
      Object.keys(extra).forEach(function (k) {
        if (!(k in out)) out[k] = extra[k];
      });
      return out;
    }
    return extra === undefined || extra === null ? base : extra;
  }

  var state = {
    view: 'dashboard',
    date: todayISO(),
    tenant: 'default-client',
    data: createEmptySnapshot(todayISO()),
    live: false,
    err: '',
    lastReport: null,
    waRows: [],
    dcRows: [],
    aiRows: [],
    extraWaRows: null,
    extraReportRows: null
  };

  function toast(msg) {
    var w = $('toastWrap');
    if (!w) return;
    var t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    w.appendChild(t);
    setTimeout(function () { t.remove(); }, 3800);
  }

  function openModal(title, htmlContent) {
    if ($('ryModalTitle')) $('ryModalTitle').textContent = title;
    if ($('ryModalBody')) $('ryModalBody').innerHTML = htmlContent;
    if ($('ryModalBackdrop')) $('ryModalBackdrop').classList.add('is-open');
  }

  function closeModal() {
    if ($('ryModalBackdrop')) $('ryModalBackdrop').classList.remove('is-open');
  }

  function kpiCard(c, i) {
    var sub = c.sub || '';
    if (c.total) sub = c.value + ' / ' + c.total + ' · ' + Math.round(Number(c.value) / Math.max(1, Number(c.total)) * 100) + '%' + (c.sub ? ' · ' + c.sub : '');
    return '<article class="kpi tone-' + esc(c.tone || 'blue') + '" style="animation-delay:' + ((i || 0) * 50) + 'ms">' +
      '<span class="kpi-ico">' + (ICONS[c.icon] || ICONS.check) + '</span><div class="kpi-text">' +
      '<span class="kpi-label">' + esc(c.label) + '</span><strong class="kpi-value" data-count="' + esc(c.value) + '">0</strong>' +
      '<span class="kpi-sub">' + esc(sub) + '</span></div></article>';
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

  function legendRows(segments, total) {
    var sum = total || segments.reduce(function (s, x) { return s + Number(x.value || 0); }, 0) || 1;
    return segments.map(function (s) {
      var pct = Math.round(Number(s.value || 0) / sum * 100);
      return '<div class="legend-row"><span class="sw tone-' + esc(s.tone || 'slate') + '"></span>' + esc(s.label) +
        '<span class="n">' + esc(s.value) + ' (' + pct + '%)</span></div>';
    }).join('');
  }

  function bars(items) {
    var list = items && items.length ? items : [{ label: 'YES', value: 0, tone: 'green' }, { label: 'NO', value: 0, tone: 'amber' }];
    var max = Math.max.apply(null, list.map(function (i) { return Number(i.value || 0); })) || 1;
    return '<div class="bars">' + list.map(function (i) {
      return '<div class="bar-col"><span class="bar-val">' + esc(i.value) + '</span>' +
        '<div class="bar-track"><span class="bar-fill tone-' + esc(i.tone || 'blue') + '" style="height:' + Math.max(4, Math.round(Number(i.value || 0) / max * 100)) + '%"></span></div>' +
        '<span class="bar-lab">' + esc(i.label) + '</span></div>';
    }).join('') + '</div>';
  }

  function lineChart(series) {
    var list = series && series.length ? series : [{ time: state.date.slice(5), dispatch: 0, delivered: 0, pending: 0 }];
    var W = 560, H = 190, padX = 34, padTop = 18, padBot = 30;
    var max = 0;
    list.forEach(function (p) { max = Math.max(max, Number(p.dispatch || 0), Number(p.delivered || 0), Number(p.pending || 0)); });
    max = max * 1.18 || 1;
    function x(i) { return padX + i * (W - padX * 2) / Math.max(1, list.length - 1); }
    function y(v) { return H - padBot - (Number(v || 0) / max) * (H - padTop - padBot); }
    function line(key, color) {
      var pts = list.map(function (p, i) { return x(i) + ',' + y(p[key]); }).join(' ');
      var dots = list.map(function (p, i) { return '<circle cx="' + x(i) + '" cy="' + y(p[key]) + '" r="3.4" fill="' + color + '"/>'; }).join('');
      return '<polyline points="' + pts + '" fill="none" stroke="' + color + '" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>' + dots;
    }
    var axis = list.map(function (p, i) {
      return '<text x="' + x(i) + '" y="' + (H - 9) + '" text-anchor="middle" class="axis">' + esc(p.time) + '</text>';
    }).join('');
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="linechart" role="img" aria-label="Daily performance chart">' +
      '<line x1="' + padX + '" y1="' + (H - padBot) + '" x2="' + (W - padX) + '" y2="' + (H - padBot) + '" stroke="rgba(18,35,63,.14)"/>' +
      line('dispatch', 'var(--blue)') + line('delivered', 'var(--green)') + line('pending', 'var(--amber)') + axis + '</svg>';
  }

  function animateCounts() {
    var nodes = document.querySelectorAll('[data-count]');
    var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    nodes.forEach(function (n) {
      var target = Number(n.getAttribute('data-count')) || 0;
      if (reduced || typeof requestAnimationFrame !== 'function') {
        n.textContent = target.toLocaleString('en-IN');
        return;
      }
      var start = null, dur = 480;
      function step(ts) {
        if (!start) start = ts;
        var p = Math.min(1, (ts - start) / dur);
        var val = Math.round(target * (1 - Math.pow(1 - p, 3)));
        n.textContent = val.toLocaleString('en-IN');
        if (p < 1) requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    });
  }

  var PAGERS = {};
  function paintTable(id) {
    var st = PAGERS[id];
    if (!st) return;
    var size = st.size || 10;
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
    st.rows = rows || []; st.empty = empty; st.pager = pagerId; st.size = size || 10; st.page = 1;
    paintTable(id);
  }

  function applyRoleVisibility() {
    var u = state.data.user;
    var portalMode = document.body && document.body.getAttribute ? document.body.getAttribute('data-portal') : '';
    var isSuper = !portalMode && (!u || u.role === 'SUPER_ADMIN');
    if ($('deptLinksLabel')) $('deptLinksLabel').style.display = isSuper ? '' : 'none';
    if ($('navPaymentsLink')) $('navPaymentsLink').style.display = isSuper ? '' : 'none';
    if ($('navCareLink')) $('navCareLink').style.display = isSuper ? '' : 'none';
    if ($('navSystemBtn')) $('navSystemBtn').style.display = isSuper ? '' : 'none';
    if ($('aiDograhCfgBtn')) $('aiDograhCfgBtn').style.display = isSuper ? '' : 'none';

    if (u && $('userBadge')) {
      var statesLabel = (u.allowedStates && u.allowedStates.length) ? ' · ' + u.allowedStates.join(', ') : '';
      $('userBadge').textContent = (u.fullName || u.username) + ' (' + u.role + statesLabel + ')';
    }
    if (state.data.brandName && $('brandTitle')) {
      $('brandTitle').textContent = state.data.brandName;
      if ($('brandMark')) $('brandMark').textContent = state.data.brandName.charAt(0).toUpperCase();
    }
    if ($('tenantInput') && state.data.tenant) {
      $('tenantInput').value = state.data.tenant;
    }
  }

  function renderDashboard() {
    var s = state.data.summary;
    var dashKpis = (s.kpis || []).filter(function (k) { return k.key === 'dispatch' || k.key === 'calling'; });
    $('kpiRow').innerHTML = dashKpis.map(kpiCard).join('');

    var fu = state.data.followup || {};
    var todayRows = (state.data.reportRows || []).filter(function (r) { return r.date === state.date; });
    var vset = {};
    todayRows.forEach(function (r) { if (r.response === 'YES') vset[r.rmfCode] = 1; });
    var vendorCount = Object.keys(vset).length;
    var extraKpis = [
      { label: 'आज पाठवलेले संदेश', value: fu.sent || 0, sub: 'एकूण ' + (fu.dueToday || 0) + ' पैकी', tone: 'blue', icon: 'chat' },
      { label: 'आज कन्फर्म झालेले', value: vendorCount, sub: 'वेंडर', tone: 'green', icon: 'truck' },
      { label: 'कन्फर्म (होय)', value: fu.yes || 0, sub: 'ऑर्डर', tone: 'green', icon: 'check' },
      { label: 'नाही / अडचण (नाही)', value: fu.no || 0, sub: 'ऑर्डर', tone: 'red', icon: 'clock' },
      { label: 'उत्तर नाही — एस्कलेट', value: fu.noResponse || 0, sub: 'ऑर्डर', tone: 'amber', icon: 'phone' },
      { label: 'प्रलंबित / विंडोमध्ये', value: fu.pendingBucket || 0, sub: 'ऑर्डर', tone: 'slate', icon: 'ticket' }
    ];
    $('kpiRow2').innerHTML = extraKpis.map(kpiCard).join('');

    $('workStatus').innerHTML = (s.workStatus || []).map(function (w) {
      var pct = Math.min(100, Math.round(Number(w.value) / Math.max(1, Number(w.total)) * 100));
      return '<div class="prog"><div class="prog-top"><span>' + esc(w.label) + '</span><strong>' + esc(w.value) + ' / ' + esc(w.total) + '</strong></div>' +
        '<div class="prog-track"><span class="prog-fill tone-' + esc(w.tone) + '" style="width:' + pct + '%"></span></div></div>';
    }).join('');

    $('todayTasks').innerHTML = (s.todayTasks || []).map(function (t) {
      var tot = Number(t.total || t.value) || 1;
      var pct = Math.min(100, Math.round(Number(t.value) / tot * 100));
      return '<div class="prog"><div class="prog-top"><span>' + esc(t.label) + '</span><strong>' + esc(t.value) + ' / ' + esc(t.total || t.value) + ' <em style="font-style:normal;color:var(--muted);font-weight:600">(' + pct + '%)</em></strong></div>' +
        '<div class="prog-track"><span class="prog-fill tone-' + esc(t.tone) + '" style="width:' + pct + '%"></span></div></div>';
    }).join('') || '<p class="empty">आजची कामे नोंदवलेली नाहीत.</p>';

    var sys = s.system || [];
    $('systemStatus').innerHTML = sys.map(function (x) {
      var cls = x.tone === 'green' ? 'ok' : (x.tone === 'amber' ? 'warn' : 'bad');
      return '<div class="sys-row"><span>' + esc(x.label) + '</span><span class="badge ' + cls + '">' + esc(x.value) + '</span></div>';
    }).join('') || '<p class="empty">स्थिती लोड होत आहे…</p>';

    var b = s.bot || { tokens: 0, solved: 0, solvedPct: 0, calls: 0, summaryAvailable: false };
    $('botPanel').innerHTML =
      '<div class="mini-grid">' +
        '<div class="mini"><span>आजचे Tokens</span><strong>' + esc(b.tokens) + '</strong></div>' +
        '<div class="mini"><span>Solve झालेले</span><strong>' + esc(b.solved) + ' <em>(' + esc(b.solvedPct) + '%)</em></strong></div>' +
      '</div>' +
      '<div class="mini-grid">' +
        '<div class="mini"><span>आजचे Calls</span><strong>' + esc(b.calls) + '</strong></div>' +
        '<div class="mini"><span>AI Summary</span><strong style="font-size:17px">' + (b.summaryAvailable ? 'उपलब्ध' : 'नाही') + '</strong></div>' +
      '</div>';

    var d = s.delivery || { total: 0, yes: 0, no: 0, noResponse: 0, pending: 0 };
    $('deliveryDonut').innerHTML = donutSVG(
      [
        { value: d.yes, tone: 'green' },
        { value: d.no, tone: 'amber' },
        { value: d.noResponse || 0, tone: 'slate' },
        { value: d.pending || 0, tone: 'red' }
      ],
      d.total, 'एकूण'
    );
    $('deliveryLegend').innerHTML = legendRows(
      [
        { label: 'मिळाले (YES)', value: d.yes, tone: 'green' },
        { label: 'नाही (NO)', value: d.no, tone: 'amber' },
        { label: 'No Response', value: d.noResponse || 0, tone: 'slate' },
        { label: 'Pending', value: d.pending || 0, tone: 'red' }
      ],
      d.total
    );
    var fuMsg = state.data.followup || {};
    $('deliveryMsgNote').textContent = 'संदेश स्थिती: Delivered ' + (fuMsg.delivered || 0) + ' · Failed ' + (fuMsg.failed || 0) + ' · पाठवले नाही ' + (fuMsg.notSent || 0) + ' · एकूण ' + (fuMsg.dueToday || d.total);

    $('pendingList').innerHTML = (s.pending || []).map(function (p) {
      return '<button class="pending-row tone-' + esc(p.tone) + '" type="button" data-goto="whatsapp">' +
        '<span class="pending-main"><strong>' + esc(p.label) + '</strong><small>' + esc(p.sub) + '</small></span>' +
        '<span class="pending-val">' + esc(p.value) + ' ›</span></button>';
    }).join('');

    $('reportsList').innerHTML = (s.reports || []).map(function (r) {
      return '<li><button class="report-row" type="button" data-goto="' + esc(r.view) + '">' + esc(r.label) + '<span>›</span></button></li>';
    }).join('');
  }

  function renderDispatch() {
    var d = state.data.dispatchCalling, k = d.kpis;
    $('dcKpis').innerHTML = [
      { label: 'एकूण कॉल', value: k.total, sub: 'आजचे Dispatch कॉल', tone: 'blue', icon: 'phone' },
      { label: 'कॉल यशस्वी', value: k.success, total: k.total, tone: 'green', icon: 'check' },
      { label: 'उचला नाही', value: k.notAnswered, total: k.total, tone: 'amber', icon: 'clock' },
      { label: 'Failed', value: k.failed, total: k.total, tone: 'red', icon: 'phone' }
    ].map(kpiCard).join('');

    $('dcDonut').innerHTML = donutSVG(d.outcome || [], k.total, 'एकूण कॉल');
    $('dcLegend').innerHTML = legendRows(d.outcome || [], k.total);

    // Fixed: render actual backend d.calls instead of fake random rows
    var all = Array.isArray(d.calls) ? d.calls : [];
    var st = ($('dcStatus') && $('dcStatus').value) || '';
    var q = ($('dcSearch') && $('dcSearch').value || '').trim().toLowerCase();
    var rows = all.filter(function (c) {
      if (st && c.status !== st) return false;
      if (q && (String(c.name || '') + ' ' + String(c.mobile || '')).toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
    state.dcRows = rows;
    $('dcListInfo').textContent = rows.length + ' कॉल · ' + state.date;
    setTable('dcTable', 'pager-dcTable', rows.map(function (c) {
      var cls = c.status === 'यशस्वी' ? 'ok' : (c.status === 'नाही' ? 'warn' : 'bad');
      var recBtn = c.recordingUrl
        ? '<button class="btn btn-sm" type="button" data-open-call="' + esc(c.id) + '" data-call-src="dc">ऐका / तपशील</button>'
        : (c.status === 'यशस्वी' ? '—' : '<button class="btn btn-sm" type="button" data-action="retry-call" data-id="' + esc(c.id) + '" data-phone="' + esc(c.mobile || '') + '" data-name="' + esc(c.name || '') + '">पुन्हा कॉल</button>');
      return '<tr><td>' + esc(c.name) + '</td><td>' + esc(c.time) + '</td>' +
        '<td><span class="badge ' + cls + '">' + esc(c.status) + '</span></td><td class="num">' + esc(c.duration) + '</td><td>' + recBtn + '</td></tr>';
    }), 'या फिल्टरमध्ये कॉल नोंदी नाहीत.');
  }

  function waRange() {
    var p = ($('waPeriod') && $('waPeriod').value) || 'today';
    var t = state.date;
    function iso(x) { return x.toISOString().slice(0, 10); }
    var d = new Date(t + 'T00:00:00');
    if (p === 'today') return { from: t, to: t };
    if (p === 'week') { var w = new Date(d); w.setDate(w.getDate() - 6); return { from: iso(w), to: t }; }
    if (p === 'month') return { from: t.slice(0, 8) + '01', to: t };
    if (p === 'year') return { from: t.slice(0, 4) + '-01-01', to: t };
    return { from: ($('waFrom').value || t), to: ($('waTo').value || t) };
  }

  function waFiltered() {
    var rng = waRange();
    var resp = ($('waResponse') && $('waResponse').value) || '';
    var msg = ($('waMsg') && $('waMsg').value) || '';
    var q = ($('waSearch') && $('waSearch').value || '').trim().toLowerCase();
    var src = state.extraWaRows || state.data.reportRows || [];
    return src.filter(function (r) {
      if (r.date < rng.from || r.date > rng.to) return false;
      if (resp && r.response !== resp) return false;
      if (msg === 'Delivered' && r.waStatus !== 'Delivered') return false;
      if (msg === 'Failed' && r.waStatus !== 'Failed') return false;
      if (msg === 'NotSent' && r.waSent) return false;
      var od = ($('waOrderDate') && $('waOrderDate').value) || '';
      if (od && r.orderDate !== od) return false;
      if (q) {
        var hay = (r.franchisee + ' ' + r.rmfCode + ' ' + r.mobile + ' ' + r.city + ' ' + r.state + ' ' +
          (r.billingNo || '') + ' ' + (r.orderNo || '') + ' ' + (r.orderDate || '') + ' ' + (r.dispatchNo || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    }).sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); });
  }

  function renderWaReport() {
    if (!$('waReportTable')) return;
    if (!$('waFrom').value) $('waFrom').value = state.date;
    if (!$('waTo').value) $('waTo').value = state.date;
    var rng = waRange();
    var rows = waFiltered();
    state.waRows = rows;
    var sent = rows.filter(function (r) { return r.waSent; }).length;
    var delivered = rows.filter(function (r) { return r.waStatus === 'Delivered'; }).length;
    var failed = rows.filter(function (r) { return r.waStatus === 'Failed'; }).length;
    var notSent = rows.filter(function (r) { return !r.waSent; }).length;
    var yes = rows.filter(function (r) { return r.response === 'YES'; }).length;
    var no = rows.filter(function (r) { return r.response === 'NO'; }).length;
    var noresp = rows.filter(function (r) { return r.response === 'No Response'; }).length;
    var pending = rows.filter(function (r) { return r.response === 'Pending'; }).length;
    var replied = yes + no;
    var baaki = rows.length - yes;

    $('waReportInfo').textContent = rng.from + ' ते ' + rng.to + ' · ' + rows.length + ' नोंदी';
    $('waReportStats').innerHTML = [
      { label: 'एकूण Follow-up', value: rows.length },
      { label: 'पाठवले', value: sent },
      { label: 'Delivered', value: delivered },
      { label: 'Failed', value: failed },
      { label: 'पाठवले नाही', value: notSent },
      { label: 'YES (Confirm)', value: yes },
      { label: 'NO', value: no },
      { label: 'No Response', value: noresp },
      { label: 'Pending', value: pending },
      { label: 'Replied', value: replied },
      { label: 'बाकी (Pending Total)', value: baaki }
    ].map(function (x) {
      return '<div class="mini"><span>' + esc(x.label) + '</span><strong>' + esc(x.value) + '</strong></div>';
    }).join('');

    setTable('waReportTable', 'pager-waReportTable', rows.map(function (r) {
      var cls = r.response === 'YES' ? 'ok' : (r.response === 'NO' ? 'bad' : (r.response === 'No Response' ? 'mute' : 'warn'));
      var mcls = !r.waSent ? 'mute' : (r.waStatus === 'Delivered' ? 'ok' : 'bad');
      var mtxt = r.waSent ? r.waStatus : 'पाठवले नाही';
      return '<tr>' +
        '<td class="mono">' + esc(r.date) + '</td>' +
        '<td><strong>' + esc(r.franchisee) + '</strong></td>' +
        '<td class="mono">' + esc(r.rmfCode) + '</td>' +
        '<td class="mono">' + esc(r.mobile) + '</td>' +
        '<td>' + esc(r.state) + ' / ' + esc(r.city) + '</td>' +
        '<td class="mono">' + esc(r.billingNo || '—') + '</td>' +
        '<td class="mono">' + esc(r.orderNo || '—') + '</td>' +
        '<td class="mono">' + esc(r.orderDate || '—') + '</td>' +
        '<td class="mono">' + esc(r.dispatchNo || '—') + '</td>' +
        '<td><span class="badge ' + mcls + '">' + esc(mtxt) + '</span></td>' +
        '<td><span class="badge ' + cls + '">' + esc(r.response) + '</span></td>' +
        '<td>' + (r.response !== 'YES'
          ? '<button class="btn btn-sm" type="button" data-action="send-whatsapp" data-group="' + esc(r.groupId || '') + '" data-id="' + esc(r.rmfCode + '|' + r.orderNo) + '">' + (r.waStatus === 'Failed' ? 'पुन्हा पाठवा' : 'WhatsApp पाठवा') + '</button>'
          : '—') + '</td></tr>';
    }), 'या कालावधीत कोणतेही Follow-up नाही.');
  }

  function renderWhatsapp() {
    var w = state.data.whatsapp;
    var f = state.data.followup || { dueToday: 0, delivered: 0, failed: 0, replied: 0 };
    $('waKpis').innerHTML = [
      { label: 'एकूण संदेश (आज ड्यू)', value: f.dueToday, sub: 'बिलिंग तारीख + राज्य Follow-up दिवस', tone: 'blue', icon: 'chat' },
      { label: 'Delivered', value: f.delivered, total: f.dueToday, tone: 'green', icon: 'check' },
      { label: 'Failed', value: f.failed, total: f.dueToday, tone: 'red', icon: 'chat' },
      { label: 'उत्तर मिळाले', value: f.replied, total: f.delivered, tone: 'teal', icon: 'chat' }
    ].map(kpiCard).join('');

    $('waBars').innerHTML = bars(w.response || []);

    var flist = w.followups || [];
    var fmax = Math.max.apply(null, flist.map(function (x) { return Number(x.value); }).concat([1]));
    $('waFollowups').innerHTML = flist.map(function (item) {
      var pct = Math.round(Number(item.value) / fmax * 100);
      return '<div class="prog"><div class="prog-top"><span>' + esc(item.label) + '</span><strong>' + esc(item.value) + '</strong></div>' +
        '<div class="prog-track"><span class="prog-fill tone-' + esc(item.tone || 'blue') + '" style="width:' + pct + '%"></span></div></div>';
    }).join('');

    $('waResponsePct').innerHTML = (w.responsePct || []).map(function (r) {
      return '<div class="prog"><div class="prog-top"><span>' + esc(r.label) + '</span><strong>' + esc(r.pct) + '%</strong></div>' +
        '<div class="prog-track"><span class="prog-fill tone-' + esc(r.tone || 'blue') + '" style="width:' + Math.min(100, Number(r.pct)) + '%"></span></div></div>';
    }).join('');

    renderWaReport();
  }

  function exportWaReport() {
    var rows = state.waRows || [];
    if (!rows.length) { toast('डाउनलोड करण्यासाठी नोंदी नाहीत.'); return; }
    exportTable('whatsapp-followup-report', ['तारीख', 'फ्रँचायझी', 'RMF कोड', 'मोबाईल', 'राज्य', 'शहर', 'बिलिंग क्र.', 'ऑर्डर क्र.', 'ऑर्डर डेट', 'डिस्पॅच क्र.', 'संदेश स्थिती', 'प्रतिसाद'],
      rows.map(function (r) { return [r.date, r.franchisee, r.rmfCode, r.mobile, r.state, r.city, r.billingNo, r.orderNo, r.orderDate, r.dispatchNo, r.waSent ? r.waStatus : 'पाठवले नाही', r.response]; }), 'xlsx');
  }

  function aiRange() {
    var p = ($('aiPeriod') && $('aiPeriod').value) || 'today';
    var t = state.date;
    function iso(x) { return x.toISOString().slice(0, 10); }
    var d = new Date(t + 'T00:00:00');
    if (p === 'today') return { from: t, to: t };
    if (p === 'week') { var w = new Date(d); w.setDate(w.getDate() - 6); return { from: iso(w), to: t }; }
    if (p === 'month') return { from: t.slice(0, 8) + '01', to: t };
    if (p === 'year') return { from: t.slice(0, 4) + '-01-01', to: t };
    return { from: ($('aiFrom').value || t), to: ($('aiTo').value || t) };
  }

  function aiFiltered() {
    var rng = aiRange();
    var pri = ($('aiPriority') && $('aiPriority').value) || '';
    var dept = ($('aiDept') && $('aiDept').value) || '';
    var dist = ($('aiDistributor') && $('aiDistributor').value) || '';
    var q = ($('aiSearch') && $('aiSearch').value || '').trim().toLowerCase();
    return (state.data.aiCalling.calls || []).filter(function (c) {
      if (c.date < rng.from || c.date > rng.to) return false;
      if (pri && c.priority !== pri) return false;
      if (dept && String(c.department || '').toLowerCase() !== dept.toLowerCase()) return false;
      if (dist && c.distributor !== dist) return false;
      if (q) {
        var hay = (c.caller + ' ' + c.franchisee + ' ' + c.rmfCode + ' ' + c.mobile + ' ' + c.question + ' ' + c.summary).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function renderAiCalling() {
    if (!$('aiTable')) return;
    if (!$('aiFrom').value) $('aiFrom').value = state.date;
    if (!$('aiTo').value) $('aiTo').value = state.date;
    var ds = $('aiDistributor');
    if (ds) {
      var prevDist = ds.value;
      var dists = [];
      (state.data.aiCalling.calls || []).forEach(function (c) { if (c.distributor && dists.indexOf(c.distributor) === -1) dists.push(c.distributor); });
      ds.innerHTML = '<option value="">सर्व डिस्ट्रिब्युटर</option>' + dists.map(function (d) { return '<option value="' + esc(d) + '">' + esc(d) + '</option>'; }).join('');
      if (prevDist) ds.value = prevDist;
    }
    var rng = aiRange();
    var rows = aiFiltered();
    state.aiRows = rows;
    var answered = rows.filter(function (c) { return c.status === 'Answered'; }).length;
    var noans = rows.filter(function (c) { return c.status === 'No Answer'; }).length;
    var human = rows.filter(function (c) { return c.status === 'Human'; }).length;

    $('aiKpis').innerHTML = [
      { label: 'एकूण कॉल', value: rows.length, sub: rng.from + ' ते ' + rng.to, tone: 'blue', icon: 'phone' },
      { label: 'रिसीव्ह केलेले (AI)', value: answered, total: rows.length, tone: 'green', icon: 'check' },
      { label: 'No Answer', value: noans, total: rows.length, tone: 'amber', icon: 'clock' },
      { label: 'Human ने अटेंड केले', value: human, total: rows.length, tone: 'teal', icon: 'ticket' }
    ].map(kpiCard).join('');

    $('aiDonut').innerHTML = donutSVG([
      { value: answered, tone: 'green' }, { value: noans, tone: 'amber' }, { value: human, tone: 'teal' }
    ], rows.length, 'एकूण');
    $('aiLegend').innerHTML = legendRows([
      { label: 'Answered (AI)', value: answered, tone: 'green' },
      { label: 'No Answer', value: noans, tone: 'amber' },
      { label: 'Human', value: human, tone: 'teal' }
    ], rows.length);

    var high = rows.filter(function (c) { return c.priority === 'High'; }).length;
    $('aiSummary').innerHTML =
      '<div class="kv-row"><span>एकूण कॉल</span><strong>' + rows.length + '</strong></div>' +
      '<div class="kv-row"><span>High प्रायोरिटी</span><strong>' + high + '</strong></div>' +
      '<div class="kv-row"><span>AI ने उत्तर दिलेले</span><strong>' + answered + '</strong></div>' +
      '<div class="kv-row"><span>सरासरी कालावधी</span><strong>' + esc(state.data.aiCalling.avgDuration || '0m 0s') + '</strong></div>';

    $('aiLogInfo').textContent = rng.from + ' ते ' + rng.to + ' · ' + rows.length + ' कॉल';

    setTable('aiTable', 'pager-aiTable', rows.map(function (c) {
      var pcls = c.priority === 'High' ? 'bad' : (c.priority === 'Medium' ? 'warn' : 'ok');
      var scls = c.status === 'Answered' ? 'ok' : (c.status === 'No Answer' ? 'warn' : 'info');
      return '<tr>' +
        '<td class="mono">' + esc(c.date) + '</td>' +
        '<td class="mono">' + esc(c.time) + '</td>' +
        '<td>' + esc(c.caller) + '</td>' +
        '<td><strong>' + esc(c.franchisee) + '</strong></td>' +
        '<td class="mono">' + esc(c.rmfCode) + '</td>' +
        '<td>' + esc(c.distributor) + '</td>' +
        '<td>' + esc(c.question || '—') + '</td>' +
        '<td>' + esc(c.summary) + '</td>' +
        '<td>' + esc(c.answer || '—') + '</td>' +
        '<td>' + esc(c.department || '—') + '</td>' +
        '<td><span class="badge ' + pcls + '">' + esc(c.priority) + '</span></td>' +
        '<td><span class="badge ' + scls + '">' + esc(c.status) + '</span></td>' +
        '<td class="num">' + esc(c.duration) + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-open-call="' + esc(c.id) + '" data-call-src="ai">' + (c.recordingUrl ? 'ऐका / उत्तर' : 'तपशील') + '</button></td>' +
        '</tr>';
    }), 'या फिल्टरमध्ये AI कॉल नाहीत.');
  }

  function exportAiCalls(fmt) {
    var rows = state.aiRows || [];
    if (!rows.length) { toast('डाउनलोड करण्यासाठी नोंदी नाहीत.'); return; }
    exportTable('ai-calling-log', ['तारीख', 'वेळ', 'कॉलर', 'फ्रँचायझी', 'RMF ID', 'डिस्ट्रिब्युटर', 'प्रश्न', 'कॉल समरी', 'दिलेले उत्तर', 'विभाग', 'प्रायोरिटी', 'स्थिती', 'कालावधी'],
      rows.map(function (c) {
        return [c.date, c.time, c.caller, c.franchisee, c.rmfCode, c.distributor, c.question, c.summary, c.answer, c.department, c.priority, c.status, c.duration];
      }), fmt || 'xlsx');
  }

  function statusBadge(s) {
    var cls = s === 'Solved' ? 'ok' : (s === 'Pending' ? 'warn' : (s === 'Escalated' ? 'bad' : 'info'));
    return '<span class="badge ' + cls + '">' + esc(s) + '</span>';
  }

  function renderChatbot() {
    var t = state.data.tickets, k = t.kpis;
    $('cbKpis').innerHTML = [
      { label: 'एकूण Tickets', value: k.total, sub: 'सर्व प्रश्न', tone: 'blue', icon: 'ticket' },
      { label: 'Solved', value: k.solved, total: k.total, tone: 'green', icon: 'check' },
      { label: 'Pending', value: k.pending, total: k.total, tone: 'amber', icon: 'clock' },
      { label: 'Escalated', value: k.escalated, total: k.total, tone: 'red', icon: 'phone' }
    ].map(kpiCard).join('');

    var rows = (t.recent || []).filter(function (r) { return r.source === 'Chatbot' || r.source === 'WhatsApp'; });
    setTable('cbTable', 'pager-cbTable', rows.map(function (r) {
      return '<tr class="clickable" data-ticket="' + esc(r.id) + '"><td class="mono">' + esc(r.id) + '</td><td>' + esc(r.query) + '</td>' +
        '<td>' + statusBadge(r.status) + '</td><td>' + esc(r.time) + '</td></tr>';
    }), 'आज बॉटला प्रश्न आलेले नाहीत.');

    var faqs = (state.data.chatbot && state.data.chatbot.faqs) || [];
    setTable('faqTable', 'pager-faqTable', faqs.map(function (f) {
      return '<tr><td class="mono">' + esc(String(f.id).slice(0, 8)) + '</td><td>' + esc(f.question) + '</td><td>' + esc(f.keywords) + '</td>' +
        '<td>' + esc(f.reply) + '</td><td class="num">' + esc(f.hits) + '</td></tr>';
    }), 'FAQ नोंद नाही.');
  }

  function showTicket(id) {
    var t = (state.data.tickets.recent || []).filter(function (r) { return r.id === id; })[0];
    if (!t) return;
    $('cbDetailCard').style.display = '';
    $('cbDetailId').textContent = t.id;
    $('cbDetail').innerHTML =
      '<div class="kv-row"><span>प्रश्न</span><strong>' + esc(t.query) + '</strong></div>' +
      '<div class="kv-row"><span>बॉटचे उत्तर</span><strong>' + esc(t.answer || '—') + '</strong></div>' +
      '<div class="kv-row"><span>स्रोत</span><strong>' + esc(t.source) + '</strong></div>' +
      '<div class="kv-row"><span>स्थिती</span><strong>' + esc(t.status) + '</strong></div>' +
      '<div class="kv-row"><span>वेळ</span><strong>' + esc(t.date + ' ' + t.time) + '</strong></div>';
  }

  function openTicketModal(id) {
    var t = (state.data.tickets.recent || []).filter(function (r) { return r.id === id || r.rawId === id; })[0];
    if (!t) return;
    var mediaHtml = '';
    if (Array.isArray(t.mediaIds) && t.mediaIds.length) {
      mediaHtml = '<div style="margin:12px 0"><strong style="font-size:13px">संलग्न फोटो / मीडिया:</strong><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">' +
        t.mediaIds.map(function (mid) {
          return '<a href="/api/system/whatsapp/media/' + encodeURIComponent(mid) + '" target="_blank" rel="noopener"><img src="/api/system/whatsapp/media/' + encodeURIComponent(mid) + '" alt="Media" style="max-width:140px;max-height:110px;border-radius:8px;border:1px solid var(--line)"></a>';
        }).join('') + '</div></div>';
    }
    openModal('Ticket ' + t.id + ' · ' + (t.enterpriseName || ''),
      '<div class="kv" style="margin-bottom:12px">' +
        '<div class="kv-row"><span>स्थिती / विभाग</span><strong>' + esc(t.status) + ' · ' + esc(t.department || '') + '</strong></div>' +
        '<div class="kv-row"><span>मोबाईल</span><strong class="mono">' + esc(t.whatsappNo || '—') + '</strong></div>' +
        '<div class="kv-row"><span>तक्रार / प्रश्न</span><strong>' + esc(t.query) + '</strong></div>' +
      '</div>' +
      mediaHtml +
      '<div class="field"><label for="modalTicketReply">WhatsApp वर उत्तर पाठवा</label>' +
      '<textarea id="modalTicketReply" rows="3" placeholder="ग्राहकाला पाठवायचा संदेश लिहा…">' + esc(t.answer || '') + '</textarea></div>' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px">' +
        '<button class="btn btn-primary" type="button" id="modalSendReplyBtn">WhatsApp उत्तर पाठवा</button>' +
        '<button class="btn" type="button" id="modalResolveBtn">Resolved मार्क करा</button>' +
      '</div>');
    var mBody = $('ryModalBody');
    function mEl(sel) { return mBody ? mBody.querySelector('#' + sel) : null; }
    mEl('modalSendReplyBtn').onclick = async function () {
      var msg = (mEl('modalTicketReply').value || '').trim();
      if (!msg) { toast('कृपया उत्तर लिहा.'); return; }
      var res = await postAction('reply-ticket', { rawId: t.rawId || t.id, reply: msg, resolve: false });
      if (res && res.ok) { closeModal(); loadSnapshot(true); }
    };
    mEl('modalResolveBtn').onclick = async function () {
      var res = await postAction('mark-resolved', { rawId: t.rawId || t.id });
      if (res && res.ok) { closeModal(); loadSnapshot(true); }
    };
  }

  function openCallModal(callId, src) {
    var list = src === 'dc' ? (state.data.dispatchCalling.calls || []) : (state.data.aiCalling.calls || []);
    var c = list.filter(function (x) { return String(x.id) === String(callId); })[0];
    if (!c) return;
    var rp = c.rawPayload && typeof c.rawPayload === 'object' ? c.rawPayload : {};
    var sentCtx = (rp.sent_payload && rp.sent_payload.initial_context) || rp.initial_context || null;
    var errHtml = c.errorMessage
      ? '<div class="kv-row"><span>त्रुटी (Error)</span><strong style="color:var(--red)">' + esc(c.errorMessage) + '</strong></div>'
      : '';
    var ctxHtml = sentCtx
      ? '<div style="margin-top:10px"><label style="font-size:12px;color:var(--muted);display:block;margin-bottom:4px">Dograh ला पाठवलेली माहिती (initial_context):</label><pre class="codeblock" style="max-height:180px;overflow:auto">' + esc(JSON.stringify(sentCtx, null, 2)) + '</pre></div>'
      : '';
    var audioHtml = c.recordingUrl
      ? '<div style="margin:12px 0"><label style="font-size:13px;color:var(--muted);display:block;margin-bottom:4px">कॉल रेकॉर्डिंग:</label><audio controls style="width:100%" src="' + esc(c.recordingUrl) + '"></audio></div>'
      : '<p class="card-note">या कॉलसाठी ऑडिओ रेकॉर्डिंग उपलब्ध नाही.</p>';
    openModal('कॉल तपशील · ' + (c.franchisee || c.name || ''),
      '<div class="kv">' +
        '<div class="kv-row"><span>मोबाईल</span><strong class="mono">' + esc(c.mobile || '—') + '</strong></div>' +
        '<div class="kv-row"><span>स्थिती / कालावधी</span><strong>' + esc(c.status) + ' (' + esc(c.duration) + ')</strong></div>' +
        '<div class="kv-row"><span>समरी</span><strong>' + esc(c.summary || '—') + '</strong></div>' +
        errHtml +
      '</div>' +
      ctxHtml +
      audioHtml +
      (c.transcriptText ? '<div class="codeblock" style="margin-top:10px">' + esc(c.transcriptText) + '</div>' : '') +
      '<div class="field" style="margin-top:12px"><label for="modalCallWa">कॉलनंतर WhatsApp संदेश</label><textarea id="modalCallWa" rows="2" placeholder="पर्यायी फॉलोअप संदेश…"></textarea></div>' +
      '<div style="display:flex;gap:10px;margin-top:12px"><button class="btn btn-primary" type="button" id="modalCallWaSend">WhatsApp पाठवा</button></div>');
    var mBody = $('ryModalBody');
    function mEl(sel) { return mBody ? mBody.querySelector('#' + sel) : null; }
    mEl('modalCallWaSend').onclick = async function () {
      var txt = (mEl('modalCallWa').value || '').trim();
      if (!txt) { toast('कृपया संदेश लिहा.'); return; }
      var res = await postAction('reply-call', { id: c.id, phone: c.mobile || '', reply: txt });
      if (res && res.ok) closeModal();
    };
  }

  function renderTickets() {
    var t = state.data.tickets, k = t.kpis;
    $('tkKpis').innerHTML = [
      { label: 'एकूण Tickets', value: k.total, sub: 'एकूण', tone: 'blue', icon: 'ticket' },
      { label: 'Solved', value: k.solved, total: k.total, tone: 'green', icon: 'check' },
      { label: 'Pending', value: k.pending, total: k.total, tone: 'amber', icon: 'clock' },
      { label: 'Escalated', value: k.escalated, total: k.total, tone: 'red', icon: 'phone' }
    ].map(kpiCard).join('');
    drawTickets(($('tkSearch') && $('tkSearch').value || '').trim());
  }

  function drawTickets(q) {
    var rows = (state.data.tickets.recent || []).filter(function (r) {
      if (!q) return true;
      var s = (r.id + ' ' + r.query + ' ' + r.source + ' ' + r.status + ' ' + (r.enterpriseName || '')).toLowerCase();
      return s.indexOf(q.toLowerCase()) > -1;
    });
    setTable('tkTable', 'pager-tkTable', rows.map(function (r) {
      return '<tr><td class="mono">' + esc(r.id) + '</td><td>' + esc(r.query) + '</td><td>' + esc(r.source) + '</td>' +
        '<td>' + statusBadge(r.status) + '</td><td>' + esc(r.date) + '</td><td>' + esc(r.time) + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-open-ticket="' + esc(r.id) + '">पहा / उत्तर</button></td></tr>';
    }), 'कोणतेही ticket सापडले नाही.');
  }

  var REPORT_TYPES = {
    all: { label: 'सर्व Dispatch नोंदी', cols: ['date', 'franchisee', 'rmfCode', 'billingNo', 'orderNo', 'mobile', 'stateCity', 'waStatus', 'response', 'callStatus'], test: function () { return true; } },
    wa: { label: 'WhatsApp संदेश पाठवलेले', cols: ['date', 'franchisee', 'rmfCode', 'billingNo', 'mobile', 'stateCity', 'waStatus', 'response'], test: function (r) { return !!r.waSent; } },
    yes: { label: 'डिलिव्हरी Confirm (YES)', cols: ['date', 'franchisee', 'rmfCode', 'billingNo', 'orderNo', 'mobile', 'stateCity', 'waStatus', 'response'], test: function (r) { return r.response === 'YES'; } },
    noresp: { label: 'डिलिव्हरीला प्रतिसाद नाही', cols: ['date', 'franchisee', 'rmfCode', 'billingNo', 'orderNo', 'mobile', 'stateCity', 'waStatus', 'response'], test: function (r) { return !!r.waSent && r.response !== 'YES'; } },
    call: { label: 'कॉलिंग पूर्ण', cols: ['date', 'franchisee', 'rmfCode', 'billingNo', 'mobile', 'stateCity', 'callStatus', 'callDuration'], test: function (r) { return r.callStatus === 'Completed'; } },
    callno: { label: 'कॉलिंगला प्रतिसाद नाही', cols: ['date', 'franchisee', 'rmfCode', 'billingNo', 'mobile', 'stateCity', 'callStatus', 'callDuration'], test: function (r) { return r.callStatus === 'No Answer' || r.callStatus === 'Failed'; } },
    todaydone: { label: 'आजचे पूर्ण काम', cols: ['date', 'franchisee', 'rmfCode', 'billingNo', 'mobile', 'stateCity', 'response', 'callStatus'], test: function (r) { return r.date === state.date && (r.response === 'YES' || r.callStatus === 'Completed'); } },
    todaypending: { label: 'आजचे पेंडिंग काम', cols: ['date', 'franchisee', 'rmfCode', 'billingNo', 'mobile', 'stateCity', 'waStatus', 'response', 'callStatus'], test: function (r) { return r.date === state.date && (r.response === 'Pending' || r.response === 'No Response' || r.callStatus === 'Pending' || r.callStatus === 'No Answer'); } }
  };

  var COLS = {
    date: { label: 'तारीख', get: function (r) { return r.date; } },
    franchisee: { label: 'फ्रँचायझी', get: function (r) { return r.franchisee; } },
    rmfCode: { label: 'RMF कोड', get: function (r) { return r.rmfCode; } },
    billingNo: { label: 'बिलिंग क्र.', get: function (r) { return r.billingNo; } },
    orderNo: { label: 'ऑर्डर क्र.', get: function (r) { return r.orderNo; } },
    mobile: { label: 'मोबाईल', get: function (r) { return r.mobile; } },
    stateCity: { label: 'राज्य / शहर', get: function (r) { return r.state + ' / ' + r.city; } },
    waStatus: { label: 'WhatsApp', get: function (r) { return r.waSent ? r.waStatus : 'पाठवले नाही'; } },
    response: { label: 'डिलिव्हरी प्रतिसाद', get: function (r) { return r.response; } },
    callStatus: { label: 'कॉल स्थिती', get: function (r) { return r.callStatus; } },
    callDuration: { label: 'कालावधी', get: function (r) { return r.callDuration; } }
  };

  function initReportFilters() {
    var rows = state.extraReportRows || state.data.reportRows || [];
    var sel = $('rpType');
    if (sel && !sel.options.length) {
      sel.innerHTML = Object.keys(REPORT_TYPES).map(function (k) {
        return '<option value="' + k + '">' + esc(REPORT_TYPES[k].label) + '</option>';
      }).join('');
    }
    var fs = $('rpFranchisee');
    if (fs) {
      var prevF = fs.value;
      var names = [];
      rows.forEach(function (r) { if (r.franchisee && names.indexOf(r.franchisee) === -1) names.push(r.franchisee); });
      fs.innerHTML = '<option value="">सर्व फ्रँचायझी</option>' + names.map(function (n) { return '<option value="' + esc(n) + '">' + esc(n) + '</option>'; }).join('');
      if (prevF) fs.value = prevF;
    }
    var ss = $('rpState');
    if (ss) {
      var prevS = ss.value;
      var states = [];
      rows.forEach(function (r) { if (r.state && states.indexOf(r.state) === -1) states.push(r.state); });
      ss.innerHTML = '<option value="">सर्व राज्य</option>' + states.map(function (n) { return '<option value="' + esc(n) + '">' + esc(n) + '</option>'; }).join('');
      if (prevS) ss.value = prevS;
    }
    if ($('rpFrom') && !$('rpFrom').value) $('rpFrom').value = state.date;
    if ($('rpTo') && !$('rpTo').value) $('rpTo').value = state.date;
  }

  function periodRange(p) {
    var t = state.date;
    function iso(x) { return x.toISOString().slice(0, 10); }
    var d = new Date(t + 'T00:00:00');
    if (p === 'today') return { from: t, to: t };
    if (p === 'yesterday') { var y = new Date(d); y.setDate(y.getDate() - 1); return { from: iso(y), to: iso(y) }; }
    if (p === 'week') { var w = new Date(d); w.setDate(w.getDate() - 6); return { from: iso(w), to: t }; }
    if (p === 'month') return { from: t.slice(0, 8) + '01', to: t };
    return { from: $('rpFrom').value || t, to: $('rpTo').value || t };
  }

  function buildReport() {
    var type = $('rpType').value || 'all';
    var rt = REPORT_TYPES[type] || REPORT_TYPES.all;
    var period = $('rpPeriod').value || 'today';
    var rng = periodRange(period);
    var fq = ($('rpFranchisee') && $('rpFranchisee').value) || '';
    var sq = ($('rpState') && $('rpState').value) || '';
    var q = ($('rpSearch') && $('rpSearch').value || '').trim().toLowerCase();
    var src = state.extraReportRows || state.data.reportRows || [];
    var rows = src.filter(function (r) {
      if (r.date < rng.from || r.date > rng.to) return false;
      if (fq && r.franchisee !== fq) return false;
      if (sq && r.state !== sq) return false;
      if (q) {
        var hay = (r.franchisee + ' ' + r.rmfCode + ' ' + r.billingNo + ' ' + r.orderNo + ' ' + r.mobile + ' ' + r.city + ' ' + r.state + ' ' + (r.orderDate || '') + ' ' + (r.dispatchNo || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return rt.test(r);
    });
    return { rows: rows, cols: rt.cols, label: rt.label, from: rng.from, to: rng.to };
  }

  function renderReport() {
    var rep = buildReport();
    state.lastReport = rep;
    $('rpResultInfo').textContent = rep.label + ' · ' + rep.from + ' ते ' + rep.to + ' · ' + rep.rows.length + ' नोंदी';
    $('rpTableHead').innerHTML = '<tr>' + rep.cols.map(function (c) { return '<th>' + esc(COLS[c].label) + '</th>'; }).join('') + '</tr>';
    setTable('rpTableBody', 'pager-rpTableBody', rep.rows.map(function (r) {
      return '<tr>' + rep.cols.map(function (c) { return '<td>' + esc(COLS[c].get(r)) + '</td>'; }).join('') + '</tr>';
    }), 'या फिल्टरमध्ये कोणतीही नोंद नाही.');
    $('rpDownloadBtn').disabled = rep.rows.length === 0;
    $('rpCsvBtn').disabled = rep.rows.length === 0;
  }

  function renderReports() {
    var r = state.data.reports, d = r.daily;
    $('rpKpis').innerHTML = [
      { label: 'Dispatch', value: d.dispatch, sub: 'आजचे एकूण', tone: 'blue', icon: 'truck' },
      { label: 'Delivered', value: d.delivered, total: d.dispatch, tone: 'green', icon: 'check' },
      { label: 'Pending', value: d.pending, total: d.dispatch, tone: 'amber', icon: 'clock' }
    ].map(kpiCard).join('');
    $('rpChart').innerHTML = lineChart(d.series || []);
    $('rpDateTag').textContent = marathiDate(state.date);
    $('rpSections').innerHTML = (r.sections || []).map(function (sec) {
      return '<div style="margin-bottom:14px"><p style="margin:0 0 6px;font-weight:700">' + esc(sec.title) + '</p>' +
        '<ul class="report-list">' + sec.items.map(function (it) {
          return '<li><button class="report-row" type="button" data-action="open-report" data-name="' + esc(it) + '">' + esc(it) + '<span>›</span></button></li>';
        }).join('') + '</ul></div>';
    }).join('');
    var digEl = $('rpDigestList');
    if (digEl) {
      var digests = r.digests || [];
      if (!digests.length) {
        digEl.innerHTML = '<p class="empty">अद्याप कोणताही Daily Digest जतन झालेला नाही. दररोज संध्याकाळी 7 वाजता किंवा वरील बटणावरून तयार करा.</p>';
      } else {
        digEl.innerHTML = digests.map(function (dg, idx) {
          return '<div class="kv-row" style="align-items:center;gap:10px">' +
            '<div style="min-width:0;flex:1">' +
              '<div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(dg.subject || ('Daily Digest · ' + (dg.reportDate || ''))) + '</div>' +
              '<div style="font-size:12px;color:var(--muted)">' + esc(dg.createdFmt || dg.reportDate || '') + (dg.waSent ? ' · WhatsApp पाठवले' : ' · Dashboard') + '</div>' +
            '</div>' +
            '<button class="btn btn-sm btn-ghost" type="button" data-open-digest="' + idx + '">पाहा</button>' +
          '</div>';
        }).join('');
      }
    }
    initReportFilters();
    renderReport();
  }

  function exportTable(filename, headers, rows, fmt) {
    if (!rows.length) { toast('डाउनलोड करण्यासाठी नोंदी नाहीत.'); return; }
    var format = fmt || 'xlsx';
    var blob;
    var ext = 'csv';
    if (format === 'xlsx' && window.CBXlsxExport && typeof window.CBXlsxExport.buildXlsxBlob === 'function') {
      blob = window.CBXlsxExport.buildXlsxBlob([{ name: 'Report', headers: headers, rows: rows }]);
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
    toast('डाउनलोड झाले: ' + rows.length + ' नोंदी.');
  }

  function downloadReport(fmt) {
    var rep = state.lastReport || buildReport();
    if (!rep.rows.length) { toast('डाउनलोड करण्यासाठी नोंदी नाहीत.'); return; }
    var headers = rep.cols.map(function (c) { return COLS[c].label; });
    var rows = rep.rows.map(function (r) { return rep.cols.map(function (c) { return COLS[c].get(r); }); });
    exportTable('riyansh-report-' + rep.from + '-to-' + rep.to, headers, rows, fmt);
  }

  function runExport(key) {
    var d = state.data, rows = [];
    if (key === 'dispatch') {
      rows = (state.dcRows || []).map(function (c) { return [c.name, c.mobile || '', c.time, c.status, c.duration]; });
      exportTable('dispatch-calling-' + state.date, ['ग्राहकाचे नाव', 'मोबाईल', 'वेळ', 'स्थिती', 'कालावधी'], rows, 'xlsx');
    } else if (key === 'chatbot' || key === 'tickets') {
      rows = (d.tickets.recent || []).map(function (t) { return [t.id, t.query, t.answer || '', t.source, t.status, t.date, t.time]; });
      exportTable('tickets-' + state.date, ['Ticket ID', 'प्रश्न', 'उत्तर', 'स्रोत', 'स्थिती', 'तारीख', 'वेळ'], rows, 'xlsx');
    } else if (key === 'activity') {
      rows = (d.activity || []).map(function (a) { return [a.datetime, a.task, a.detail, a.user]; });
      exportTable('activity-logs-' + state.date, ['दिनांक व वेळ', 'कार्य', 'विवरण', 'वापरकर्ता'], rows, 'xlsx');
    } else if (key === 'zeroorders') {
      var zo = d.zeroOrders || { rows: [] };
      var days = Number(zo.windowDays) || 15;
      rows = (zo.rows || []).filter(function (r) { return Number(r.daysInactive) >= days; }).map(function (r) {
        return [r.rmfCode, r.franchisee, r.stateCity, r.distributor, r.whatsapp, r.lastOrderDate, r.daysInactive, r.batches, r.value];
      });
      exportTable('zero-orders-' + state.date, ['RMF CODE', 'FRANCHISEE', 'STATE / CITY', 'DISTRIBUTOR', 'WHATSAPP', 'LAST ORDER DATE', 'DAYS INACTIVE', 'HISTORICAL BATCHES', 'HISTORICAL VALUE'], rows, 'xlsx');
    } else if (key === 'faq') {
      var faqs = (d.chatbot && d.chatbot.faqs) || [];
      rows = faqs.map(function (f) { return [f.id, f.question, f.keywords, f.reply, f.hits]; });
      exportTable('faq-' + state.date, ['ID', 'प्रश्न', 'कीवर्ड', 'उत्तर', 'वापर'], rows, 'xlsx');
    }
  }

  function drawZeroOrders() {
    var zo = state.data.zeroOrders || { windowDays: 15, rows: [] };
    var days = Number(zo.windowDays) || 15;
    var q = ($('zoSearch') && $('zoSearch').value || '').trim().toLowerCase();
    var rows = (zo.rows || []).filter(function (r) {
      if (Number(r.daysInactive) < days) return false;
      if (!q) return true;
      return (r.rmfCode + ' ' + r.franchisee + ' ' + r.stateCity + ' ' + r.distributor).toLowerCase().indexOf(q) > -1;
    });
    $('zoSubtitle').textContent = rows.length + ' active franchisee(s) have 0 orders in the last ' + days + ' days.';
    setTable('zoTable', 'pager-zoTable', rows.map(function (r) {
      return '<tr>' +
        '<td class="mono">' + esc(r.rmfCode) + '</td>' +
        '<td><strong>' + esc(r.franchisee) + '</strong></td>' +
        '<td>' + esc(r.stateCity) + '</td>' +
        '<td>' + esc(r.distributor) + '</td>' +
        '<td class="mono">' + esc(r.whatsapp) + '</td>' +
        '<td>' + esc(r.lastOrderDate) + '</td>' +
        '<td class="num">' + esc(r.daysInactive) + '</td>' +
        '<td class="num">' + esc(r.batches) + '</td>' +
        '<td class="num">₹' + Number(r.value || 0).toLocaleString('en-IN') + '</td>' +
        '<td><button class="btn btn-sm" type="button" data-action="auto-call-franchisee" data-rmf="' + esc(r.rmfCode) + '">Auto-Call</button></td>' +
        '</tr>';
    }), 'All master franchisees placed orders in this window.');
    $('zoEmpty').style.display = 'none';
  }

  function renderZeroOrders() {
    var zo = state.data.zeroOrders;
    if (zo && zo.windowDays && $('zoWindow')) $('zoWindow').value = String(zo.windowDays);
    drawZeroOrders();
  }

  function renderFollowup() {
    var f = state.data.followup || { byState: [] };
    var rows = f.byState || [];
    $('fuTable').innerHTML = rows.map(function (r) {
      return '<tr><td><strong>' + esc(r.state) + '</strong></td>' +
        '<td class="num">' + esc(r.followupDay) + ' दिवस</td>' +
        '<td>' + esc(r.billingFrom) + '</td>' +
        '<td class="num">' + esc(r.due) + '</td>' +
        '<td class="num">' + esc(r.yes) + '</td>' +
        '<td class="num">' + esc(r.pending) + '</td></tr>';
    }).join('') || '<tr><td colspan="6" class="empty">आज कोणतेही Follow-up ड्यू नाहीत.</td></tr>';
    if ($('fuDateTag')) $('fuDateTag').textContent = marathiDate(state.date);
  }

  function drawActivity(q) {
    var rows = (state.data.activity || []).filter(function (a) {
      if (!q) return true;
      return (a.task + ' ' + a.detail + ' ' + a.user + ' ' + a.datetime).toLowerCase().indexOf(q.toLowerCase()) > -1;
    });
    setTable('acTable', 'pager-acTable', rows.map(function (a) {
      return '<tr><td class="mono">' + esc(a.datetime) + '</td><td>' + esc(a.task) + '</td><td>' + esc(a.detail) + '</td><td>' + esc(a.user) + '</td></tr>';
    }), 'नोंद सापडली नाही.');
  }

  function currentRule() {
    var ss = state.data.stateSettings || { states: [], rules: {} };
    var name = $('stateSelect').value || ss.states[0] || 'महाराष्ट्र';
    var rule = ss.rules[name] || {
      firstDays: 3, secondDays: 5, languageCode: 'mr', stopOnYes: true,
      firstTemplate: 'cb_delivery_confirm_v1', secondTemplate: 'cb_delivery_confirm_v1',
      waStart: 9, waEnd: 20, callStart: 10, callEnd: 19
    };
    return { name: name, rule: rule };
  }

  function fillStateForm() {
    var ss = state.data.stateSettings || { states: ['महाराष्ट्र'], rules: {} };
    var sel = $('stateSelect');
    var prev = sel.value;
    sel.innerHTML = ss.states.map(function (s) { return '<option value="' + esc(s) + '">' + esc(s) + '</option>'; }).join('');
    if (prev && ss.states.indexOf(prev) !== -1) sel.value = prev;

    var cr = currentRule(), r = cr.rule;
    $('firstDays').value = r.firstDays != null ? r.firstDays : 3;
    $('secondDays').value = r.secondDays != null ? r.secondDays : 5;
    $('stateLang').value = r.languageCode || 'mr';
    $('firstTemplate').value = r.firstTemplate || 'cb_delivery_confirm_v1';
    $('secondTemplate').value = r.secondTemplate || 'cb_delivery_confirm_v1';
    $('waStart').value = r.waStart != null ? r.waStart : 9;
    $('waEnd').value = r.waEnd != null ? r.waEnd : 20;
    $('callStart').value = r.callStart != null ? r.callStart : 10;
    $('callEnd').value = r.callEnd != null ? r.callEnd : 19;
    $('stopOnYes').checked = r.stopOnYes !== false;
    $('statePreview').innerHTML =
      '<div class="kv-row"><span>राज्य</span><strong>' + esc(cr.name) + '</strong></div>' +
      '<div class="kv-row"><span>भाषा</span><strong>' + esc(r.languageCode || 'mr') + '</strong></div>' +
      '<div class="kv-row"><span>पहिला Follow-up</span><strong>' + esc(r.firstDays ?? 3) + ' दिवस</strong></div>' +
      '<div class="kv-row"><span>दुसरा Follow-up</span><strong>' + esc(r.secondDays ?? 5) + ' दिवस</strong></div>' +
      '<div class="kv-row"><span>WhatsApp वेळ</span><strong>' + esc(r.waStart ?? 9) + ':00 – ' + esc(r.waEnd ?? 20) + ':00</strong></div>' +
      '<div class="kv-row"><span>Calling वेळ</span><strong>' + esc(r.callStart ?? 10) + ':00 – ' + esc(r.callEnd ?? 19) + ':00</strong></div>';
  }

  function isSuperAdminView() {
    var u = state.data.user;
    var portalMode = document.body && document.body.getAttribute ? document.body.getAttribute('data-portal') : '';
    return !portalMode && (!u || u.role === 'SUPER_ADMIN');
  }

  async function loadReadinessPanel() {
    if (!isSuperAdminView()) return;
    try {
      var res = await fetch('/api/system/readiness?tenant_slug=' + encodeURIComponent(state.tenant || 'default-client'));
      if (!res.ok) return;
      var d = await res.json();
      if ($('sysReadyScore')) $('sysReadyScore').textContent = (d.readyScore || '0/0') + ' तयार';
      var listEl = $('sysReadyList');
      if (listEl && Array.isArray(d.checks)) {
        listEl.innerHTML = d.checks.map(function (c) {
          var badge = c.ok ? '<span class="badge ok">OK</span>' : '<span class="badge warn">ACTION</span>';
          return '<div class="kv-row"><span><strong>' + esc(c.label) + '</strong><br><small style="color:var(--muted)">' + esc(c.detail || '') + '</small></span>' + badge + '</div>';
        }).join('');
      }
    } catch (e) { /* keep silent if unprivileged */ }
  }

  async function loadBrandingPanel() {
    try {
      var res = await fetch('/api/system/branding?tenant_slug=' + encodeURIComponent(state.tenant || 'default-client'));
      if (!res.ok) return;
      var d = await res.json();
      var b = d.branding || {};
      if (b.brand_name && $('brandTitle')) {
        $('brandTitle').textContent = b.brand_name;
        if ($('brandMark')) $('brandMark').textContent = (b.brand_short_code || b.brand_name.charAt(0)).toUpperCase();
      }
      if ($('brandNameInput')) $('brandNameInput').value = b.brand_name || '';
      if ($('brandCodeInput')) $('brandCodeInput').value = b.brand_short_code || '';
      if ($('brandEmailInput')) $('brandEmailInput').value = b.support_email || '';
      if ($('brandOnboardedChk')) $('brandOnboardedChk').checked = Boolean(b.onboarding_completed);
    } catch (e) { /* ignore */ }
  }

  async function loadTeamUsersPanel() {
    if (!isSuperAdminView()) return;
    try {
      var res = await fetch('/api/system/users?tenant_slug=' + encodeURIComponent(state.tenant || 'default-client'));
      if (!res.ok) return;
      var d = await res.json();
      var users = Array.isArray(d.users) ? d.users : [];
      var tb = $('teamUsersTable');
      if (!tb) return;
      tb.innerHTML = users.length ? users.map(function (u) {
        var statesTxt = Array.isArray(u.allowed_states) && u.allowed_states.length ? u.allowed_states.join(', ') : 'सर्व राज्ये';
        return '<tr><td class="mono">' + esc(u.username) + '</td><td>' + esc(u.full_name || '-') + '</td>' +
          '<td><span class="badge info">' + esc(u.role) + '</span></td><td>' + esc(statesTxt) + '</td>' +
          '<td>' + (u.is_active !== false ? '<span class="badge ok">Active</span>' : '<span class="badge mute">Disabled</span>') + '</td>' +
          '<td><button class="btn btn-sm" type="button" data-del-user="' + esc(u.id) + '" data-del-name="' + esc(u.username) + '">हटवा</button></td></tr>';
      }).join('') : '<tr><td colspan="6" class="empty">कोणतेही team users आढळले नाहीत.</td></tr>';
    } catch (e) { /* ignore */ }
  }

  function loadAdminSystemData() {
    if (!isSuperAdminView()) return;
    loadReadinessPanel();
    loadBrandingPanel();
    loadTeamUsersPanel();
  }

  function renderN8n() {
    if (!$('endpointList')) return;
    $('endpointList').innerHTML = ENDPOINTS.map(function (e) {
      return '<div class="endpoint"><span class="method' + (e.m === 'POST' ? ' post' : '') + '">' + e.m + '</span>' +
        '<code>' + esc(e.p) + '</code><small>' + esc(e.d) + '</small></div>';
    }).join('');
    if (state.view === 'n8n') loadAdminSystemData();
  }

  function updateConn() {
    var pill = $('connPill'), text = $('connText');
    pill.classList.toggle('is-live', state.live);
    pill.classList.toggle('is-demo', !state.live);
    text.textContent = state.live ? 'लाइव्ह कनेक्टेड' : 'अडचण / ऑफलाइन';
    $('modeBanner').classList.toggle('is-on', !state.live && Boolean(state.err));
    if (state.err && $('bannerText')) $('bannerText').textContent = 'सर्व्हर त्रुटी: ' + state.err;
    $('sideConn').textContent = state.live ? 'लाइव्ह डेटा · सुरक्षित कनेक्शन' : ('ऑफलाइन: ' + (state.err || 'तपासा'));
    if ($('rpDateTag')) $('rpDateTag').textContent = marathiDate(state.date);
    if (state.view === 'dashboard') $('viewSub').textContent = marathiDate(state.date) + ' चा कामकाज आढावा';
  }

  function renderAll() {
    applyRoleVisibility();
    renderDashboard();
    renderDispatch();
    renderWhatsapp();
    renderAiCalling();
    renderChatbot();
    renderTickets();
    renderReports();
    renderZeroOrders();
    renderFollowup();
    fillStateForm();
    drawActivity(($('acSearch') && $('acSearch').value || '').trim());
    renderN8n();
    updateConn();
    animateCounts();
  }

  function setView(v) {
    if (!VIEWS[v]) v = 'dashboard';
    state.view = v;
    document.querySelectorAll('.view').forEach(function (el) { el.classList.toggle('is-active', el.id === 'view-' + v); });
    document.querySelectorAll('.nav-item').forEach(function (b) { b.classList.toggle('is-active', b.getAttribute('data-view') === v); });
    $('viewTitle').textContent = VIEWS[v].title;
    $('viewSub').textContent = v === 'dashboard' ? (marathiDate(state.date) + ' चा कामकाज आढावा') : VIEWS[v].sub;
    if (v === 'n8n') loadAdminSystemData();
    if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function loadSnapshot(silent) {
    try {
      var res = await fetch('/api/riyansh/dashboard?date=' + encodeURIComponent(state.date), {
        headers: { 'Accept': 'application/json' },
        method: 'GET'
      });
      if (res.status === 401) {
        window.location.href = '/login';
        return;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var json = await res.json();
      state.data = merge(createEmptySnapshot(state.date), json);
      state.tenant = json.tenant || state.tenant;
      state.extraWaRows = null;
      state.extraReportRows = null;
      state.live = true;
      state.err = '';
      if (!silent) toast('डेटा अपडेट झाला.');
    } catch (err) {
      state.live = false;
      state.err = err.message || 'fetch failed';
      if (!silent) toast('कनेक्शन त्रुटी: ' + state.err);
    }
    renderAll();
  }

  async function fetchFilteredSearch(rng) {
    try {
      var res = await fetch('/api/riyansh/reports/search?from=' + encodeURIComponent(rng.from) + '&to=' + encodeURIComponent(rng.to));
      if (!res.ok) return null;
      var json = await res.json();
      return Array.isArray(json.rows) ? json.rows : null;
    } catch (e) {
      return null;
    }
  }

  async function postAction(name, payload) {
    try {
      var res = await fetch('/api/riyansh/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ action: name, date: state.date, tenant: state.tenant, payload: payload || {} })
      });
      var j = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        toast(j.message || ('त्रुटी (HTTP ' + res.status + ')'));
        return null;
      }
      if (j.message && name !== 'chat-test') toast(j.message);
      return j;
    } catch (err) {
      toast('Action फसले: ' + (err.message || 'error'));
      return null;
    }
  }

  async function uploadExcel(file, tenant, runDay0) {
    var fd = new FormData();
    fd.append('file', file);
    fd.append('tenant', tenant);
    fd.append('runDay0', runDay0 ? 'true' : 'false');
    try {
      var res = await fetch('/api/riyansh/upload', { method: 'POST', body: fd });
      var j = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        return { ok: false, rows: 0, message: j.message || ('HTTP ' + res.status) };
      }
      return j;
    } catch (err) {
      return { ok: false, rows: 0, message: err.message || 'error' };
    }
  }

  async function saveStateSettings(payload) {
    try {
      var res = await fetch('/api/riyansh/state-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      var j = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(j.error || ('HTTP ' + res.status));
      toast(j.message || 'Settings जतन झाले.');
      loadSnapshot(true);
    } catch (err) {
      toast('जतन फसले: ' + (err.message || 'error'));
    }
  }

  function bind() {
    $('nav').addEventListener('click', function (e) {
      var b = e.target.closest('.nav-item[data-view]');
      if (b) {
        window.location.hash = b.getAttribute('data-view');
      }
    });

    if ($('ryModalClose')) $('ryModalClose').addEventListener('click', closeModal);
    if ($('ryModalBackdrop')) {
      $('ryModalBackdrop').addEventListener('click', function (e) {
        if (e.target === $('ryModalBackdrop')) closeModal();
      });
    }

    document.addEventListener('click', function (e) {
      var g = e.target.closest('[data-goto]');
      if (g) { window.location.hash = g.getAttribute('data-goto'); return; }
      var pbtn = e.target.closest('[data-page]');
      if (pbtn) {
        var pid = pbtn.getAttribute('data-page');
        var st = PAGERS[pid];
        if (st) { st.page += Number(pbtn.getAttribute('data-dir')); paintTable(pid); }
        return;
      }
      var ot = e.target.closest('[data-open-ticket]');
      if (ot) { openTicketModal(ot.getAttribute('data-open-ticket')); return; }
      var oc = e.target.closest('[data-open-call]');
      if (oc) { openCallModal(oc.getAttribute('data-open-call'), oc.getAttribute('data-call-src')); return; }

      var a = e.target.closest('[data-action]');
      if (a) {
        var act = a.getAttribute('data-action');
        if (act === 'open-report') {
          toast('अहवाल उघडत आहे: ' + a.getAttribute('data-name'));
          window.location.hash = 'reports';
          return;
        }
        if (act === 'export-pdf') {
          window.print();
          return;
        }
        var payload = {};
        if (a.hasAttribute('data-rmf')) payload.rmfCode = a.getAttribute('data-rmf');
        if (a.hasAttribute('data-id')) payload.id = a.getAttribute('data-id');
        if (a.hasAttribute('data-group')) payload.groupId = a.getAttribute('data-group');
        if (a.hasAttribute('data-phone')) payload.phone = a.getAttribute('data-phone');
        if (a.hasAttribute('data-name')) payload.name = a.getAttribute('data-name');
        postAction(act, payload).then(function (r) {
          if (r && r.ok && (act === 'run-followups' || act === 'send-message-all' || act === 'send-whatsapp')) {
            loadSnapshot(true);
          }
        });
        return;
      }
      var ex = e.target.closest('[data-export]');
      if (ex) { runExport(ex.getAttribute('data-export')); return; }
      var tk = e.target.closest('[data-ticket]');
      if (tk) { showTicket(tk.getAttribute('data-ticket')); openTicketModal(tk.getAttribute('data-ticket')); return; }
    });

    window.addEventListener('hashchange', function () {
      setView((window.location.hash || '#dashboard').slice(1));
    });

    $('datePicker').value = state.date;
    $('datePicker').addEventListener('change', function () {
      state.date = this.value || todayISO();
      loadSnapshot(false);
    });
    $('refreshBtn').addEventListener('click', function () { loadSnapshot(false); });
    if ($('bannerRetryBtn')) $('bannerRetryBtn').addEventListener('click', function () { loadSnapshot(false); });
    $('runFollowupsBtn').addEventListener('click', function () {
      postAction('run-followups', {}).then(function (r) { if (r && r.ok) loadSnapshot(true); });
    });

    $('qaCallBtn').addEventListener('click', function () {
      openModal('AI Call Schedule (Dograh)',
        '<div class="form-grid">' +
          '<div class="field"><label for="qCallName">वेंडर / फ्रँचायझी नाव</label><input type="text" id="qCallName" placeholder="उदा. साई ट्रेडर्स"></div>' +
          '<div class="field"><label for="qCallPhone">मोबाईल नंबर</label><input type="text" id="qCallPhone" placeholder="9198XXXXXXXX"></div>' +
          '<div class="field field-full"><label for="qCallTopic">कॉलचा विषय</label><input type="text" id="qCallTopic" value="Delivery & order follow-up confirmation"></div>' +
        '</div>' +
        '<div style="display:flex;gap:10px;margin-top:14px"><button class="btn btn-primary" type="button" id="qCallSubmit">कॉल सुरू करा</button></div>');
      var mBody = $('ryModalBody');
      function mEl(sel) { return mBody ? mBody.querySelector('#' + sel) : null; }
      mEl('qCallSubmit').onclick = async function () {
        var phone = (mEl('qCallPhone').value || '').trim();
        var name = (mEl('qCallName').value || '').trim() || 'Vendor';
        var topic = (mEl('qCallTopic').value || '').trim();
        var res = await postAction('schedule-ai-call', { phone: phone, name: name, topic: topic });
        if (res && res.ok) { closeModal(); loadSnapshot(true); }
      };
    });

    $('qaTicketBtn').addEventListener('click', function () {
      openModal('नवीन Customer Care Ticket',
        '<div class="form-grid">' +
          '<div class="field"><label for="qTkName">वेंडर / फ्रँचायझी नाव</label><input type="text" id="qTkName" placeholder="उदा. साई ट्रेडर्स"></div>' +
          '<div class="field"><label for="qTkPhone">WhatsApp नंबर</label><input type="text" id="qTkPhone" placeholder="9198XXXXXXXX"></div>' +
          '<div class="field field-full"><label for="qTkMsg">तक्रार / प्रश्न</label><textarea id="qTkMsg" rows="3" placeholder="उदा. २ बॉक्स खराब आले आहेत…"></textarea></div>' +
        '</div>' +
        '<div style="display:flex;gap:10px;margin-top:14px"><button class="btn btn-primary" type="button" id="qTkSubmit">Ticket नोंदवा</button></div>');
      var mBody = $('ryModalBody');
      function mEl(sel) { return mBody ? mBody.querySelector('#' + sel) : null; }
      mEl('qTkSubmit').onclick = async function () {
        var msg = (mEl('qTkMsg').value || '').trim();
        if (!msg) { toast('कृपया तक्रार लिहा.'); return; }
        var res = await postAction('raise-ticket', {
          enterpriseName: (mEl('qTkName').value || '').trim() || 'Vendor',
          phone: (mEl('qTkPhone').value || '').trim(),
          message: msg
        });
        if (res && res.ok) { closeModal(); loadSnapshot(true); }
      };
    });

    $('addStateBtn').addEventListener('click', function () {
      openModal('नवीन राज्य जोडा',
        '<div class="field"><label for="newStateInput">राज्याचे नाव (English किंवा मराठी)</label>' +
        '<input type="text" id="newStateInput" placeholder="उदा. Tamil Nadu किंवा तमिळनाडू"></div>' +
        '<div style="display:flex;gap:10px;margin-top:14px"><button class="btn btn-primary" type="button" id="newStateAddConfirm">यादीत जोडा</button></div>');
      var mBody = $('ryModalBody');
      function mEl(sel) { return mBody ? mBody.querySelector('#' + sel) : null; }
      mEl('newStateAddConfirm').onclick = function () {
        var name = (mEl('newStateInput').value || '').trim();
        if (!name) { toast('राज्याचे नाव लिहा.'); return; }
        var ss = state.data.stateSettings;
        if (ss.states.indexOf(name) === -1) ss.states.push(name);
        fillStateForm();
        $('stateSelect').value = name;
        fillStateForm();
        closeModal();
      };
    });

    $('tkSearch').addEventListener('input', function () { drawTickets(this.value.trim()); });
    $('acSearch').addEventListener('input', function () { drawActivity(this.value.trim()); });

    $('dcSearchBtn').addEventListener('click', renderDispatch);
    $('dcStatus').addEventListener('change', renderDispatch);
    $('dcSearch').addEventListener('keydown', function (e) { if (e.key === 'Enter') renderDispatch(); });

    $('aiPeriod').addEventListener('change', renderAiCalling);
    $('aiPriority').addEventListener('change', renderAiCalling);
    $('aiDept').addEventListener('change', renderAiCalling);
    $('aiDistributor').addEventListener('change', renderAiCalling);
    $('aiSearch').addEventListener('input', renderAiCalling);
    $('aiFrom').addEventListener('change', function () { $('aiPeriod').value = 'custom'; renderAiCalling(); });
    $('aiTo').addEventListener('change', function () { $('aiPeriod').value = 'custom'; renderAiCalling(); });
    $('aiExportXlsx').addEventListener('click', function () { exportAiCalls('xlsx'); });
    $('aiExportCsv').addEventListener('click', function () { exportAiCalls('csv'); });

    $('waPeriod').addEventListener('change', function () {
      var rng = waRange();
      $('waFrom').value = rng.from;
      $('waTo').value = rng.to;
    });
    $('waFrom').addEventListener('change', function () { $('waPeriod').value = 'custom'; });
    $('waTo').addEventListener('change', function () { $('waPeriod').value = 'custom'; });
    $('waSearchBtn').addEventListener('click', async function () {
      var rng = waRange();
      var rows = await fetchFilteredSearch(rng);
      if (rows) state.extraWaRows = rows;
      renderWaReport();
    });
    $('waExportXlsx').addEventListener('click', exportWaReport);
    $('waExportCsv').addEventListener('click', function () {
      var rows = state.waRows || [];
      if (!rows.length) { toast('डाउनलोड करण्यासाठी नोंदी नाहीत.'); return; }
      exportTable('whatsapp-followup-report', ['तारीख', 'फ्रँचायझी', 'RMF कोड', 'मोबाईल', 'राज्य', 'शहर', 'बिलिंग क्र.', 'ऑर्डर क्र.', 'ऑर्डर डेट', 'डिस्पॅच क्र.', 'संदेश स्थिती', 'प्रतिसाद'],
        rows.map(function (r) { return [r.date, r.franchisee, r.rmfCode, r.mobile, r.state, r.city, r.billingNo, r.orderNo, r.orderDate, r.dispatchNo, r.waSent ? r.waStatus : 'पाठवले नाही', r.response]; }), 'csv');
    });

    $('rpRunBtn').addEventListener('click', async function () {
      var rng = periodRange($('rpPeriod').value || 'today');
      var rows = await fetchFilteredSearch(rng);
      if (rows) {
        state.extraReportRows = rows;
        initReportFilters();
      }
      renderReport();
    });
    $('rpDownloadBtn').addEventListener('click', function () { downloadReport('xlsx'); });
    $('rpCsvBtn').addEventListener('click', function () { downloadReport('csv'); });
    $('rpResetBtn').addEventListener('click', function () {
      state.extraReportRows = null;
      $('rpType').value = 'all';
      $('rpPeriod').value = 'today';
      $('rpFranchisee').value = '';
      $('rpState').value = '';
      $('rpSearch').value = '';
      $('rpFrom').value = state.date;
      $('rpTo').value = state.date;
      initReportFilters();
      renderReport();
    });
    if ($('rpGenDigestBtn')) {
      $('rpGenDigestBtn').addEventListener('click', async function () {
        var btn = $('rpGenDigestBtn');
        btn.disabled = true;
        try {
          var res = await postAction('send-summary', {});
          if (res && res.ok) await loadSnapshot(true);
        } finally {
          btn.disabled = false;
        }
      });
    }
    if ($('rpDigestList')) {
      $('rpDigestList').addEventListener('click', function (e) {
        var btn = e.target.closest('[data-open-digest]');
        if (!btn) return;
        var idx = Number(btn.getAttribute('data-open-digest'));
        var dg = ((state.data.reports || {}).digests || [])[idx];
        if (!dg) return;
        openModal(
          dg.subject || ('Daily Digest · ' + (dg.reportDate || '')),
          '<p style="margin:0 0 10px;font-size:12px;color:var(--muted)">दिनांक: ' + esc(dg.createdFmt || dg.reportDate || '-') +
            (dg.waSent ? ' · WhatsApp अलर्ट पाठवले' : ' · Dashboard Snapshot') + '</p>' +
          '<pre style="white-space:pre-wrap;font-family:inherit;font-size:13px;line-height:1.55;margin:0;padding:12px;background:var(--bg);border:1px solid var(--line);border-radius:10px;max-height:55vh;overflow:auto">' +
            esc(dg.digestText || 'No summary text recorded.') +
          '</pre>'
        );
      });
    }
    ['rpType', 'rpPeriod', 'rpFranchisee', 'rpState'].forEach(function (id) {
      $(id).addEventListener('change', renderReport);
    });
    $('rpSearch').addEventListener('input', renderReport);
    $('rpFrom').addEventListener('change', function () { $('rpPeriod').value = 'custom'; renderReport(); });
    $('rpTo').addEventListener('change', function () { $('rpPeriod').value = 'custom'; renderReport(); });

    $('zoWindow').addEventListener('change', function () {
      state.data.zeroOrders = state.data.zeroOrders || { rows: [] };
      state.data.zeroOrders.windowDays = Number(this.value) || 15;
      drawZeroOrders();
    });
    $('zoSearch').addEventListener('input', drawZeroOrders);
    $('zoAnalyzeBtn').addEventListener('click', async function () {
      var days = Number($('zoWindow').value) || 15;
      var q = ($('zoSearch').value || '').trim();
      var res = await postAction('analyze-zero-orders', { windowDays: days, search: q });
      if (res && Array.isArray(res.rows)) {
        state.data.zeroOrders = { windowDays: days, rows: res.rows };
      } else {
        state.data.zeroOrders.windowDays = days;
      }
      drawZeroOrders();
    });
    $('zoAutoCallBtn').addEventListener('click', function () {
      postAction('auto-call-zero-orders', { windowDays: Number($('zoWindow').value) || 15 }).then(function (r) {
        if (r && r.ok) loadSnapshot(true);
      });
    });

    $('stateSelect').addEventListener('change', fillStateForm);
    $('saveStateBtn').addEventListener('click', function () {
      saveStateSettings({
        state: $('stateSelect').value,
        languageCode: $('stateLang').value || 'mr',
        firstDays: Number($('firstDays').value) || 3,
        secondDays: Number($('secondDays').value) || 5,
        stopOnYes: $('stopOnYes').checked,
        firstTemplate: $('firstTemplate').value.trim(),
        secondTemplate: $('secondTemplate').value.trim(),
        waStart: Number($('waStart').value) || 9,
        waEnd: Number($('waEnd').value) || 20,
        callStart: Number($('callStart').value) || 10,
        callEnd: Number($('callEnd').value) || 19
      });
    });
    $('resetStateBtn').addEventListener('click', fillStateForm);

    $('faqSaveBtn').addEventListener('click', async function () {
      var q = $('faqQ').value.trim(), kw = $('faqK').value.trim(), rp = $('faqR').value.trim();
      if (!q || !rp) { toast('प्रश्न आणि उत्तर भरा.'); return; }
      var res = await postAction('faq-save', { question: q, keywords: kw, reply: rp });
      if (res && res.ok) {
        $('faqQ').value = ''; $('faqK').value = ''; $('faqR').value = '';
        loadSnapshot(true);
      }
    });

    var dz = $('dropzone'), fi = $('fileInput');
    dz.addEventListener('click', function () { fi.click(); });
    dz.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } });
    dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('is-over'); });
    dz.addEventListener('dragleave', function () { dz.classList.remove('is-over'); });
    dz.addEventListener('drop', function (e) {
      e.preventDefault(); dz.classList.remove('is-over');
      if (e.dataTransfer.files && e.dataTransfer.files.length) {
        fi.files = e.dataTransfer.files;
        $('dropName').textContent = e.dataTransfer.files[0].name;
      }
    });
    fi.addEventListener('change', function () {
      if (fi.files[0]) $('dropName').textContent = fi.files[0].name;
    });

    $('uploadForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      var f = fi.files[0];
      if (!f) { toast('आधी Excel फाइल निवडा.'); return; }
      $('uploadBtn').disabled = true;
      $('uploadResult').innerHTML = '<p class="card-note" style="margin:0">अपलोड होत आहे…</p>';
      var r = await uploadExcel(f, $('tenantInput').value.trim(), $('runDay0').checked);
      $('uploadBtn').disabled = false;
      $('uploadResult').innerHTML =
        '<div class="kv-row"><span>फाइल</span><strong>' + esc(f.name) + '</strong></div>' +
        '<div class="kv-row"><span>निकाल</span><strong>' + (r && r.ok ? 'यशस्वी' : 'अयशस्वी') + '</strong></div>' +
        '<div class="kv-row"><span>Rows / Vendors</span><strong>' + esc(r && r.rows != null ? r.rows : '-') + '</strong></div>' +
        '<div class="kv-row"><span>संदेश</span><strong>' + esc((r && r.message) || '-') + '</strong></div>';
      if (r && r.ok) {
        toast('Excel अपलोड पूर्ण झाले!');
        loadSnapshot(true);
      }
    });

    $('sampleBtn').addEventListener('click', function () {
      toast('कॉलम: RMF, Enterprise Name, WhatsApp No, State, City, Billing Date, Invoice No, Product, Qty, Amount, Dispatch Doc');
    });

    $('aiWebrtcTestBtn').addEventListener('click', function () {
      var savedUrl = '';
      try { savedUrl = localStorage.getItem('cb_dograh_widget_script') || ''; } catch (e) {}
      openModal('Dograh Browser Voice Test ($0 Telephony)',
        '<p class="card-note" style="margin-top:0">Dograh UI मध्ये <code class="mono">Settings → Add to Website → Voice → Allowed Domains</code> वर सध्याचा डोमेन जोडून embed <code class="mono">&lt;script src="..."&gt;</code> URL येथे पेस्ट करा.</p>' +
        '<div class="form-grid" style="margin-top:10px">' +
          '<div class="field field-full"><label for="dwScriptUrl">Dograh Widget Script URL</label><input type="url" id="dwScriptUrl" value="' + esc(savedUrl) + '" placeholder="https://<your-dograh-domain>/widget/...js"></div>' +
          '<div class="field"><label for="dwMode">Scenario Mode</label><select id="dwMode"><option value="DISPATCH_ALERT">DISPATCH_ALERT (Day 0)</option><option value="PAYMENT_UNPAID">PAYMENT_UNPAID</option><option value="ZERO_ORDER_15D">ZERO_ORDER_15D</option><option value="MANUAL">MANUAL</option></select></div>' +
          '<div class="field"><label for="dwLang">Language</label><select id="dwLang"><option value="Marathi">Marathi</option><option value="Hindi">Hindi</option><option value="Gujarati">Gujarati</option><option value="English">English</option></select></div>' +
          '<div class="field"><label for="dwCust">Customer Name</label><input type="text" id="dwCust" value="Sai Traders"></div>' +
          '<div class="field"><label for="dwOrder">Order / Invoice Ref</label><input type="text" id="dwOrder" value="INV-2026-101"></div>' +
          '<div class="field field-full"><label for="dwTopic">Call Topic</label><input type="text" id="dwTopic" value="Delivery & payment follow-up test"></div>' +
        '</div>' +
        '<div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap">' +
          '<button class="btn btn-primary" type="button" id="dwLaunchBtn">Load Widget &amp; Set Context</button>' +
        '</div>' +
        '<div class="codeblock" id="dwStatus" style="margin-top:12px">तयार. URL देऊन Load बटण दाबा.</div>');
      var mBody = $('ryModalBody');
      function mEl(sel) { return mBody ? mBody.querySelector('#' + sel) : null; }
      mEl('dwLaunchBtn').onclick = function () {
        var u = (mEl('dwScriptUrl').value || '').trim();
        var ctx = {
          company_name: ($('brandTitle') && $('brandTitle').textContent) || 'Riyansh Ops',
          callback_mode: mEl('dwMode').value || 'MANUAL',
          language: mEl('dwLang').value || 'Marathi',
          customer_name: (mEl('dwCust').value || '').trim() || 'Sai Traders',
          order_id: (mEl('dwOrder').value || '').trim() || 'INV-2026-101',
          call_topic: (mEl('dwTopic').value || '').trim() || 'Test call'
        };
        if (u) {
          try { localStorage.setItem('cb_dograh_widget_script', u); } catch (e) {}
          var s = document.createElement('script');
          s.src = u;
          s.async = true;
          s.onload = function () {
            if (window.DograhWidget && typeof window.DograhWidget.setContext === 'function') {
              window.DograhWidget.setContext(ctx);
              mEl('dwStatus').textContent = 'Dograh Widget loaded! Context injected:\n' + JSON.stringify(ctx, null, 2);
            } else {
              mEl('dwStatus').textContent = 'Script loaded, waiting for window.DograhWidget... Context:\n' + JSON.stringify(ctx, null, 2);
            }
          };
          s.onerror = function () {
            mEl('dwStatus').textContent = 'Widget script load failed. Check Allowed Domains & URL in Dograh.';
          };
          document.body.appendChild(s);
        } else if (window.DograhWidget && typeof window.DograhWidget.setContext === 'function') {
          window.DograhWidget.setContext(ctx);
          mEl('dwStatus').textContent = 'Context updated on active DograhWidget:\n' + JSON.stringify(ctx, null, 2);
        } else {
          mEl('dwStatus').textContent = 'कृपया Dograh मधून Widget Script URL भरा.';
        }
      };
    });

    $('aiDograhCfgBtn').addEventListener('click', async function () {
      var tSlug = state.tenant || 'default-client';
      var res = await fetch('/api/system/calling/config?tenant_slug=' + encodeURIComponent(tSlug));
      var d = await res.json().catch(function () { return {}; });
      var cfg = d.config || {};
      var keyBadge = cfg.hasApiKey
        ? '<span style="color:var(--green);font-weight:700">DOGRAH_API_KEY: Configured ✓</span>'
        : '<span style="color:var(--red);font-weight:700">DOGRAH_API_KEY: Missing (real calls will fail; use simulator or set in .env)</span>';
      openModal('Dograh Calling Agent Configuration',
        '<p class="card-note" style="margin-top:0">' + keyBadge + '</p>' +
        '<div class="form-grid" style="margin-top:10px">' +
          '<div class="field field-full"><label for="dcBaseUrl">Dograh Base URL</label><input type="url" id="dcBaseUrl" value="' + esc(cfg.baseUrl || '') + '" placeholder="https://your-dograh-domain"></div>' +
          '<div class="field"><label for="dcTrigUuid">Trigger / Workflow UUID</label><input type="text" id="dcTrigUuid" value="' + esc(cfg.triggerUuid || '') + '" placeholder="058d4bce-1a3b-57df-849f-a50d2388572d"></div>' +
          '<div class="field"><label for="dcWfId">Workflow ID</label><input type="number" id="dcWfId" min="1" value="' + esc(cfg.workflowId || 1) + '"></div>' +
          '<div class="field"><label for="dcMode">Endpoint Mode</label><select id="dcMode"><option value="test"' + (cfg.endpointMode === 'test' ? ' selected' : '') + '>test (Draft)</option><option value="production"' + (cfg.endpointMode === 'production' ? ' selected' : '') + '>production (Published)</option><option value="simulator"' + (cfg.endpointMode === 'simulator' ? ' selected' : '') + '>simulator ($0 QA)</option></select></div>' +
          '<div class="field"><label for="dcMaxConc">Max Concurrent Calls</label><input type="number" id="dcMaxConc" min="1" max="20" value="' + esc(cfg.maxConcurrentCalls || 3) + '"></div>' +
          '<div class="field"><label for="dcStartHr">Start Hour (IST)</label><input type="number" id="dcStartHr" min="0" max="23" value="' + esc(cfg.callStartHour != null ? cfg.callStartHour : 10) + '"></div>' +
          '<div class="field"><label for="dcEndHr">End Hour (IST)</label><input type="number" id="dcEndHr" min="1" max="24" value="' + esc(cfg.callEndHour != null ? cfg.callEndHour : 19) + '"></div>' +
        '</div>' +
        '<div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap">' +
          '<button class="btn btn-primary" type="button" id="dcSaveBtn">Save Dograh Config</button>' +
        '</div>');
      var mBody = $('ryModalBody');
      function mEl(sel) { return mBody ? mBody.querySelector('#' + sel) : null; }
      mEl('dcSaveBtn').onclick = async function () {
        var payload = {
          tenant_slug: tSlug,
          dograh_base_url: (mEl('dcBaseUrl').value || '').trim(),
          dograh_trigger_uuid: (mEl('dcTrigUuid').value || '').trim(),
          dograh_workflow_id: Number(mEl('dcWfId').value) || 1,
          dograh_endpoint_mode: mEl('dcMode').value || 'test',
          max_concurrent_calls: Number(mEl('dcMaxConc').value) || 3,
          call_start_hour: Number(mEl('dcStartHr').value),
          call_end_hour: Number(mEl('dcEndHr').value) || 19
        };
        var r2 = await fetch('/api/system/calling/config', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        var j2 = await r2.json().catch(function () { return {}; });
        if (!r2.ok || !j2.ok) {
          toast(j2.detail || j2.error || 'Dograh settings जतन करता आल्या नाहीत (Super Admin आवश्यक).');
          return;
        }
        toast('Dograh Calling Config जतन झाले!');
        closeModal();
      };
    });

    $('botAskBtn').addEventListener('click', async function () {
      var q = $('botQ').value.trim();
      if (!q) { toast('आधी प्रश्न लिहा.'); return; }
      $('botAnswer').textContent = 'विचार करत आहे…';
      var r = await postAction('chat-test', { question: q });
      $('botAnswer').textContent = (r && r.answer) ? r.answer : 'उत्तर उपलब्ध नाही.';
    });

    $('sysReadyRefreshBtn').addEventListener('click', function () { loadAdminSystemData(); });

    $('sysSelfTestBtn').addEventListener('click', async function () {
      var out = $('sysSelfTestOut');
      $('sysSelfTestBtn').disabled = true;
      if (out) out.textContent = 'Self-test सुरू आहे…';
      try {
        var res = await fetch('/api/system/self-test?tenant_slug=' + encodeURIComponent(state.tenant || 'default-client'), { method: 'POST' });
        var d = await res.json().catch(function () { return {}; });
        if (out) {
          var lines = Array.isArray(d.results)
            ? d.results.map(function (r) { return (r.passed ? '[PASS] ' : '[FAIL] ') + r.suite; })
            : [];
          out.textContent = 'Passed: ' + (d.passedCount || 0) + '/' + (d.totalCount || 0) + (lines.length ? '\n' + lines.join('\n') : '');
        }
        toast(d.ok ? 'Self-test यशस्वी!' : 'काही तपासण्या अयशस्वी झाल्या.');
        loadReadinessPanel();
      } catch (err) {
        if (out) out.textContent = 'Error: ' + (err.message || err);
        toast('Self-test त्रुटी.');
      } finally {
        $('sysSelfTestBtn').disabled = false;
      }
    });

    $('brandSaveBtn').addEventListener('click', async function () {
      $('brandSaveBtn').disabled = true;
      try {
        var res = await fetch('/api/system/branding', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tenant_slug: state.tenant || 'default-client',
            brand_name: ($('brandNameInput').value || '').trim() || 'Riyansh',
            brand_short_code: ($('brandCodeInput').value || '').trim() || 'RY',
            support_email: ($('brandEmailInput').value || '').trim(),
            onboarding_completed: $('brandOnboardedChk').checked
          })
        });
        var d = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
        toast('Branding जतन झाले!');
        loadBrandingPanel();
      } catch (err) {
        toast('Branding जतन फसले: ' + (err.message || err));
      } finally {
        $('brandSaveBtn').disabled = false;
      }
    });

    $('tuCreateBtn').addEventListener('click', async function () {
      var username = ($('tuUsername').value || '').trim().toLowerCase();
      var fullName = ($('tuFullName').value || '').trim() || username;
      var password = ($('tuPassword').value || '');
      var role = ($('tuRole').value || 'CALLBACK_OPERATOR');
      var allowedStates = ($('tuStates').value || '').trim();
      if (!username) { toast('Username भरा.'); return; }
      $('tuCreateBtn').disabled = true;
      try {
        var res = await fetch('/api/system/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tenant_slug: state.tenant || 'default-client',
            username: username,
            full_name: fullName,
            ...(password ? { password: password } : {}),
            role: role,
            allowed_states: allowedStates
          })
        });
        var d = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
        $('tuUsername').value = ''; $('tuFullName').value = ''; $('tuPassword').value = ''; $('tuStates').value = '';
        toast('युजर जतन झाला: ' + username);
        loadTeamUsersPanel();
        loadReadinessPanel();
      } catch (err) {
        toast('युजर जतन फसले: ' + (err.message || err));
      } finally {
        $('tuCreateBtn').disabled = false;
      }
    });

    $('teamUsersTable').addEventListener('click', async function (e) {
      var btn = e.target.closest('[data-del-user]');
      if (!btn) return;
      var id = btn.getAttribute('data-del-user');
      var uname = btn.getAttribute('data-del-name') || id;
      try {
        var res = await fetch('/api/system/users/' + encodeURIComponent(id) + '?tenant_slug=' + encodeURIComponent(state.tenant || 'default-client'), {
          method: 'DELETE'
        });
        var d = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
        toast('युजर हटवला: ' + uname);
        loadTeamUsersPanel();
        loadReadinessPanel();
      } catch (err) {
        toast('हटवणे फसले: ' + (err.message || err));
      }
    });
  }

  var qd = ((window.location && window.location.search ? window.location.search : '').match(/[?&]date=([0-9]{4}-[0-9]{2}-[0-9]{2})/) || [])[1];
  if (qd) state.date = qd;
  bind();
  setView(((window.location && window.location.hash) || '#dashboard').slice(1));
  renderAll();
  loadSnapshot(true);
})();
