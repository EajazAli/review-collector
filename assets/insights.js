/* Review Finder — CX Insights (dashboard tab).
 * Modelled on how Qualtrics / Medallia report CX: KPI scorecards with period deltas, trends,
 * driver (issue) analysis, location ranking, heatmaps, text themes, alerts and benchmarks.
 * Pure front-end: works on the reviews the signed-in user is allowed to read (RLS), plus an
 * anonymous per-type benchmark from the database. "Sample data" generates a labelled demo set.
 */
const RFInsights = (() => {
  const tr = (k, v) => I18N.t(k, v);
  const num = (n) => I18N.fmtNum(n);
  const pct = (n) => (n == null || isNaN(n) ? '–' : `${I18N.fmtNum(Math.round(n))}%`);
  const esc = (s) => RC.esc(s);
  const DAY = 864e5;
  const LW = 520;      // line chart viewBox width
  const ISSUES = RC.ISSUE_KEYS;
  const ISSUE_ICON = RC.ISSUE_ICON;
  const TYPES = RC.BUSINESS_TYPES;

  let ctx = null;       // { user, list, groups }
  let state = { days: 30, type: 'all', group: 'all', biz: 'all', sample: false, sort: 'csat' };
  let raw = [];         // reviews covering current + previous period
  let bizList = [];     // businesses in scope (real or sample)
  let groupList = [];   // groups (brands) those businesses belong to
  let viewGroup = null; // the group being shown as a whole, if any
  let aiNote = { key: '', text: '', busy: false }; // last AI summary, kept for the same filters
  let area = { radius: 1500, category: null, busy: false, results: new Map() }; // area benchmark, per business + settings
  let areaBiz = null; // the one business the area card is about
  let bench = [];
  let root = null;

  // ---------- Data ----------
  const LEGACY = /^\[((?:food|service|staff|clean|value)(?:,\s*(?:food|service|staff|clean|value))*)\]\s*/;
  const issuesOf = (r) => (r.issues?.length ? r.issues : ((r.text || '').match(LEGACY)?.[1].split(/,\s*/) || []));
  const textOf = (r) => (r.text || '').replace(LEGACY, '');
  // Topics per review (tapped issues + keywords in the text), each counted once per review.
  const topicMemo = new WeakMap();
  const topicsOf = (r) => {
    if (!topicMemo.has(r)) topicMemo.set(r, RFTopics.forReview(textOf(r), issuesOf(r), RC.issuesFor({ businessType: typeOf(r.business_id) }), r.rating));
    return topicMemo.get(r);
  };
  const complaintsOf = (r) => topicsOf(r).filter((t) => t.pol === 'neg').map((t) => t.k);
  const typeOf = (id) => bizList.find((b) => b.id === id)?.businessType || 'restaurant';
  const nameOf = (id) => { const b = bizList.find((x) => x.id === id); return b ? (RC.displayName(b, I18N.lang) || b.slug) : ''; };
  const groupIdOf = (id) => bizList.find((b) => b.id === id)?.groupId || '';
  const groupById = (gid) => groupList.find((g) => g.id === gid);
  const gName = (g) => RC.groupName(g, I18N.lang);
  // Inside a group view the branch name alone is enough ("Tahlia Street"); elsewhere the full name.
  const label = (b) => (viewGroup && b.groupId === viewGroup.id && RC.branchName(b, I18N.lang)) || RC.displayName(b, I18N.lang) || b.slug;
  const inScope = () => bizList.filter((b) => (state.group === 'all' || b.groupId === state.group)
    && (state.type === 'all' || (b.businessType || 'restaurant') === state.type));

  async function load() {
    const span = state.days ? state.days * 2 : null;
    if (state.sample) { const s = sample(); bizList = s.biz; groupList = s.groups; raw = s.reviews; bench = []; return; }
    bizList = ctx.list;
    groupList = (ctx.groups || []).filter((g) => bizList.some((b) => b.groupId === g.id));
    const since = span ? new Date(Date.now() - span * DAY).toISOString() : null;
    raw = await RC.listReviews(bizList.map((b) => b.id), { since, limit: 10000 });
    bench = ctx.user.isAdmin ? [] : await RC.cxBenchmarks(new Date(Date.now() - (state.days || 3650) * DAY).toISOString());
  }

  function scoped(rows) {
    return rows.filter((r) => (state.biz === 'all' || r.business_id === state.biz)
      && (state.group === 'all' || groupIdOf(r.business_id) === state.group)
      && (state.type === 'all' || typeOf(r.business_id) === state.type));
  }
  function periods() {
    const now = Date.now();
    if (!state.days) return { cur: scoped(raw), prev: [] };
    const a = now - state.days * DAY, b = now - 2 * state.days * DAY;
    const all = scoped(raw);
    return {
      cur: all.filter((r) => +new Date(r.created_at) >= a),
      prev: all.filter((r) => { const t = +new Date(r.created_at); return t >= b && t < a; }),
    };
  }

  const csat = (rows) => (rows.length ? (100 * rows.filter((r) => r.rating >= 4).length) / rows.length : null);
  const avg = (rows) => (rows.length ? rows.reduce((s, r) => s + r.rating, 0) / rows.length : null);
  const share = (rows, f) => (rows.length ? (100 * rows.filter(f).length) / rows.length : null);
  function median(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
  const resolveHours = (rows) => median(rows.filter((r) => r.route === 'private' && r.status === 'resolved' && r.resolved_at)
    .map((r) => (new Date(r.resolved_at) - new Date(r.created_at)) / 36e5).filter((h) => h >= 0));

  // ---------- Small render helpers ----------
  function delta(cur, prev, { unit = 'pts', invert = false, digits = 0 } = {}) {
    if (cur == null || prev == null) return `<span class="ix-delta muted">${tr('ins.noPrev')}</span>`;
    const d = cur - prev;
    const round = Math.abs(d) < 0.05 ? 0 : +d.toFixed(digits);
    if (!round) return `<span class="ix-delta flat">→ ${tr('ins.noChange')}</span>`;
    const good = invert ? round < 0 : round > 0;
    const sign = round > 0 ? '▲' : '▼';
    const val = `${round > 0 ? '+' : '−'}${num(Math.abs(round))}${unit === 'h' ? tr('ins.h') : unit === 'pts' ? ' ' + tr('ins.pts') : ''}`;
    return `<span class="ix-delta ${good ? 'up' : 'down'}"><span class="ix-arr" aria-hidden="true">${sign}</span> ${val} <small>${tr('ins.vsPrev')}</small></span>`;
  }
  function tile(label, value, deltaHtml, hint) {
    return `<div class="ix-tile"><span class="ix-tl">${label}</span><b class="ix-tv">${value}</b>${deltaHtml || ''}${hint ? `<span class="ix-th">${hint}</span>` : ''}</div>`;
  }
  // Horizontal bars (single series, value labels in text ink)
  function bars(items, { max, fmt = (v) => num(v), tip }) {
    const m = max ?? Math.max(1, ...items.map((i) => i.value || 0));
    return `<div class="ix-bars">${items.map((i) => `
      <div class="ix-bar" data-tip="${esc(tip ? tip(i) : `${i.label}: ${fmt(i.value)}`)}">
        <span class="ix-bl">${i.label}</span>
        <span class="ix-bt"><i style="width:${Math.max(0, Math.min(100, (100 * (i.value || 0)) / m))}%"></i></span>
        <span class="ix-bv">${i.value == null ? '–' : fmt(i.value)}${i.sub ? `<small>${i.sub}</small>` : ''}</span>
      </div>`).join('')}</div>`;
  }
  // Single-series line chart with crosshair tooltip (SVG, 2px line, recessive grid)
  function line(points, { yMin = 0, yMax = 100, fmt = pct, id }) {
    const W = LW, H = 210, L = 38, R = 10, T = 12, B = 26;
    const valid = points.filter((p) => p.value != null);
    if (valid.length < 2) return `<p class="ix-empty">${tr('ins.notEnough')}</p>`;
    const x = (i) => L + (i * (W - L - R)) / Math.max(1, points.length - 1);
    const y = (v) => T + (H - T - B) * (1 - (v - yMin) / (yMax - yMin));
    let d = '', started = false;
    points.forEach((p, i) => { if (p.value == null) { started = false; return; } d += `${started ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`; started = true; });
    const grid = [0, 25, 50, 75, 100].map((g) => { const v = yMin + ((yMax - yMin) * g) / 100; return `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="ix-grid"/><text x="${L - 6}" y="${y(v) + 4}" class="ix-ax" text-anchor="end">${fmt(v)}</text>`; }).join('');
    const step = Math.ceil(points.length / 6);
    const xl = points.map((p, i) => (i % step === 0 || i === points.length - 1 ? `<text x="${x(i)}" y="${H - 6}" class="ix-ax" text-anchor="middle">${esc(p.label)}</text>` : '')).join('');
    const last = valid[valid.length - 1], li = points.lastIndexOf(last);
    return `<div class="ix-line" id="${id}" data-points='${esc(JSON.stringify(points.map((p, i) => ({ x: x(i) / W, l: p.label, v: p.value, n: p.n }))))}'>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(tr('ins.trendAria'))}">
        ${grid}${xl}
        <path d="${d}" class="ix-path"/>
        <circle cx="${x(li)}" cy="${y(last.value)}" r="4" class="ix-dot"/>
        <line class="ix-cross" x1="0" x2="0" y1="${T}" y2="${H - B}" style="display:none"/>
      </svg></div>`;
  }
  // Heatmap (sequential single hue, count in each cell, hover tooltip)
  function heat(rowLabels, colLabels, matrix, tipFn, minCol = 36) {
    const max = Math.max(1, ...matrix.flat());
    const step = (v) => (v ? Math.min(6, 1 + Math.floor((5 * v) / max)) : 0);
    return `<div class="ix-heat" style="--cols:${colLabels.length};--min-col:${minCol}px">
      <span></span>${colLabels.map((c) => `<span class="ix-hc">${c}</span>`).join('')}
      ${rowLabels.map((r, i) => `<span class="ix-hr">${r}</span>${matrix[i].map((v, j) => `<span class="ix-cell s${step(v)}" data-tip="${esc(tipFn(i, j, v))}">${v ? num(v) : ''}</span>`).join('')}`).join('')}
    </div>`;
  }

  // ---------- Time helpers (Saudi time) ----------
  const fmtParts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Riyadh', weekday: 'short', hour: 'numeric', hour12: false });
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function riyadh(d) { const p = fmtParts.formatToParts(new Date(d)); return { dow: DOW.indexOf(p.find((x) => x.type === 'weekday').value), hour: +p.find((x) => x.type === 'hour').value % 24 }; }
  const BANDS = [[6, 11], [11, 15], [15, 18], [18, 23], [23, 30]]; // breakfast, lunch, afternoon, dinner, late
  const bandOf = (h) => { const hh = h < 6 ? h + 24 : h; return BANDS.findIndex(([a, b]) => hh >= a && hh < b); };

  function buckets(rows) {
    const days = state.days || Math.max(30, Math.ceil((Date.now() - Math.min(...rows.map((r) => +new Date(r.created_at)), Date.now())) / DAY));
    const size = days <= 31 ? 1 : days <= 120 ? 7 : 30;
    const n = Math.max(2, Math.ceil(days / size));
    const start = Date.now() - n * size * DAY;
    const out = Array.from({ length: n }, (_, i) => ({ t: start + i * size * DAY, rows: [] }));
    rows.forEach((r) => { const i = Math.floor((+new Date(r.created_at) - start) / (size * DAY)); if (out[i]) out[i].rows.push(r); });
    const df = new Intl.DateTimeFormat(I18N.lang === 'ar' ? 'ar-SA' : 'en-GB', size === 30 ? { month: 'short' } : { day: 'numeric', month: 'short' });
    return out.map((b) => ({ label: df.format(new Date(b.t + (size - 1) * DAY)), value: csat(b.rows), n: b.rows.length, count: b.rows.length }));
  }

  // ---------- Text themes ----------
  const STOP = new Set(('the a an and or but to of in on at for with was were is are it this that be been very so we our you your they them i my me not no too just at from had have has will would could there their its as by an if then than also really got get go went one ' +
    'في من على إلى الى عن مع هذا هذه ذلك التي الذي كان كانت هو هي انا أنا نحن لم لا ما و او أو ثم قد كل جدا جداً بس يا عند لكن ان أن إن مره مرة').split(/\s+/));
  function themes(rows) {
    const c = new Map();
    rows.forEach((r) => {
      textOf(r).toLowerCase().replace(/[ً-ٰٟ]/g, '').split(/[^a-z؀-ۿ]+/).forEach((w) => {
        if (w.length < 3 || STOP.has(w)) return;
        c.set(w, (c.get(w) || 0) + 1);
      });
    });
    return [...c.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 14);
  }

  // ---------- Render ----------
  async function render() {
    if (!root) return;
    root.innerHTML = `<div class="card"><p class="muted">${tr('ins.loading')}</p></div>`;
    try { await load(); } catch (e) { root.innerHTML = `<div class="card"><p class="muted">${esc(e.message)}</p></div>`; return; }
    draw();
  }

  function draw() {
    const { cur, prev } = periods();
    const admin = ctx.user.isAdmin;
    const scope = inScope();
    const multi = scope.length > 1;
    // Issues differ by type of business, so every issue view is built per type.
    const inView = state.biz === 'all' ? scope : scope.filter((b) => b.id === state.biz);
    const viewTypes = TYPES.filter((t) => inView.some((b) => (b.businessType || 'restaurant') === t));
    const ofType = (rows, t) => rows.filter((r) => typeOf(r.business_id) === t);
    const namesIssue = (rows, k) => rows.filter((r) => complaintsOf(r).includes(k));
    // The type's own list, plus anything older in the data (for example if a business changed type)
    const keysFor = (t, rows) => [...new Set([...RC.issuesFor({ businessType: t }), ...ISSUES.filter((k) => namesIssue(rows, k).length)])];
    // Group view: a group was picked, or every business this login sees belongs to the same group.
    viewGroup = state.group !== 'all' ? groupById(state.group)
      : (scope.length > 1 && scope.every((b) => b.groupId && b.groupId === scope[0].groupId) ? groupById(scope[0].groupId) : null);
    const priv = cur.filter((r) => r.route === 'private'), privPrev = prev.filter((r) => r.route === 'private');
    const open = priv.filter((r) => r.status !== 'resolved').length;
    const rh = resolveHours(cur), rhPrev = resolveHours(prev);
    // Service recovery: did the owner reply, and did the guest say it was fixed?
    const replied = (rows) => share(rows, (r) => !!r.reply);
    const answered = priv.filter((r) => r.guest_verdict), answeredPrev = privPrev.filter((r) => r.guest_verdict);
    const wonBack = (rows) => share(rows, (r) => r.guest_verdict === 'fixed');
    // Would recommend, and complaints handled by their deadline
    const recAnswered = cur.filter((r) => r.recommend), recPrev = prev.filter((r) => r.recommend);
    const recYes = (rows) => share(rows, (r) => r.recommend === 'yes');
    const onTime = (rows) => share(rows.filter((r) => r.status === 'resolved' && r.resolved_at && r.due_at), (r) => new Date(r.resolved_at) <= new Date(r.due_at));
    const late = (r) => r.route === 'private' && r.status !== 'resolved' && Date.now() > (r.due_at ? +new Date(r.due_at) : +new Date(r.created_at) + 48 * 36e5);
    const typesPresent = TYPES.filter((t) => bizList.some((b) => (b.businessType || 'restaurant') === t));

    const filters = `<div class="ix-filters">
      <div class="ix-seg" role="group" aria-label="${esc(tr('ins.period'))}">${[7, 30, 90, 365, 0].map((d) => `<button type="button" data-days="${d}" class="${state.days === d ? 'on' : ''}">${tr(d ? `ins.d${d}` : 'ins.all')}</button>`).join('')}</div>
      ${admin && typesPresent.length > 1 ? `<select data-f="type"><option value="all">${tr('ins.allTypes')}</option>${typesPresent.map((t) => `<option value="${t}" ${state.type === t ? 'selected' : ''}>${tr(`a.type.${t}`)}</option>`).join('')}</select>` : ''}
      ${groupList.length && (admin || groupList.length > 1 || bizList.some((b) => !b.groupId)) ? `<select data-f="group"><option value="all">${tr('ins.allGroups')}</option>${groupList.map((g) => `<option value="${g.id}" ${state.group === g.id ? 'selected' : ''}>${esc(gName(g))}</option>`).join('')}</select>` : ''}
      ${multi ? `<select data-f="biz"><option value="all">${tr(viewGroup ? 'ins.allBranches' : 'a.f.allBiz')}</option>${scope.map((b) => `<option value="${b.id}" ${state.biz === b.id ? 'selected' : ''}>${esc(RC.displayName(b, I18N.lang) || b.slug)}</option>`).join('')}</select>` : ''}
      <span class="ix-sp"></span>
      <label class="ix-sample"><input type="checkbox" data-f="sample" ${state.sample ? 'checked' : ''}/> ${tr('ins.sample')}</label>
      <button type="button" class="btn" data-act="csv">${tr('ins.csv')}</button>
    </div>${state.sample ? `<p class="ix-banner">${tr('ins.sampleBanner')}</p>` : ''}
    ${viewGroup ? `<div class="ix-group"><span class="ix-gi" aria-hidden="true">🏢</span><div><b>${esc(gName(viewGroup))}</b><span>${state.biz === 'all'
      ? tr('ins.grp.all', { n: num(scope.length) })
      : tr('ins.grp.one', { branch: esc(label(bizList.find((b) => b.id === state.biz) || {})) })}</span></div></div>` : ''}`;

    if (!cur.length) {
      root.innerHTML = filters + `<div class="card empty"><h2>${tr('ins.emptyT')}</h2><p class="muted">${tr('ins.emptyX')}</p></div>`;
      return;
    }

    // KPI scorecards
    const kpis = `<div class="ix-tiles">
      ${tile(tr('ins.k.responses'), num(cur.length), delta(cur.length, prev.length ? prev.length : null, { unit: 'n' }))}
      ${tile(tr('ins.k.csat'), pct(csat(cur)), delta(csat(cur), csat(prev)), tr('ins.k.csatHint'))}
      ${tile(tr('ins.k.avg'), avg(cur) == null ? '–' : `${num(+avg(cur).toFixed(1))}★`, delta(avg(cur), avg(prev), { digits: 1, unit: 'n' }))}
      ${tile(tr('ins.k.google'), pct(share(cur, (r) => r.route === 'google')), delta(share(cur, (r) => r.route === 'google'), share(prev, (r) => r.route === 'google')))}
      ${tile(tr('ins.k.open'), num(open), '', tr('ins.k.openHint', { n: num(priv.length) }))}
      ${tile(tr('ins.k.resolve'), rh == null ? '–' : `${num(+rh.toFixed(rh < 10 ? 1 : 0))}${tr('ins.h')}`, delta(rh, rhPrev, { unit: 'h', invert: true, digits: 1 }), tr('ins.k.resolveHint'))}
      ${tile(tr('ins.k.replied'), pct(replied(priv)), delta(replied(priv), replied(privPrev)), tr('ins.k.repliedHint'))}
      ${tile(tr('ins.k.won'), pct(wonBack(answered)), delta(wonBack(answered), wonBack(answeredPrev)), tr('ins.k.wonHint', { a: num(answered.length), n: num(priv.length) }))}
      ${tile(tr('ins.k.rec'), pct(recYes(recAnswered)), delta(recYes(recAnswered), recYes(recPrev)), tr('ins.k.recHint', { a: num(recAnswered.length), n: num(cur.length) }))}
      ${tile(tr('ins.k.onTime'), pct(onTime(priv)), delta(onTime(priv), onTime(privPrev)), tr('ins.k.onTimeHint', { n: num(priv.filter(late).length) }))}
    </div>`;

    // Alerts (case management style)
    const alerts = [];
    const now = Date.now();
    const stale = priv.filter(late);
    if (stale.length) alerts.push(['critical', tr('ins.al.stale', { n: num(stale.length) })]);
    // Escalation: the group owner sees which branch is past its deadlines
    if (multi) scope.map((b) => [b, stale.filter((r) => r.business_id === b.id).length]).filter((x) => x[1]).sort((a, z) => z[1] - a[1]).slice(0, 3)
      .forEach(([b, n]) => alerts.push(['critical', tr('ins.al.staleBiz', { name: label(b), n: num(n) })]));
    scope.forEach((b) => {
      const c = cur.filter((r) => r.business_id === b.id), p = prev.filter((r) => r.business_id === b.id);
      if (c.length >= 5 && p.length >= 5 && csat(p) - csat(c) >= 10) alerts.push(['serious', tr('ins.al.drop', { name: label(b), a: pct(csat(p)), b: pct(csat(c)) })]);
    });
    viewTypes.forEach((t) => {
      const pr = ofType(priv, t);
      const top = keysFor(t, pr).map((k) => [k, namesIssue(pr, k).length]).sort((a, b) => b[1] - a[1])[0];
      if (top && top[1] >= 3) alerts.push(['warning', tr(viewTypes.length > 1 ? 'ins.al.issueT' : 'ins.al.issue', { type: tr(`a.type.${t}`), issue: tr(`a.issue.${top[0]}`), n: num(top[1]) })]);
    });
    const ICON = { critical: '⛔', serious: '▼', warning: '⚠' };
    const alertsHtml = alerts.length ? `<div class="ix-alerts">${alerts.map(([lvl, msg]) => `<div class="ix-alert ${lvl}"><span class="ix-ai" aria-hidden="true">${ICON[lvl]}</span><b>${tr(`ins.lvl.${lvl}`)}</b><span>${esc(msg)}</span></div>`).join('')}</div>` : '';

    // Trend + volume (two charts, never a dual axis)
    const b = buckets(cur);
    const trend = `<div class="ix-grid2">
      <div class="card"><h3>${tr('ins.c.trend')}</h3><p class="muted small">${tr('ins.c.trendSub')}</p>${line(b, { id: 'ixTrend' })}</div>
      <div class="card"><h3>${tr('ins.c.volume')}</h3><p class="muted small">${tr('ins.c.volumeSub')}</p>${bars(b.slice(-8).map((x) => ({ label: x.label, value: x.count })), { tip: (i) => tr('ins.tip.volume', { l: i.label, n: num(i.value) }) })}</div>
    </div>`;

    // Rating distribution
    const dist = [5, 4, 3, 2, 1].map((s) => ({ label: `${num(s)}★`, value: cur.filter((r) => r.rating === s).length }));
    const distHtml = `<div class="card"><h3>${tr('ins.c.dist')}</h3>${bars(dist, { tip: (i) => tr('ins.tip.dist', { l: i.label, n: num(i.value), p: pct((100 * i.value) / cur.length) }), fmt: (v) => `${num(v)} · ${pct((100 * v) / cur.length)}` })}</div>`;

    // Issue drivers: frequency + rating when present
    const withIssues = cur.filter((r) => complaintsOf(r).length);
    const driverCard = (t) => {
      const rows = ofType(withIssues, t);
      const drivers = keysFor(t, rows).map((k) => { const hit = namesIssue(rows, k); return { k, n: hit.length, avg: avg(hit) }; }).filter((d) => d.n).sort((a, b) => b.n - a.n);
      return `<div class="card"><h3>${tr(`ins.c.drivers.${t}`)}</h3><p class="muted small">${tr('ins.c.driversSub')}</p>
      ${drivers.length ? bars(drivers.map((d) => ({ label: `${ISSUE_ICON[d.k]} ${tr(`a.issue.${d.k}`)}`, value: (100 * d.n) / Math.max(1, rows.length), sub: ` · ${num(+d.avg.toFixed(1))}★` })), { max: 100, fmt: pct, tip: (i) => i.label }) : `<p class="ix-empty">${tr('ins.noIssues')}</p>`}</div>`;
    };
    const typesWithIssues = viewTypes.filter((t) => ofType(withIssues, t).length);
    const driverHtml = (typesWithIssues.length ? typesWithIssues : [viewTypes.length === 1 ? viewTypes[0] : 'other']).map(driverCard).join('');

    // What reviews mention: for each topic, how many reviews praise it and how many complain
    const mentionCard = (t) => {
      const rows = ofType(cur, t).filter((r) => topicsOf(r).length);
      if (!rows.length) return '';
      const items = keysFor(t, rows).map((k) => {
        const hit = rows.map((r) => topicsOf(r).find((x) => x.k === k)).filter(Boolean);
        return { k, p: hit.filter((x) => x.pol === 'pos').length, n: hit.filter((x) => x.pol === 'neg').length };
      }).filter((x) => x.p + x.n).sort((a, b) => (b.p + b.n) - (a.p + a.n));
      if (!items.length) return '';
      const m = Math.max(1, ...items.map((x) => Math.max(x.p, x.n)));
      return `<div class="card"><h3>${tr('ins.c.mentions')}${viewTypes.length > 1 ? ` · ${tr(`a.type.${t}`)}` : ''}</h3><p class="muted small">${tr('ins.c.mentionsSub', { n: num(rows.length) })}</p>
        <div class="ix-mix"><span></span><span class="ix-mh">👍 ${tr('ins.praise')}</span><span class="ix-mh">👎 ${tr('ins.complaint')}</span>
        ${items.map((x) => { const tip = esc(tr('ins.tip.mention', { t: tr(`a.topic.${x.k}`), p: num(x.p), n: num(x.n) })); return `<span class="ix-ml" data-tip="${tip}">${ISSUE_ICON[x.k] || ''} ${tr(`a.topic.${x.k}`)}</span>
          <span class="ix-mc pos" data-tip="${tip}"><i style="width:${(100 * x.p) / m}%"></i><b>${num(x.p)}</b></span>
          <span class="ix-mc neg" data-tip="${tip}"><i style="width:${(100 * x.n) / m}%"></i><b>${num(x.n)}</b></span>`; }).join('')}</div></div>`;
    };
    const mentionCards = viewTypes.map(mentionCard).filter(Boolean);
    const mentionHtml = mentionCards.length ? `<div class="ix-grid2">${mentionCards.join('')}</div>` : '';

    // How you compare nearby: similar businesses on Google Maps (needs one business in view)
    areaBiz = inView.length === 1 ? inView[0] : null;
    const areaHtml = areaCard(areaBiz, multi, areaBiz ? cur.filter((r) => r.business_id === areaBiz.id) : []);

    // CSAT by business type (portfolio) or benchmark (owner)
    let segHtml = '';
    const typesInScope = typesPresent.filter((t) => scope.some((b) => (b.businessType || 'restaurant') === t));
    if (admin && typesInScope.length > 1) {
      const rows = typesInScope.map((t) => { const rr = cur.filter((r) => typeOf(r.business_id) === t); return { label: tr(`a.type.${t}`), value: csat(rr), sub: ` · ${num(rr.length)}` }; }).filter((x) => x.value != null);
      segHtml = `<div class="card"><h3>${tr('ins.c.byType')}</h3><p class="muted small">${tr('ins.c.byTypeSub')}</p>${bars(rows, { max: 100, fmt: pct, tip: (i) => `${i.label}: ${pct(i.value)} CSAT` })}</div>`;
    } else if (!admin) {
      const myType = bizList[0]?.businessType || 'restaurant';
      const bm = bench.find((x) => x.business_type === myType);
      segHtml = `<div class="card"><h3>${tr('ins.c.bench')}</h3>${bm
        ? bars([{ label: tr('ins.you'), value: csat(cur) }, { label: tr('ins.typeAvg', { type: tr(`a.type.${myType}`) }), value: +bm.csat, sub: ` · ${num(bm.businesses)} ${tr('ins.biz')}` }], { max: 100, fmt: pct })
        : `<p class="ix-empty">${tr('ins.benchSoon')}</p>`}</div>`;
    }

    // Group comparison: each brand's totals across its branches
    let groupsHtml = '';
    const groupsShown = groupList.filter((g) => scope.some((b) => b.groupId === g.id));
    if (!viewGroup && groupsShown.length) {
      const rows = groupsShown.map((g) => {
        const ids = scope.filter((b) => b.groupId === g.id).map((b) => b.id);
        const c = cur.filter((r) => ids.includes(r.business_id)), p = prev.filter((r) => ids.includes(r.business_id));
        const per = ids.map((id) => [id, csat(c.filter((r) => r.business_id === id))]).filter((x) => x[1] != null).sort((a, z) => z[1] - a[1]);
        const pr = c.filter((r) => r.route === 'private'), ans = pr.filter((r) => r.guest_verdict);
        return { g, branches: ids.length, n: c.length, csat: csat(c), d: c.length && p.length ? csat(c) - csat(p) : null, won: wonBack(ans), best: per[0], worst: per.length > 1 ? per[per.length - 1] : null };
      }).filter((r) => r.n).sort((a, z) => (z.csat ?? -1) - (a.csat ?? -1));
      const br = (x) => (x ? `${esc(label(bizList.find((b) => b.id === x[0])))} <small class="muted">${pct(x[1])}</small>` : '–');
      if (rows.length) groupsHtml = `<div class="card"><h3>${tr('ins.c.groups')}</h3><p class="muted small">${tr('ins.c.groupsSub')}</p>
        <div class="ix-tablewrap"><table class="ix-table"><thead><tr><th>${tr('ins.t.group')}</th><th>${tr('ins.t.branches')}</th><th>${tr('ins.t.n')}</th><th>${tr('ins.k.csat')}</th><th>${tr('ins.t.change')}</th><th>${tr('ins.k.won')}</th><th>${tr('ins.t.best')}</th><th>${tr('ins.t.worst')}</th></tr></thead>
        <tbody>${rows.map((r) => `<tr class="ix-click" data-group="${r.g.id}" title="${esc(tr('ins.t.open'))}"><td><b>${esc(gName(r.g))}</b></td><td>${num(r.branches)}</td><td>${num(r.n)}</td><td><b>${pct(r.csat)}</b></td>
          <td>${r.d == null ? '–' : Math.round(r.d) === 0 ? '<span class="ix-delta flat">→ 0</span>' : `<span class="ix-delta ${r.d >= 0 ? 'up' : 'down'}"><span class="ix-arr">${r.d >= 0 ? '▲' : '▼'}</span> ${num(Math.abs(Math.round(r.d)))}</span>`}</td>
          <td>${pct(r.won)}</td><td>${br(r.best)}</td><td>${br(r.worst)}</td></tr>`).join('')}</tbody></table></div></div>`;
    }

    // Location leaderboard
    let boardHtml = '';
    if (multi) {
      const rows = scope.map((bz) => {
        const c = cur.filter((r) => r.business_id === bz.id), p = prev.filter((r) => r.business_id === bz.id);
        const pr = c.filter((r) => r.route === 'private');
        const ti = ISSUES.map((k) => [k, pr.filter((r) => complaintsOf(r).includes(k)).length]).sort((a, z) => z[1] - a[1])[0];
        return { bz, n: c.length, csat: csat(c), d: c.length && p.length ? csat(c) - csat(p) : null, open: pr.filter((r) => r.status !== 'resolved').length, won: wonBack(pr.filter((r) => r.guest_verdict)), top: ti && ti[1] ? ti[0] : null };
      }).filter((r) => r.n);
      const key = { csat: (r) => r.csat ?? -1, n: (r) => r.n, open: (r) => r.open, d: (r) => r.d ?? -999, won: (r) => r.won ?? -1 }[state.sort] || ((r) => r.csat);
      rows.sort((a, z) => key(z) - key(a));
      boardHtml = `<div class="card"><h3>${tr(viewGroup ? 'ins.c.boardBranch' : 'ins.c.board')}</h3><p class="muted small">${tr('ins.c.boardSub')}</p>
        <div class="ix-tablewrap"><table class="ix-table"><thead><tr><th>#</th><th>${tr(viewGroup ? 'ins.t.branch' : 'ins.t.biz')}</th><th>${tr('a.type')}</th>
        ${[['n', 'ins.t.n'], ['csat', 'ins.k.csat'], ['d', 'ins.t.change'], ['open', 'ins.k.open'], ['won', 'ins.k.won']].map(([k, l]) => `<th><button type="button" data-sort="${k}" class="${state.sort === k ? 'on' : ''}">${tr(l)}</button></th>`).join('')}<th>${tr('ins.t.top')}</th></tr></thead>
        <tbody>${rows.map((r, i) => `<tr><td>${num(i + 1)}</td><td><b>${esc(label(r.bz))}</b></td><td>${tr(`a.type.${r.bz.businessType || 'restaurant'}`)}</td><td>${num(r.n)}</td><td><b>${pct(r.csat)}</b></td>
          <td>${r.d == null ? '–' : Math.round(r.d) === 0 ? '<span class="ix-delta flat">→ 0</span>' : `<span class="ix-delta ${r.d >= 0 ? 'up' : 'down'}"><span class="ix-arr">${r.d >= 0 ? '▲' : '▼'}</span> ${num(Math.abs(Math.round(r.d)))}</span>`}</td><td>${num(r.open)}</td><td>${pct(r.won)}</td><td>${r.top ? `${ISSUE_ICON[r.top]} ${tr(`a.issue.${r.top}`)}` : '–'}</td></tr>`).join('')}</tbody></table></div></div>`;
    }

    // Heatmap business × issue
    let heatBizHtml = '';
    if (multi && withIssues.length) {
      const cards = typesWithIssues.map((t) => {
        const rows = ofType(withIssues, t);
        const bs = scope.filter((bz) => rows.some((r) => r.business_id === bz.id));
        const hk = keysFor(t, rows);
        const m = bs.map((bz) => hk.map((k) => namesIssue(rows, k).filter((r) => r.business_id === bz.id).length));
        return `<div class="card"><h3>${tr(viewGroup ? 'ins.c.heatBranch' : `ins.c.heatBiz.${t}`)}</h3><p class="muted small">${tr('ins.c.heatBizSub')}</p>
        ${heat(bs.map((bz) => esc(label(bz))), hk.map((k) => `${ISSUE_ICON[k]}<small>${tr(`a.issue.${k}`)}</small>`), m, (i, j, v) => tr('ins.tip.heatBiz', { b: label(bs[i]), i: tr(`a.issue.${hk[j]}`), n: num(v) }), 78)}</div>`;
      });
      heatBizHtml = cards.join('');
    }

    // When problems happen: day × time band for low ratings
    const low = cur.filter((r) => r.rating <= 3);
    let whenHtml = '';
    if (low.length) {
      const m = DOW.map(() => BANDS.map(() => 0));
      const band = (i) => tr(`${viewTypes.length === 1 && viewTypes[0] === 'restaurant' ? 'ins.band' : 'ins.time'}.${i}`);
      low.forEach((r) => { const t = riyadh(r.created_at); const bi = bandOf(t.hour); if (bi >= 0 && t.dow >= 0) m[t.dow][bi]++; });
      whenHtml = `<div class="card"><h3>${tr('ins.c.when')}</h3><p class="muted small">${tr('ins.c.whenSub')}</p>
        ${heat(DOW.map((d) => tr(`ins.dow.${d}`)), BANDS.map((_, i) => band(i)), m, (i, j, v) => tr('ins.tip.when', { d: tr(`ins.dow.${DOW[i]}`), b: band(j), n: num(v) }))}</div>`;
    }

    // Text themes
    const th = themes(low);
    const themeHtml = `<div class="card"><h3>${tr('ins.c.themes')}</h3><p class="muted small">${tr('ins.c.themesSub')}</p>
      ${th.length ? `<div class="ix-words">${th.map(([w, n]) => `<span class="ix-word" style="--w:${(0.85 + (0.6 * n) / th[0][1]).toFixed(2)}" data-tip="${esc(tr('ins.tip.word', { w, n: num(n) }))}" dir="auto">${esc(w)} <small>${num(n)}</small></span>`).join('')}</div>` : `<p class="ix-empty">${tr('ins.noWords')}</p>`}</div>`;

    // Language split
    const ar = cur.filter((r) => r.lang === 'ar').length, en = cur.filter((r) => r.lang === 'en').length;
    const langHtml = ar + en ? `<div class="card"><h3>${tr('ins.c.lang')}</h3>${bars([{ label: 'العربية', value: ar }, { label: 'English', value: en }], { fmt: (v) => `${num(v)} · ${pct((100 * v) / (ar + en))}` })}<p class="muted small">${tr('ins.c.langSub')}</p></div>` : '';

    // Staff shout-outs: who guests thanked, per branch
    const shoutMap = new Map();
    cur.filter((r) => r.shoutout).forEach((r) => {
      const key = `${r.business_id}|${r.shoutout.trim().toLowerCase()}`;
      const e = shoutMap.get(key) || { name: r.shoutout.trim(), id: r.business_id, n: 0 };
      e.n++; shoutMap.set(key, e);
    });
    const shouts = [...shoutMap.values()].sort((a, z) => z.n - a.n).slice(0, 8);
    const shoutHtml = shouts.length ? `<div class="card"><h3>${tr('ins.c.shout')}</h3><p class="muted small">${tr('ins.c.shoutSub')}</p>${bars(shouts.map((x) => ({ label: esc(x.name), value: x.n, sub: multi ? ` · ${esc(label(bizList.find((b) => b.id === x.id) || {}))}` : '' })), { tip: (i) => tr('ins.tip.shout', { l: i.label, n: num(i.value) }) })}</div>` : '';
    const recHtml = recAnswered.length ? `<div class="card"><h3>${tr('ins.c.rec')}</h3><p class="muted small">${tr('ins.c.recSub')}</p>${bars(['yes', 'maybe', 'no'].map((k) => ({ label: tr(`a.rec.${k}`), value: recAnswered.filter((r) => r.recommend === k).length })), { fmt: (v) => `${num(v)} · ${pct((100 * v) / recAnswered.length)}` })}</div>` : '';

    // AI summary, only on request: each run uses part of the free daily allowance
    const aiKey = [state.days, state.group, state.type, state.biz, I18N.lang].join('|');
    const aiText = aiNote.key === aiKey ? aiNote.text : '';
    const aiHtml = `<div class="card ix-ai-card"><div class="ix-ai-top"><div><h3>✨ ${tr('ins.ai.t')}</h3><p class="muted small">${tr('ins.ai.x')}</p></div>
      <button type="button" class="btn" data-act="ai" ${aiNote.busy || state.sample ? 'disabled' : ''}>${tr(aiNote.busy ? 'ins.ai.busy' : aiText ? 'ins.ai.again' : 'ins.ai.go')}</button></div>
      ${state.sample ? `<p class="ix-empty">${tr('ins.ai.sample')}</p>` : ''}
      ${aiText ? `<div class="ix-ai-text" dir="auto">${esc(aiText)}</div><p class="muted small ix-ai-note">${tr('ins.ai.note')}</p>` : ''}</div>`;

    root.innerHTML = filters + alertsHtml + aiHtml + kpis + trend
      + `<div class="ix-grid2">${driverHtml}${distHtml}</div>`
      + mentionHtml + areaHtml
      + `<div class="ix-grid2">${segHtml}${themeHtml}</div>`
      + groupsHtml + boardHtml + heatBizHtml + `<div class="ix-grid2">${recHtml}${shoutHtml}</div>` + `<div class="ix-grid2">${whenHtml}${langHtml}</div>`
      + `<p class="muted small ix-foot">${tr('ins.foot')}</p>`;
  }

  // ---------- Interaction ----------
  let tipEl;
  function showTip(text, x, y) {
    if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'ix-tip'; document.body.appendChild(tipEl); }
    tipEl.textContent = text; tipEl.hidden = false;
    const r = tipEl.getBoundingClientRect();
    tipEl.style.left = `${Math.min(innerWidth - r.width - 8, Math.max(8, x + 14))}px`;
    tipEl.style.top = `${Math.max(8, y - r.height - 10)}px`;
  }
  const hideTip = () => { if (tipEl) tipEl.hidden = true; };

  function bind(el) {
    el.addEventListener('click', (e) => {
      const d = e.target.closest('[data-days]'); if (d) { state.days = +d.dataset.days; render(); return; }
      const s = e.target.closest('[data-sort]'); if (s) { state.sort = s.dataset.sort; draw(); return; }
      const g = e.target.closest('[data-group]'); if (g) { state.group = g.dataset.group; state.biz = 'all'; draw(); root.scrollIntoView({ behavior: 'smooth' }); return; }
      if (e.target.closest('[data-act="csv"]')) csv();
      if (e.target.closest('[data-act="ai"]')) aiSummary();
      if (e.target.closest('[data-act="area"]')) areaRun();
    });
    el.addEventListener('change', (e) => {
      const ak = e.target.dataset.area;
      if (ak) { area[ak] = ak === 'radius' ? +e.target.value : e.target.value; draw(); return; }
      const f = e.target.dataset.f; if (!f) return;
      if (f === 'sample') { state.sample = e.target.checked; state.biz = 'all'; state.type = 'all'; state.group = 'all'; render(); return; }
      state[f] = e.target.value; if (f === 'type' || f === 'group') state.biz = 'all'; draw();
    });
    el.addEventListener('mousemove', (e) => {
      const t = e.target.closest('[data-tip]');
      if (t) { showTip(t.dataset.tip, e.clientX, e.clientY); return; }
      const ln = e.target.closest('.ix-line');
      if (ln) {
        const pts = JSON.parse(ln.dataset.points); const box = ln.getBoundingClientRect();
        const fx = (e.clientX - box.left) / box.width;
        const p = pts.reduce((a, b) => (Math.abs(b.x - fx) < Math.abs(a.x - fx) ? b : a));
        const cross = ln.querySelector('.ix-cross'); cross.style.display = ''; cross.setAttribute('x1', p.x * LW); cross.setAttribute('x2', p.x * LW);
        showTip(p.v == null ? `${p.l}: ${tr('ins.noData')}` : tr('ins.tip.trend', { l: p.l, v: pct(p.v), n: num(p.n) }), e.clientX, e.clientY); return;
      }
      hideTip();
    });
    el.addEventListener('mouseleave', () => { hideTip(); el.querySelectorAll('.ix-cross').forEach((c) => (c.style.display = 'none')); });
  }

  async function aiSummary() {
    if (aiNote.busy) return;
    const key = [state.days, state.group, state.type, state.biz, I18N.lang].join('|');
    aiNote = { key: '', text: '', busy: true }; draw();
    const ids = (state.biz === 'all' ? inScope() : bizList.filter((b) => b.id === state.biz)).map((b) => b.id);
    const res = await RC.aiAssist({ action: 'summary', business_ids: ids, days: state.days, lang: I18N.lang });
    aiNote = { key: res?.text ? key : '', text: res?.text || '', busy: false };
    if (!res?.text) showAiError(res?.error);
    draw();
  }
  const showAiError = (code) => ctx.toast?.(tr(`ai.err.${code || 'engine'}`));

  // ---------- Area benchmark ----------
  // The category in use: the one picked in the card if it fits this business's type, else the saved one
  const areaCat = (b) => { const c = area.category ?? b.subType ?? ''; return (RC.SUB_TYPES[b.businessType || 'restaurant'] || []).includes(c) ? c : ''; };
  const areaKey = (b) => [b.id, area.radius, areaCat(b), I18N.lang].join('|');
  const distTxt = (m) => (m == null ? '' : m < 1000 ? tr('ins.area.m', { n: num(Math.round(m / 10) * 10) }) : tr('ins.area.km', { n: num(+(m / 1000).toFixed(1)) }));
  const stars = (v) => (v == null ? '–' : `${num(+v.toFixed(1))}★`);
  function band(d) {
    if (d == null) return null;
    if (d >= 0.2) return ['above', '▲'];
    if (d > -0.2) return ['par', '●'];
    if (d > -0.5) return ['close', '▼'];
    return ['below', '▼'];
  }
  function areaCard(b, multi, myRows = []) {
    if (!b) return multi ? `<div class="card ix-area"><h3>📍 ${tr('ins.area.t')}</h3><p class="muted small">${tr('ins.area.pick')}</p></div>` : '';
    const t = b.businessType || 'restaurant';
    const cat = areaCat(b);
    const res = area.results.get(areaKey(b));
    const controls = `<div class="ix-area-ctl">
        <label><span>${tr('ins.area.cat')}</span><select data-area="category"><option value="">${tr('a.sub.same')}</option>${(RC.SUB_TYPES[t] || []).map((k) => `<option value="${k}" ${cat === k ? 'selected' : ''}>${tr(`a.sub.${k}`)}</option>`).join('')}</select></label>
        <label><span>${tr('ins.area.radius')}</span><select data-area="radius">${[500, 1000, 1500, 3000, 5000].map((m) => `<option value="${m}" ${area.radius === m ? 'selected' : ''}>${distTxt(m)}</option>`).join('')}</select></label>
        <button type="button" class="btn primary" data-act="area" ${area.busy ? 'disabled' : ''}>${tr(area.busy ? 'ins.area.busy' : res?.places ? 'ins.area.again' : 'ins.area.go')}</button>
      </div>`;
    let body = '';
    if (res?.error) body = `<p class="ix-empty">${tr(`area.err.${res.error}`)}</p>`;
    else if (res?.places) body = areaResult(b, res, myRows);
    return `<div class="card ix-area"><h3>📍 ${tr('ins.area.t')}</h3><p class="muted small">${tr('ins.area.x', { name: esc(label(b)), who: tr(`ins.who.${b.businessType || 'restaurant'}`) })}</p>${controls}
      ${state.sample ? `<p class="ix-banner">${tr('ins.area.sample')}</p>` : ''}${body}</div>`;
  }
  function areaResult(b, res, myRows = []) {
    // Places with only a handful of reviews (new listings, food trucks) would skew the average and the rank
    const anyRated = res.places.filter((p) => p.rating != null && p.count > 0);
    const established = anyRated.filter((p) => p.count >= 10);
    const rated = established.length >= 3 ? established : anyRated;
    const skipped = anyRated.length - rated.length;
    if (!rated.length) return `<p class="ix-empty">${tr('ins.area.none', { d: distTxt(res.radius) })}</p>`;
    const mean = rated.reduce((s, p) => s + p.rating, 0) / rated.length;
    const mine = res.me.rating;
    const diff = mine == null ? null : Math.round((mine - mean) * 10) / 10;
    const bd = band(diff);
    const all = [...rated.map((p) => ({ ...p, you: false })), ...(mine != null ? [{ name: res.me.name, rating: mine, count: res.me.count, distance: 0, you: true }] : [])]
      .sort((a, z) => z.rating - a.rating || z.count - a.count);
    const rank = all.findIndex((p) => p.you) + 1;
    const tiles = `<div class="ix-area-tiles">
        <div class="ix-at"><span>${tr('ins.area.you')}</span><b>${stars(mine)}</b><small>${tr('ins.area.reviews', { n: num(res.me.count || 0) })}</small></div>
        <div class="ix-at"><span>${tr('ins.area.avg')}</span><b>${stars(mean)}</b><small>${tr('ins.area.avgHint', { n: num(rated.length), d: distTxt(res.radius) })}${skipped ? ` · ${tr('ins.area.skipped', { n: num(skipped) })}` : ''}</small></div>
        <div class="ix-at"><span>${tr('ins.area.diff')}</span><b class="ix-band ${bd ? bd[0] : ''}">${diff == null ? '–' : `${diff >= 0 ? '+' : '−'}${num(+Math.abs(diff).toFixed(1))}`}</b><small>${bd ? `<span class="ix-band ${bd[0]}">${bd[1]} ${tr(`ins.area.${bd[0]}`)}</span>` : ''}</small></div>
        <div class="ix-at"><span>${tr('ins.area.rank')}</span><b>${rank ? `#${num(rank)}` : '–'}</b><small>${tr('ins.area.rankOf', { n: num(all.length) })}</small></div>
      </div>`;
    const shown = all.slice(0, 15);
    if (rank > 15) shown.push(all[rank - 1]);
    const list = `<h4 class="ix-area-h">${tr('ins.area.list')}</h4><p class="muted small">${tr('ins.area.listSub')}</p>
      <div class="ix-bars ix-area-list">${shown.map((p) => `
        <div class="ix-bar${p.you ? ' you' : ''}" data-tip="${esc(`${p.name}: ${stars(p.rating)} · ${tr('ins.area.reviews', { n: num(p.count) })}${p.you ? '' : ` · ${distTxt(p.distance)}`}`)}">
          <span class="ix-bl">${p.you ? `<b>${tr('ins.area.youTag')}</b> · ` : ''}${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.name)}</a>` : esc(p.name)}${p.you ? '' : ` <small>· ${distTxt(p.distance)}</small>`}</span>
          <span class="ix-bt"><i style="width:${(100 * p.rating) / 5}%"></i></span>
          <span class="ix-bv">${stars(p.rating)}<small> · ${num(p.count)}</small></span>
        </div>`).join('')}</div>`;
    // What customers of nearby businesses mention (topics in the reviews Google shares)
    const keys = RC.issuesFor(b);
    const revs = res.places.flatMap((p) => p.reviews || []).filter((r) => r.text);
    const found = revs.map((r) => RFTopics.analyze(r.text, keys, r.rating));
    const items = keys.map((k) => {
      const hit = found.map((f) => f.find((x) => x.k === k)).filter(Boolean);
      return { k, p: hit.filter((x) => x.pol === 'pos').length, n: hit.filter((x) => x.pol === 'neg').length };
    }).filter((x) => x.p + x.n).sort((a, z) => (z.p + z.n) - (a.p + a.n));
    const m = Math.max(1, ...items.map((x) => Math.max(x.p, x.n)));
    const mentions = items.length ? `<h4 class="ix-area-h">${tr('ins.area.mentions', { who: tr(`ins.who.${b.businessType || 'restaurant'}`) })}</h4><p class="muted small">${tr('ins.area.mentionsSub', { n: num(revs.length) })}</p>
      <div class="ix-mix"><span></span><span class="ix-mh">👍 ${tr('ins.praise')}</span><span class="ix-mh">👎 ${tr('ins.complaint')}</span>
      ${items.map((x) => { const tip = esc(tr('ins.tip.mention', { t: tr(`a.topic.${x.k}`), p: num(x.p), n: num(x.n) })); return `<span class="ix-ml" data-tip="${tip}">${ISSUE_ICON[x.k] || ''} ${tr(`a.topic.${x.k}`)}</span>
        <span class="ix-mc pos" data-tip="${tip}"><i style="width:${(100 * x.p) / m}%"></i><b>${num(x.p)}</b></span>
        <span class="ix-mc neg" data-tip="${tip}"><i style="width:${(100 * x.n) / m}%"></i><b>${num(x.n)}</b></span>`; }).join('')}</div>` : '';
    // What this tells you: plain-language findings worked out from the numbers above (rules, no AI)
    const notes = [];
    const fmtD = (d) => num(+Math.abs(d).toFixed(1));
    if (mine != null && bd) notes.push(tr(`ins.area.f.${bd[0] === 'above' ? 'above' : bd[0] === 'par' ? 'par' : 'below'}`, { d: fmtD(diff), avg: stars(mean), r: num(rank), n: num(all.length) }));
    // Best-rated nearby, ignoring places with only a handful of reviews
    const solid = rated.filter((p) => p.count >= 30);
    const lead = (solid.length ? solid : rated).slice().sort((a, z) => z.rating - a.rating || z.count - a.count)[0];
    if (lead && mine != null && mine >= lead.rating) notes.push(tr('ins.area.f.leaderYou'));
    else if (lead) notes.push(tr('ins.area.f.leader', { name: esc(lead.name), rating: stars(lead.rating), count: num(lead.count), dist: distTxt(lead.distance) }));
    // Review volume: how many Google reviews you have against the typical nearby business
    const counts = rated.map((p) => p.count).sort((a, z) => a - z);
    const med = counts[Math.floor(counts.length / 2)];
    if (med != null && res.me.count != null) notes.push(tr(res.me.count >= med ? 'ins.area.f.volMore' : 'ins.area.f.volLess', { mine: num(res.me.count), med: num(med) }));
    const high = rated.filter((p) => p.rating >= 4.5).length;
    if (high) notes.push(tr('ins.area.f.high', { k: num(high), n: num(rated.length) }));
    // Topics: where nearby places are weak and you are strong, and the other way round
    if (revs.length) {
      const share = (x, of) => (of ? (100 * x) / of : 0);
      const theirs = Object.fromEntries(items.map((x) => [x.k, { neg: share(x.n, revs.length), pos: share(x.p, revs.length) }]));
      const myT = myRows.map((r) => topicsOf(r)).filter((t) => t.length);
      const praisedTop = items.slice().sort((a, z) => z.p - a.p)[0];
      if (praisedTop?.p) notes.push(tr('ins.area.f.praised', { who: tr(`ins.who.${b.businessType || 'restaurant'}`), topic: tr(`a.topic.${praisedTop.k}`), x: pct(theirs[praisedTop.k].pos) }));
      if (myT.length >= 5) {
        const myNeg = (k) => share(myT.filter((t) => t.some((x) => x.k === k && x.pol === 'neg')).length, myT.length);
        const gaps = keys.map((k) => ({ k, them: theirs[k]?.neg || 0, me: myNeg(k) }));
        const win = gaps.filter((g) => g.them >= 15 && g.me <= g.them / 2).sort((a, z) => (z.them - z.me) - (a.them - a.me))[0];
        const watch = gaps.filter((g) => g.me - g.them >= 15).sort((a, z) => (z.me - z.them) - (a.me - a.them))[0];
        if (win) notes.push(tr('ins.area.f.win', { who: tr(`ins.who.${b.businessType || 'restaurant'}`), topic: tr(`a.topic.${win.k}`), x: pct(win.them), y: pct(win.me) }));
        if (watch) notes.push(tr('ins.area.f.watch', { topic: tr(`a.topic.${watch.k}`), x: pct(watch.them), y: pct(watch.me) }));
      } else notes.push(myT.length ? tr('ins.area.f.few', { n: num(myT.length) }) : tr('ins.area.f.none'));
    }
    const findings = notes.length ? `<div class="ix-area-notes"><h4 class="ix-area-h">${tr('ins.area.f.t')}</h4><ul>${notes.map((n) => `<li>${n}</li>`).join('')}</ul></div>` : '';
    return tiles + findings + list + mentions + `<p class="muted small ix-area-src">${tr('ins.area.src')}</p>`;
  }
  async function areaRun() {
    const b = areaBiz;
    if (!b || area.busy) return;
    const key = areaKey(b);
    area.busy = true; draw();
    const res = state.sample ? areaSample(b) : await RC.areaBenchmark({ business_id: b.id, radius: area.radius, category: areaCat(b), lang: I18N.lang });
    area.results.set(key, res || { error: 'engine' });
    area.busy = false; draw();
  }
  // Made-up nearby businesses for the Sample data preview
  function areaSample(b) {
    let seed = 11 + b.id.length; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const names = { restaurant: ['Corniche Grill', 'Red Sea Fish', 'Spice Lane', 'Sultan Kitchen', 'Harbour Bites', 'Golden Kabsa', 'Nakheel Diner', 'Pearl Seafood', 'Sahara Shawarma', 'Blue Wave Café', 'Olive Tree', 'Marina Burgers', 'Dune Steak', 'Saffron House'],
      hotel: ['Palm Bay Hotel', 'Seaview Suites', 'Old Town Inn', 'Harbour Hotel', 'Desert Rose Hotel', 'Marina Stay', 'Al Noor Residence', 'Corniche Apartments'],
      clinic: ['Care Plus Clinic', 'Bright Smile Dental', 'City Medical Centre', 'Family Clinic', 'Pearl Dental', 'Al Shifa Hospital', 'Wellcare Medical Complex', 'Skin & Laser Clinic', 'Rehab Physio Centre'],
      salon: ['Lumière Salon', 'Gold Scissors', 'Velvet Spa', 'Glam Studio', 'Classic Barber', 'Nail Bar Jeddah'],
      retail: ['City Mart', 'Style Corner', 'Tech Hub', 'Home Plus', 'Family Market', 'Scent House', 'Phone World'],
      other: ['Speedy Car Wash', 'Fit Zone Gym', 'Clean Press Laundry', 'Pro Auto Care', 'Travel Point'] };
    const say = { restaurant: ['Delicious food and friendly staff', 'Service was slow tonight', 'الأكل لذيذ والخدمة سريعة', 'Too expensive for the portion', 'المكان نظيف والموظفين محترمين', 'Food arrived cold', 'Great value, will come again', 'الطاولة وسخة', 'Waiter was rude'],
      clinic: ['The doctor explained everything clearly', 'Waited over an hour for my appointment', 'الانتظار طويل', 'Insurance approval took forever', 'الدكتور ممتاز ومتعاون', 'Reception staff were rude', 'Clean and well organised', 'Could not get an appointment for two weeks', 'الممرضات محترمات'],
      hotel: ['Room was clean and comfortable', 'Check-in took too long', 'الغرفة نظيفة ومريحة', 'Staff were very helpful', 'Too expensive for what you get', 'Air conditioning was noisy', 'الاستقبال تعامله ممتاز'],
      salon: ['Great haircut, very professional', 'Waited too long even with a booking', 'النتيجة رائعة', 'Staff were rude', 'Very clean place', 'Too expensive', 'الحلاق محترف'],
      retail: ['Item was out of stock', 'Friendly staff', 'المنتج غير متوفر', 'Prices are high', 'Clean and tidy store', 'Long queue at the cashier', 'البائع خدوم'],
      other: ['Friendly staff, very clean', 'Waited too long', 'خدمة ممتازة', 'Prices are high', 'المكان غير نظيف', 'Quick and professional', 'Not worth the money'] };
    const t = b.businessType || 'restaurant';
    const list = (names[t] || names.other).map((name, i) => ({
      name, rating: Math.round((3.4 + rnd() * 1.5) * 10) / 10, count: 20 + Math.floor(rnd() * 900), distance: 150 + Math.floor(rnd() * (area.radius - 150)), url: '',
      reviews: Array.from({ length: 5 }, () => { const text = pick(say[t] || say.other); return { rating: /slow|cold|rude|expensive|long|high|worth|forever|could not|out of stock|noisy|over an hour|وسخ|غير|طويل/i.test(text) ? 2 : 5, text }; }),
    })).filter((p) => p.distance <= area.radius);
    return { me: { name: label(b), rating: 4.2, count: 386 }, radius: area.radius, places: list };
  }

  function csv() {
    const { cur } = periods();
    const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const head = ['date', 'group', 'business', 'type', 'rating', 'route', 'issues', 'praised', 'complaints', 'status', 'resolved_at', 'language', 'text', 'reply', 'guest_says', 'recommend', 'shoutout', 'assigned_to', 'due_at'];
    const lines = cur.map((r) => [r.created_at, gName(groupById(groupIdOf(r.business_id))), nameOf(r.business_id), typeOf(r.business_id), r.rating, r.route, issuesOf(r).join('|'), topicsOf(r).filter((t) => t.pol === 'pos').map((t) => t.k).join('|'), complaintsOf(r).join('|'), r.status, r.resolved_at || '', r.lang || '', textOf(r), r.reply || '', r.guest_verdict || '', r.recommend || '', r.shoutout || '', r.assigned_to || '', r.due_at || ''].map(q).join(','));
    const blob = new Blob(['﻿' + [head.join(','), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `review-finder-cx-${new Date().toISOString().slice(0, 10)}.csv` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------- Sample data (clearly labelled demo, never mixed with real data) ----------
  function sample() {
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const groups = [{ id: 'g1', name: 'Al Bahr Seafood', nameAr: 'مطعم البحر' }, { id: 'g2', name: 'Karak House', nameAr: 'بيت الكرك' }];
    const biz = [
      ['s1', 'Al Bahr Seafood', 'مطعم البحر', 'restaurant', 4.3, 'g1', 'Tahlia Street', 'شارع التحلية'],
      ['s3', 'Al Bahr Seafood', 'مطعم البحر', 'restaurant', 3.7, 'g1', 'Corniche', 'الكورنيش'],
      ['s7', 'Al Bahr Seafood', 'مطعم البحر', 'restaurant', 4.1, 'g1', 'Obhur', 'أبحر'],
      ['s2', 'Karak House', 'بيت الكرك', 'restaurant', 4.5, 'g2', 'Al Rawdah', 'الروضة'],
      ['s8', 'Karak House', 'بيت الكرك', 'restaurant', 4.2, 'g2', 'Al Safa', 'الصفا'],
      ['s4', 'Corniche Hotel', 'فندق الكورنيش', 'hotel', 4.1], ['s5', 'Glow Salon & Spa', 'صالون جلو', 'salon', 4.4], ['s6', 'Smile Dental Clinic', 'عيادة سمايل', 'clinic', 4.2],
    ].map(([id, name, nameAr, businessType, q, groupId = '', branchName = '', branchNameAr = '']) => ({ id, slug: id, name, nameAr, businessType, q, groupId, branchName, branchNameAr }));
    const words = {
      good: ['Great food and friendly staff', 'Lovely atmosphere, will come again', 'خدمة ممتازة وأكل لذيذ', 'Fast service, very clean', 'أفضل كرك في جدة'],
      bad: { other: ['Waited too long', 'الانتظار طويل', 'Not what I expected'], food: ['Food arrived cold', 'الأكل بارد', 'Burger was overcooked'], service: ['Waited 40 minutes for our order', 'Slow service at dinner', 'الطلب تأخر كثير'],
        staff: ['Waiter was rude', 'Staff ignored us', 'الموظف ما كان محترم'], clean: ['Table was dirty', 'Bathroom not clean', 'الطاولة وسخة'], value: ['Too expensive for the portion', 'Prices went up', 'السعر غالي'],
        room: ['Room was not ready', 'الغرفة غير مرتبة', 'Air conditioning was noisy'], checkin: ['Check-in took too long', 'تأخروا في تسجيل الدخول'], wait: ['Waited too long', 'الانتظار طويل'],
        doctor: ['Doctor rushed the appointment', 'الطبيب ما شرح الحالة'], billing: ['Bill was not explained', 'مشكلة في التأمين'], booking: ['Could not get an appointment', 'الموعد تأجل بدون إبلاغ'],
        result: ['Not the result I asked for', 'النتيجة ما كانت مثل المطلوب'], stock: ['Item was out of stock', 'المنتج غير متوفر'] },
      // Restaurant wording would look wrong on a clinic or hotel
      plain: { good: ['Friendly staff, very clean', 'خدمة ممتازة', 'Lovely experience, will come again', 'Quick and professional'],
        staff: ['Receptionist was rude', 'Staff ignored us', 'الموظف ما كان محترم'], clean: ['The place was not clean', 'المكان غير نظيف'], value: ['Too expensive', 'Prices went up', 'السعر غالي'] },
    };
    const reviews = [];
    const now = Date.now();
    biz.forEach((b) => {
      const n = 280 + Math.floor(rnd() * 200);
      for (let i = 0; i < n; i++) {
        const age = rnd() * 400 * DAY;
        const dinner = rnd() < 0.5;
        const t = new Date(now - age); t.setUTCHours(dinner ? 15 + Math.floor(rnd() * 5) : 6 + Math.floor(rnd() * 8), Math.floor(rnd() * 60));
        const drift = b.id === 's3' && age < 30 * DAY ? -0.8 : 0;  // a recent dip at one location, to show alerts
        let r = Math.round(b.q + drift + (rnd() - 0.5) * 2.6 - (dinner && t.getUTCDay() === 4 ? 0.7 : 0));
        r = Math.max(1, Math.min(5, r));
        const priv = r < 4;
        const own = RC.issuesFor(b);
        const issues = !priv ? [] : b.businessType === 'restaurant' ? [pick(dinner ? ['service', 'service', 'food', 'staff'] : ['food', 'clean', 'value'])].concat(rnd() < 0.25 ? [pick(own)] : []) : [pick(own)];
        const uniq = [...new Set(issues)];
        const own2 = b.businessType === 'restaurant' ? {} : words.plain;
        const text = priv ? pick(own2[uniq[0]] || words.bad[uniq[0]] || words.bad.other) : (rnd() < 0.6 ? pick(own2.good || words.good) : '');
        const resolved = priv && rnd() < 0.75;
        const reply = priv && (resolved || rnd() < 0.3) ? 'Sorry about this, we have fixed it.' : '';
        const verdict = reply && rnd() < 0.55 ? (rnd() < b.q / 5.6 ? 'fixed' : 'not_fixed') : '';
        reviews.push({ id: `${b.id}-${i}`, business_id: b.id, rating: r, route: priv ? 'private' : 'google', issues: uniq, text, status: resolved ? 'resolved' : 'new', reply, guest_verdict: verdict,
          recommend: rnd() < 0.7 ? (r >= 4 ? 'yes' : r === 3 ? 'maybe' : 'no') : '', shoutout: r >= 4 && rnd() < 0.3 ? pick(['Ahmed', 'Sara', 'Khalid', 'Noura']) : '',
          due_at: priv ? new Date(+t + 48 * 36e5).toISOString() : null, assigned_to: resolved ? 'Manager' : '',
          created_at: t.toISOString(), resolved_at: resolved ? new Date(+t + (2 + rnd() * 60) * 36e5).toISOString() : null, lang: /[؀-ۿ]/.test(text) || rnd() < 0.4 ? 'ar' : 'en' });
      }
    });
    return { biz, groups, reviews };
  }

  return {
    mount(el, context) {
      ctx = context;
      if (root !== el) { root = el; bind(el); }
      render();
    },
    refresh() { if (root && ctx) draw(); },
  };
})();
